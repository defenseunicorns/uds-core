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

func TestHostPoliciesPreserveWaypointAccessAndLimitSidecarScrapes(t *testing.T) {
	selector := map[string]string{"app": "web", "version": "v1"}
	for _, mode := range []uds.Mode{uds.Sidecar, uds.Ambient} {
		pkg := &uds.UDSPackage{ObjectMeta: metav1.ObjectMeta{Name: "example", Namespace: "apps", UID: "id", Generation: 1}, Spec: &uds.Spec{
			Network: &uds.Network{ServiceMesh: &uds.ServiceMesh{Mode: &mode}},
			Sso:     []uds.Sso{{ClientID: "browser", Authservice: &uds.Authservice{}, EnableAuthserviceSelector: selector}},
			Monitor: []uds.Monitor{{Selector: map[string]string{"app": "web"}, TargetPort: 80, Path: ptr.To("/scrape")}},
		}}
		client := fake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{authPolicyGVR: "AuthorizationPolicyList"})
		applied := map[string]*unstructured.Unstructured{}
		client.PrependReactor("patch", "authorizationpolicies", func(action ktesting.Action) (bool, runtime.Object, error) {
			var obj unstructured.Unstructured
			if err := json.Unmarshal(action.(ktesting.PatchAction).GetPatch(), &obj.Object); err != nil {
				t.Fatal(err)
			}
			applied[obj.GetName()] = &obj
			return true, &obj, nil
		})
		if _, err := Reconcile(context.Background(), client, pkg, pkg.Namespace, mode); err != nil {
			t.Fatal(err)
		}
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
