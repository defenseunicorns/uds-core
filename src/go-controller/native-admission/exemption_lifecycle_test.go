// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package nativeadmission

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/defenseunicorns/uds-core/src/go-controller/internal/admission/exemptions"
	"github.com/defenseunicorns/uds-core/src/go-controller/internal/controller/admission"
	"github.com/defenseunicorns/uds-core/src/go-controller/webhook"
	admissionv1 "k8s.io/api/admission/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/wait"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/dynamic/dynamicinformer"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/tools/cache"
	"sigs.k8s.io/yaml"
)

var exemptionResource = schema.GroupVersionResource{Group: "uds.dev", Version: "v1alpha1", Resource: "exemptions"}

func testExemptionLifecycle(t *testing.T, ctx context.Context, kube kubernetes.Interface, admin, writer dynamic.Interface) {
	const namespace = exemptions.ProtectedNamespace
	const name = "live-nodeport"
	const policy = "DisallowNodePortServices"
	parametersGVR := schema.GroupVersionResource{Group: "policy.uds.dev", Version: "v1alpha1", Resource: "admissionparameters"}
	const snapshotName = "uds-native-grants"

	// Use the existing application-facing CRD for the source objects.
	raw, err := os.ReadFile("../../pepr/uds-cluster-crds/templates/exemptions.uds.dev.yaml")
	if err != nil {
		t.Fatal(err)
	}
	var crd unstructured.Unstructured
	if err := yaml.Unmarshal(raw, &crd.Object); err != nil {
		t.Fatal(err)
	}
	applyLive(t, ctx, admin, schema.GroupVersionResource{Group: "apiextensions.k8s.io", Version: "v1", Resource: "customresourcedefinitions"}, &crd)
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	factory := dynamicinformer.NewDynamicSharedInformerFactory(writer, 0)
	sources := factory.ForResource(exemptionResource).Informer()
	parameters := factory.ForResource(parametersGVR).Informer()
	compiler := admission.NewCompiler(writer, sources, func() bool { return false })
	compiler.WatchParameters(parameters)
	factory.Start(ctx.Done())
	if !cache.WaitForCacheSync(ctx.Done(), sources.HasSynced, parameters.HasSynced) {
		t.Fatal("compiler caches did not synchronize")
	}
	done := make(chan struct{})
	go func() { defer close(done); compiler.Run(ctx) }()
	defer func() { cancel(); <-done; compiler.Shutdown(); factory.Shutdown() }()

	// Each serving replica has an independent informer and an in-memory evaluator.
	views := []*webhook.ExemptionStore{watchGrantView(t, ctx, admin), watchGrantView(t, ctx, admin)}
	inputs := admin.Resource(exemptionResource).Namespace(namespace)
	snapshots := writer.Resource(parametersGVR).Namespace(namespace)
	check := func(allowed string, replaced types.UID, expected ...*unstructured.Unstructured) types.UID {
		t.Helper()
		want, err := exemptions.Compile(expected, false)
		if err != nil {
			t.Fatal(err)
		}
		var uid types.UID
		converge(t, ctx, func(ctx context.Context) error {
			snapshot, err := snapshots.Get(ctx, snapshotName, metav1.GetOptions{})
			if err != nil {
				return err
			}
			revision, _, err := unstructured.NestedString(snapshot.Object, "spec", "revision")
			if err != nil || revision != want.Revision || (replaced != "" && snapshot.GetUID() == replaced) {
				return fmt.Errorf("snapshot uid=%s revision=%s, waiting for %s: %v", snapshot.GetUID(), revision, want.Revision, err)
			}
			for _, serviceName := range []string{"before", "after"} {
				svc := &corev1.Service{
					ObjectMeta: metav1.ObjectMeta{Name: serviceName, Namespace: "native-live"},
					Spec:       corev1.ServiceSpec{Type: corev1.ServiceTypeNodePort, Ports: []corev1.ServicePort{{Port: 8080}}},
				}
				for i, view := range views {
					_, seen, ready := view.MetadataSnapshot(nil)
					if !ready || seen != revision {
						return fmt.Errorf("Go replica %d: ready=%t revision=%s, expected %s", i, ready, seen, revision)
					}
					if err := checkGoService(view, svc, serviceName == allowed); err != nil {
						return fmt.Errorf("Go replica %d: %w", i, err)
					}
				}
				admitted, err := kube.CoreV1().Services(svc.Namespace).Create(ctx, svc, metav1.CreateOptions{DryRun: []string{metav1.DryRunAll}})
				if serviceName == allowed {
					if err != nil {
						return err
					}
					if admitted.Annotations["policy.uds.dev/native-mutation-revision"] != revision {
						return fmt.Errorf("CEL mutation has not observed revision %s", revision)
					}
				} else if err == nil || !strings.Contains(err.Error(), "NodePort services are not allowed") {
					return fmt.Errorf("expected NodePort policy denial for %s, got %v", serviceName, err)
				}
			}
			uid = snapshot.GetUID()
			return nil
		})
		return uid
	}

	check("", "")
	grant := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "uds.dev/v1alpha1", "kind": "Exemption",
		"metadata": map[string]any{"name": name, "namespace": namespace},
		"spec": map[string]any{"exemptions": []any{map[string]any{
			"policies": []any{policy}, "matcher": map[string]any{"kind": "service", "namespace": "native-live", "name": "^before$"},
		}}},
	}}
	grant, err = inputs.Create(ctx, grant, metav1.CreateOptions{})
	if err != nil {
		t.Fatal(err)
	}
	oldUID := check("before", "", grant)
	// Simulate loss using the test writer's explicit delete permission. The compiler
	// must recreate the snapshot without an edit to its source Exemption.
	if err := snapshots.Delete(ctx, snapshotName, metav1.DeleteOptions{}); err != nil {
		t.Fatal(err)
	}
	check("before", oldUID, grant)
	grant, err = inputs.Patch(ctx, name, types.JSONPatchType, []byte(`[{"op":"replace","path":"/spec/exemptions/0/matcher/name","value":"^after$"}]`), metav1.PatchOptions{})
	if err != nil {
		t.Fatal(err)
	}
	check("after", "", grant)
	if err := inputs.Delete(ctx, name, metav1.DeleteOptions{}); err != nil {
		t.Fatal(err)
	}
	check("", "")
}

