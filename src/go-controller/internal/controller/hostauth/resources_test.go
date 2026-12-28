// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package hostauth

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/dynamic/fake"
	kubefake "k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"

	api "github.com/defenseunicorns/uds-core/src/go-controller/api/uds/v1alpha1"
	"github.com/defenseunicorns/uds-core/src/go-controller/internal/utils"
)

func hostClient() *fake.FakeDynamicClient {
	kinds := map[schema.GroupVersionResource]string{virtualServices: "VirtualServiceList"}
	for _, kind := range []resourceType{telemetry, extension, authorization, requestAuth, envoyFilter} {
		kinds[kind.gvr] = kind.kind + "List"
	}
	return fake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), kinds)
}

func TestHostApplyStopsAtFirstFailure(t *testing.T) {
	pkg := hostPackage(api.Ambient)
	kube := kubefake.NewSimpleClientset(&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: pkg.Namespace, UID: "ns-uid"}})
	for _, fail := range []bool{true, false} {
		dyn := hostClient()
		var calls []string
		dyn.PrependReactor("patch", "*", func(action ktesting.Action) (bool, runtime.Object, error) {
			calls = append(calls, action.GetResource().Resource)
			if fail && len(calls) == 2 {
				return true, nil, errors.New("controller interrupted")
			}
			return true, &unstructured.Unstructured{}, nil
		})
		err := ApplyHostPolicies(context.Background(), dyn, kube.CoreV1(), pkg)
		if fail != (err != nil) {
			t.Fatalf("failed=%v, apply returned %v", fail, err)
		}
		want := []string{"telemetries", "trafficextensions", "authorizationpolicies", "authorizationpolicies", "requestauthentications", "envoyfilters"}
		if fail {
			want = want[:2]
		}
		if !reflect.DeepEqual(calls, want) {
			t.Fatalf("unexpected host policy apply order: %v", calls)
		}
	}
}

func newHostRoute(pkg *api.UDSPackage) *unstructured.Unstructured {
	route := &unstructured.Unstructured{Object: object{"spec": object{
		"hosts": []any{"app.uds.dev"},
		"http":  []any{object{"name": "uds-host-auth-" + string(pkg.UID) + "-legacy"}},
	}}}
	route.SetGroupVersionKind(virtualServices.GroupVersion().WithKind("VirtualService"))
	route.SetNamespace(pkg.Namespace)
	route.SetName("original-catchall")
	route.SetLabels(map[string]string{"uds/package": pkg.Name, "uds/for": "host-auth"})
	route.SetOwnerReferences(utils.GetOwnerRef(pkg))
	return route
}

func seed(t *testing.T, dyn *fake.FakeDynamicClient, kind schema.GroupVersionResource, obj *unstructured.Unstructured) {
	t.Helper()
	obj.SetUID(types.UID(obj.GetName() + "-uid"))
	obj.SetResourceVersion("42")
	if _, err := dyn.Resource(kind).Namespace(obj.GetNamespace()).Create(context.Background(), obj, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
}

func TestCleanupWaitsForRouteRetirement(t *testing.T) {
	ctx := context.Background()
	pkg := hostPackage(api.Sidecar)
	dyn := hostClient()
	manifests := renderHost(t, pkg)
	for _, item := range manifests {
		seed(t, dyn, item.gvr, item.obj)
	}
	route := newHostRoute(pkg)
	seed(t, dyn, virtualServices, route)
	// A second route retained the protected route name, but lost the labels.
	unlabeled := route.DeepCopy()
	unlabeled.SetName("still-serving")
	unlabeled.SetLabels(nil)
	seed(t, dyn, virtualServices, unlabeled)
	dyn.PrependReactor("delete", "*", func(action ktesting.Action) (bool, runtime.Object, error) {
		del := action.(ktesting.DeleteAction)
		pre := del.GetDeleteOptions().Preconditions
		if pre == nil || pre.UID == nil || string(*pre.UID) != del.GetName()+"-uid" || pre.ResourceVersion == nil || *pre.ResourceVersion != "42" {
			t.Fatalf("missing UID or resourceVersion guard for %s", del.GetName())
		}
		return false, nil, nil
	})
	if err := CleanupHostAuthentication(ctx, dyn, pkg); err == nil || !strings.Contains(err.Error(), "withdrawn") {
		t.Fatalf("guard teardown before route withdrawal: %v", err)
	}
	for _, action := range dyn.Actions() {
		if action.GetVerb() == "delete" && action.GetResource() != virtualServices {
			t.Fatalf("policy removed before route withdrawal: %v", action)
		}
	}
	if err := dyn.Tracker().Delete(virtualServices, pkg.Namespace, unlabeled.GetName()); err != nil {
		t.Fatal(err)
	}
	if err := CleanupHostAuthentication(ctx, dyn, pkg); err != nil {
		t.Fatal(err)
	}
	for _, item := range manifests {
		if _, err := dyn.Tracker().Get(item.gvr, item.obj.GetNamespace(), item.obj.GetName()); !apierrors.IsNotFound(err) {
			t.Fatalf("resource survived cleanup: %s, %v", item.obj.GetName(), err)
		}
	}
}

func TestPurgeDefersStaleGuardsAndPreservesForeignResources(t *testing.T) {
	ctx := context.Background()
	pkg := hostPackage(api.Ambient)
	dyn := hostClient()
	guard := renderHost(t, pkg)[1].obj
	seed(t, dyn, extension.gvr, guard)
	future := guard.DeepCopy()
	future.SetName(guard.GetName() + "-newer")
	labels := future.GetLabels()
	labels["uds/generation"] = "4"
	future.SetLabels(labels)
	seed(t, dyn, extension.gvr, future)
	foreign := guard.DeepCopy()
	foreign.SetName(guard.GetName() + "-foreign")
	owners := foreign.GetOwnerReferences()
	owners[0].UID = "other-package"
	foreign.SetOwnerReferences(owners)
	seed(t, dyn, extension.gvr, foreign)
	pkg.Generation++
	pkg.Spec.Sso = nil
	route := newHostRoute(pkg)
	seed(t, dyn, virtualServices, route)
	if err := PurgeHostPolicies(ctx, dyn, pkg); err == nil || !strings.Contains(err.Error(), "withdrawn") {
		t.Fatalf("purged a still-routed guard: %v", err)
	}
	if err := dyn.Tracker().Delete(virtualServices, pkg.Namespace, route.GetName()); err != nil {
		t.Fatal(err)
	}
	terminating := true
	dyn.PrependReactor("delete", "trafficextensions", func(ktesting.Action) (bool, runtime.Object, error) {
		return terminating, nil, nil
	})
	if err := PurgeHostPolicies(ctx, dyn, pkg); err == nil || !strings.Contains(err.Error(), "obsolete") {
		t.Fatalf("did not verify termination: %v", err)
	}
	terminating = false
	if err := PurgeHostPolicies(ctx, dyn, pkg); err != nil {
		t.Fatal(err)
	}
	if _, err := dyn.Tracker().Get(extension.gvr, pkg.Namespace, guard.GetName()); !apierrors.IsNotFound(err) {
		t.Fatalf("stale guard survived: %v", err)
	}
	for _, kept := range []*unstructured.Unstructured{future, foreign} {
		if _, err := dyn.Tracker().Get(extension.gvr, pkg.Namespace, kept.GetName()); err != nil {
			t.Fatalf("deleted %s: %v", kept.GetName(), err)
		}
	}
}
