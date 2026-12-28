// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package authpolicy

import (
	"context"
	"encoding/json"
	"reflect"
	"testing"

	uds "github.com/defenseunicorns/uds-core/src/go-controller/api/uds/v1alpha1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic/fake"
	ktesting "k8s.io/client-go/testing"
	"k8s.io/utils/ptr"
)

func appliedPolicies(t *testing.T, pkg *uds.UDSPackage, mode uds.Mode) map[string]*unstructured.Unstructured {
	t.Helper()
	client := fake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{authPolicyGVR: "AuthorizationPolicyList"})
	applied := map[string]*unstructured.Unstructured{}
	client.PrependReactor("patch", "authorizationpolicies", func(action ktesting.Action) (bool, runtime.Object, error) {
		var obj unstructured.Unstructured
		if err := json.Unmarshal(action.(ktesting.PatchAction).GetPatch(), &obj.Object); err != nil {
			t.Fatal(err)
		}
		if applied[obj.GetName()] != nil {
			t.Fatalf("a second grant overwrote %s", obj.GetName())
		}
		applied[obj.GetName()] = &obj
		return true, &obj, nil
	})
	if _, err := Reconcile(context.Background(), client, pkg, pkg.Namespace, mode); err != nil {
		t.Fatal(err)
	}
	return applied
}

func TestIngressGrantsPreserveRemoteIdentity(t *testing.T) {
	selector := map[string]string{"app": "web"}
	pkg := &uds.UDSPackage{ObjectMeta: metav1.ObjectMeta{Name: "demo", Namespace: "apps", UID: "id", Generation: 1}, Spec: &uds.Spec{
		Network: &uds.Network{Allow: []uds.Allow{
			{Direction: uds.Ingress, Selector: selector, RemoteGenerated: ptr.To(uds.IntraNamespace), Port: ptr.To(8080.0)},
			{Direction: uds.Ingress, Selector: selector, RemoteGenerated: ptr.To(uds.KubeNodes), Port: ptr.To(8081.0)},
			{Direction: uds.Ingress, Selector: selector, RemoteNamespace: ptr.To("jobs"), RemoteSelector: map[string]string{"app": "worker"}},
			{Direction: uds.Ingress, Selector: selector, RemoteNamespace: ptr.To("jobs"), RemoteSelector: map[string]string{"app": "cron"}},
			{Direction: uds.Ingress, Description: ptr.To("admin access"), RemoteNamespace: ptr.To("admin")},
		}},
	}}
	expected := []string{
		"protect-demo-ingress-web-intranamespace", "protect-demo-ingress-web-kubenodes",
		"protect-demo-ingress-web-jobs-worker", "protect-demo-ingress-web-jobs-cron",
		"protect-demo-ingress-admin-access",
	}
	for _, hosted := range []bool{false, true} {
		if hosted {
			// Broader direct rules also cover the protected Service. Each must
			// retain its direct grant alongside a separate waypoint grant.
			pkg.Spec.Sso = []uds.Sso{{ClientID: "browser", Authservice: &uds.Authservice{}, EnableAuthserviceSelector: map[string]string{"app": "web", "version": "blue"}}}
		}
		applied := appliedPolicies(t, pkg, uds.Ambient)
		for _, name := range expected {
			if applied[name] == nil {
				t.Errorf("hosted=%t: missing direct grant %s", hosted, name)
			}
		}
		if hosted {
			waypoints := 0
			for _, obj := range applied {
				if obj.GetLabels()["uds/waypoint"] == "browser-waypoint" {
					waypoints++
				}
			}
			if waypoints != len(expected) {
				t.Fatalf("expected %d distinct waypoint grants, got %d", len(expected), waypoints)
			}
		}
	}
	// Selector-based Authservice redirects the four matching direct rules.
	// The namespace-wide rule keeps its Pepr name and applies directly.
	pkg.Spec.Sso = []uds.Sso{{ClientID: "legacy", EnableAuthserviceSelector: selector}}
	applied := appliedPolicies(t, pkg, uds.Ambient)
	if applied["protect-demo-ingress-admin-access"] == nil {
		t.Fatal("legacy client changed a namespace-wide grant")
	}
	waypoints := 0
	for _, obj := range applied {
		if obj.GetLabels()["uds/waypoint"] == "legacy-waypoint" {
			waypoints++
		}
	}
	if waypoints != 4 {
		t.Fatalf("expected four legacy waypoint grants, got %d", waypoints)
	}
}

func TestHostPoliciesPreserveWaypointAccessAndLimitSidecarScrapes(t *testing.T) {
	selector := map[string]string{"app": "web", "version": "v1"}
	for _, mode := range []uds.Mode{uds.Sidecar, uds.Ambient} {
		pkg := &uds.UDSPackage{ObjectMeta: metav1.ObjectMeta{Name: "example", Namespace: "apps", UID: "id", Generation: 1}, Spec: &uds.Spec{
			Network: &uds.Network{ServiceMesh: &uds.ServiceMesh{Mode: &mode}},
			Sso:     []uds.Sso{{ClientID: "browser", Authservice: &uds.Authservice{}, EnableAuthserviceSelector: selector}},
			Monitor: []uds.Monitor{{Selector: map[string]string{"app": "web"}, TargetPort: 80, Path: ptr.To("/scrape")}},
		}}
		applied := appliedPolicies(t, pkg, mode)
		if mode == uds.Sidecar {
			monitor := applied["protect-example-monitor-80-web"]
			if monitor == nil {
				t.Fatal("missing sidecar monitor policy")
			}
			got, _, _ := unstructured.NestedSlice(monitor.Object, "spec", "rules")
			want := []any{map[string]any{
				"from": []any{map[string]any{"source": map[string]any{"principals": []any{prometheusPrincipal}}}},
				"to":   []any{map[string]any{"operation": map[string]any{"ports": []any{"80"}, "paths": []any{"/scrape"}}}},
			}}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("unexpected sidecar authorization: %#v", got)
			}
			continue
		}
		for _, name := range []string{"protect-example-monitor-80-web", "protect-example-monitor-monitor-80-web-browser-waypoint", "deny-all-except-waypoint-browser-waypoint", "allow-from-browser-waypoint"} {
			if applied[name] == nil {
				t.Errorf("missing Ambient rule %s", name)
			}
		}
	}
}