// Invoke the same AdmissionReview handler as a serving replica, without opening
// a listener or registering a webhook in the cluster being used for CEL checks.
func checkGoService(view *webhook.ExemptionStore, service *corev1.Service, wantAllowed bool) error {
	object, err := json.Marshal(service)
	if err != nil {
		return err
	}
	req := &admissionv1.AdmissionRequest{
		UID:       types.UID(service.Name),
		Kind:      metav1.GroupVersionKind{Version: "v1", Kind: "Service"},
		Resource:  metav1.GroupVersionResource{Version: "v1", Resource: "services"},
		Namespace: service.Namespace, Name: service.Name, Operation: admissionv1.Create,
		Object: runtime.RawExtension{Raw: object},
	}
	review := admissionv1.AdmissionReview{TypeMeta: metav1.TypeMeta{APIVersion: "admission.k8s.io/v1", Kind: "AdmissionReview"}, Request: req}
	raw, err := json.Marshal(review)
	if err != nil {
		return err
	}
	rec := httptest.NewRecorder()
	webhook.ValidatePod(view).ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/", bytes.NewReader(raw)))
	if rec.Code != http.StatusOK {
		return fmt.Errorf("admission handler returned HTTP %d", rec.Code)
	}
	var result admissionv1.AdmissionReview
	if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
		return err
	}
	reply := result.Response
	if reply == nil || reply.UID != req.UID || reply.Allowed != wantAllowed {
		return fmt.Errorf("service %s: expected allowed=%t, got %+v", service.Name, wantAllowed, reply)
	}
	if !wantAllowed && (reply.Result == nil || reply.Result.Message != "NodePort services are not allowed.") {
		return fmt.Errorf("unexpected Service denial: %+v", reply.Result)
	}
	return nil
}

func watchGrantView(t *testing.T, ctx context.Context, client dynamic.Interface) *webhook.ExemptionStore {
	t.Helper()
	view := webhook.NewExemptionStore()
	factory := dynamicinformer.NewDynamicSharedInformerFactory(client, 0)
	informer := factory.ForResource(exemptionResource).Informer()
	refresh := func() {
		var sources []*unstructured.Unstructured
		for _, item := range informer.GetStore().List() {
			sources = append(sources, item.(*unstructured.Unstructured))
		}
		if err := view.Replace(sources, false); err != nil {
			t.Errorf("rebuild Go admission grants: %v", err)
		}
	}
	_, err := informer.AddEventHandler(cache.ResourceEventHandlerFuncs{
		AddFunc: func(any) { refresh() }, UpdateFunc: func(any, any) { refresh() }, DeleteFunc: func(any) { refresh() },
	})
	if err != nil {
		t.Fatal(err)
	}
	factory.Start(ctx.Done())
	t.Cleanup(factory.Shutdown)
	if !cache.WaitForCacheSync(ctx.Done(), informer.HasSynced) {
		t.Fatal("Go admission cache did not synchronize")
	}
	refresh()
	return view
}

func converge(t *testing.T, ctx context.Context, check func(context.Context) error) {
	t.Helper()
	var last error
	err := wait.PollUntilContextTimeout(ctx, 100*time.Millisecond, 30*time.Second, true, func(ctx context.Context) (bool, error) {
		last = check(ctx)
		return last == nil, nil
	})
	if err != nil {
		t.Fatalf("admission did not converge: %v (last observation: %v)", err, last)
	}
}
