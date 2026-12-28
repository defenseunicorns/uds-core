// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package istio

import (
	"context"
	"strings"
	"testing"

	uds "github.com/defenseunicorns/uds-core/src/go-controller/api/uds/v1alpha1"
	"github.com/defenseunicorns/uds-core/src/go-controller/internal/utils"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic/fake"
	"k8s.io/utils/ptr"
)

func TestHostRouteReusesOwnedCatchallAndChecksWithdrawal(t *testing.T) {
	ctx := context.Background()
	pkg := numericIngressPackage()
	expose := &pkg.Spec.Network.Expose[0]
	expose.Selector = map[string]string{"app": "web"}
	makeRoute := func() *unstructured.Unstructured {
		return buildVirtualService(*expose, pkg.Name, pkg.Namespace, utils.PkgGeneration(pkg), utils.GetOwnerRef(pkg), getFqdn(*expose))
	}
	original := makeRoute()
	original.SetName("old-catchall")
	original.SetUID("route")
	original.SetResourceVersion("1")
	other := original.DeepCopy()
	other.SetName("a-foreign")
	other.SetOwnerReferences([]metav1.OwnerReference{{APIVersion: "uds.dev/v1alpha1", Kind: "Package", Name: pkg.Name, UID: "foreign"}})
	dyn := fake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{virtualServiceGVR: "VirtualServiceList"}, original, other)
	pkg.Spec.Sso = []uds.Sso{{ClientID: "browser", Authservice: &uds.Authservice{Host: uds.Host{ExposeHost: *expose.Host}}}}
	expose.Description = ptr.To("description edited during opt-in")
	pkg.Generation++
	routes, err := listHostRoutes(ctx, dyn, pkg)
	if err != nil {
		t.Fatal(err)
	}
	protected := makeRoute()
	if err := routes.prepare(ctx, dyn, pkg, expose, 0, protected); err != nil {
		t.Fatal(err)
	}
	entries, _, _ := unstructured.NestedSlice(protected.Object, "spec", "http")
	name := entries[0].(map[string]any)["name"].(string)
	if protected.GetName() != original.GetName() || protected.GetLabels()["uds/for"] != "host-auth" || !strings.HasPrefix(name, "uds-host-auth-pkg-") {
		t.Fatalf("host did not adopt the existing catch-all: %v", protected)
	}
	rc := dyn.Resource(virtualServiceGVR).Namespace(pkg.Namespace)
	if _, err := rc.Update(ctx, protected, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	pkg.Generation++
	pkg.Spec.Sso = nil
	routes, err = listHostRoutes(ctx, dyn, pkg)
	if err != nil {
		t.Fatal(err)
	}
	retired := makeRoute()
	if err := routes.prepare(ctx, dyn, pkg, expose, 0, retired); err != nil {
		t.Fatal(err)
	}
	if retired.GetName() != original.GetName() || retired.GetLabels()["uds/for"] == "host-auth" {
		t.Fatal("failed to retire the existing host route")
	}
	if err := routes.checkRetirement(ctx, dyn, pkg, utils.PkgGeneration(pkg)); err == nil {
		t.Fatal("policies released before API route withdrawal")
	}
	if _, err := rc.Update(ctx, retired, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	if err := routes.checkRetirement(ctx, dyn, pkg, utils.PkgGeneration(pkg)); err != nil {
		t.Fatal(err)
	}
}
