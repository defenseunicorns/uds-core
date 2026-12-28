// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package hostauth

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/utils/ptr"

	api "github.com/defenseunicorns/uds-core/src/go-controller/api/uds/v1alpha1"
)

func hostPackage(mode api.Mode) *api.UDSPackage {
	return &api.UDSPackage{
		ObjectMeta: metav1.ObjectMeta{Name: "app", Namespace: "app", UID: "pkg", Generation: 2},
		Spec: &api.Spec{
			Network: &api.Network{
				ServiceMesh: &api.ServiceMesh{Mode: &mode},
				Expose: []api.Expose{{
					Host: ptr.To("app"), Service: ptr.To("web"), Port: ptr.To(80.0), TargetPort: ptr.To(8080.0),
					Selector: map[string]string{"release": "blue", "app": "web"},
				}},
			},
			Monitor: []api.Monitor{{Selector: map[string]string{"app": "web", "metrics": "enabled"}, PortName: "http", TargetPort: 80}},
			Sso:     []api.Sso{{Name: "Browser", ClientID: "browser", Authservice: &api.Authservice{Host: api.Host{ExposeHost: "app"}}}},
		},
	}
}

func renderHost(t *testing.T, pkg *api.UDSPackage) []manifest {
	t.Helper()
	got, err := hostManifests(pkg, &pkg.Spec.Network.Expose[0], &pkg.Spec.Sso[0], "ns-uid")
	if err != nil {
		t.Fatal(err)
	}
	return got
}

func TestHostManifestBindings(t *testing.T) {
	for _, mode := range []api.Mode{api.Ambient, api.Sidecar} {
		t.Run(string(mode), func(t *testing.T) {
			pkg := hostPackage(mode)
			m := renderHost(t, pkg)
			want := []string{"Telemetry", "TrafficExtension", "AuthorizationPolicy", "AuthorizationPolicy", "RequestAuthentication", "EnvoyFilter"}
			if len(m) != len(want) {
				t.Fatalf("expected %d resources, got %d", len(want), len(m))
			}
			for i, item := range m {
				obj := item.obj
				if obj.GetKind() != want[i] || obj.GetLabels()["uds/generation"] != "2" || obj.GetLabels()["uds/for"] != "host-auth" {
					t.Fatalf("unexpected resource %d: %v", i, obj.GetLabels())
				}
				owner := obj.GetOwnerReferences()[0]
				if i == 2 || i == 5 {
					if obj.GetNamespace() != gatewayNamespace || owner.Kind != "Namespace" || owner.UID != "ns-uid" {
						t.Fatalf("gateway resource %s has incorrect owner: %v", obj.GetName(), owner)
					}
				} else if obj.GetNamespace() != pkg.Namespace || owner.Kind != "Package" || owner.UID != pkg.UID {
					t.Fatalf("workload resource %s has incorrect owner: %v", obj.GetName(), owner)
				}
			}

			traffic := m[1].obj
			code, _, err := unstructured.NestedString(traffic.Object, "spec", "lua", "inlineCode")
			if err != nil || traffic.GetAnnotations()["uds/protected-host"] != "app.uds.dev" {
				t.Fatalf("missing workload guard: %v", err)
			}
			for _, part := range []string{
				`headers:remove("x-uds-machine-token")`, `headers:remove("x-uds-probe-key")`,
				`__Host-browser-authservice-session-id-cookie`, `claims.exp > os.time()`,
				`claims.azp == "browser"`, `"Invalid platform identity"`, `"Missing verified browser identity"`,
				`"/.well-known/uds-host-route/"`, `"/.well-known/uds-host-auth/"`,
			} {
				if !strings.Contains(code, part) {
					t.Errorf("missing workload filter behavior %q", part)
				}
			}
			rules, _, _ := unstructured.NestedSlice(m[3].obj.Object, "spec", "rules")
			if mode == api.Ambient {
				refs, _, _ := unstructured.NestedSlice(traffic.Object, "spec", "targetRefs")
				if len(refs) != 1 || refs[0].(object)["name"] != "browser-waypoint" || !strings.Contains(code, `destinationPort == "80"`) {
					t.Fatal("ambient guard must target the waypoint and service port")
				}
				wantMonitor := object{
					"from": []any{object{"source": object{"principals": []any{prometheusPrincipal}}}},
					"to":   []any{object{"operation": object{"ports": []any{"80"}, "notPaths": []any{"/metrics"}}}},
				}
				if len(rules) != 6 || !reflect.DeepEqual(rules[5], wantMonitor) {
					t.Fatalf("unexpected ambient monitoring restrictions: %v", rules)
				}
			} else {
				selector, _, _ := unstructured.NestedStringMap(traffic.Object, "spec", "selector", "matchLabels")
				if !reflect.DeepEqual(selector, pkg.Spec.Network.Expose[0].Selector) || !strings.Contains(code, `destinationPort == "8080"`) || len(rules) != 5 {
					t.Fatal("sidecar guard must target the workload selector and targetPort")
				}
			}
		})
	}
}

func TestWorkloadInGatewayNamespaceKeepsItsOwnSelector(t *testing.T) {
	pkg := hostPackage(api.Sidecar)
	pkg.Namespace = gatewayNamespace
	m := renderHost(t, pkg)
	for _, i := range []int{0, 1, 3, 4} {
		selector, _, err := unstructured.NestedStringMap(m[i].obj.Object, "spec", "selector", "matchLabels")
		if err != nil || !reflect.DeepEqual(selector, pkg.Spec.Network.Expose[0].Selector) {
			t.Fatalf("%s must remain workload scoped: %v, %v", m[i].obj.GetName(), selector, err)
		}
	}
}

func TestRuleNameUsesLuaStringLiterals(t *testing.T) {
	if got := quoteRuleName("native\u00a0\"api\"\\1"); got != "\"native\u00a0\\\"api\\\"\\\\1\"" {
		t.Fatalf("invalid rule literal: %s", got)
	}
}

func TestGatewayRevisionAndNativeClassification(t *testing.T) {
	pkg := hostPackage(api.Ambient)
	pkg.Generation = 1
	browser := &pkg.Spec.Sso[0]
	expose := &pkg.Spec.Network.Expose[0]
	original := renderHost(t, pkg)
	// These route identifiers come from the released Pepr renderer.
	if got := HostAuthRouteName(pkg, expose, browser); got != "uds-host-auth-pkg-3b721ad3e85818a9" {
		t.Fatalf("unexpected initial revision %s", got)
	}
	pkg.Generation++
	browser.Authservice.Host.ForwardToken = ptr.To(true)
	browser.Authservice.Host.ExcludedRoutes = []api.ExcludedRoutes{
		{Name: "data", Methods: []string{"GET", "PUT"}, Path: api.Path{Prefix: ptr.To("/api/")}},
		{Name: `special "raw"`, Methods: []string{"POST"}, Path: api.Path{Exact: ptr.To("/data&a")}},
		{Name: "event", Methods: []string{"PATCH"}, Path: api.Path{Contains: ptr.To("events/")}},
		{Name: "download", Methods: []string{"GET"}, Path: api.Path{Suffix: ptr.To("/raw")}},
	}
	checkLiveRouteIdentity(t, pkg)
	updated := renderHost(t, pkg)
	checkPeprManifests(t, updated)
	route := HostAuthRouteName(pkg, expose, browser)
	if route != "uds-host-auth-pkg-9d401aa1c66a1a5e" || updated[1].obj.GetName() != original[1].obj.GetName() ||
		updated[2].obj.GetName() == original[2].obj.GetName() || !reflect.DeepEqual(updated[2].obj.Object["spec"], original[2].obj.Object["spec"]) {
		t.Fatalf("gateway revision changed the active decision key or workload binding: %s", route)
	}
	patches, _, _ := unstructured.NestedSlice(updated[5].obj.Object, "spec", "configPatches")
	if len(patches) != 3 {
		t.Fatalf("expected three gateway filters, got %d", len(patches))
	}
	config := func(index int) object {
		return patches[index].(object)["patch"].(object)["value"].(object)["typed_config"].(object)
	}
	provider := config(0)["providers"].(object)["browser"].(object)
	if provider["payload_in_metadata"] != route || provider["require_expiration"] != true || provider["clock_skew_seconds"] != int64(0) {
		t.Fatalf("unexpected browser JWT provider: %v", provider)
	}
	proof := config(1)["inlineCode"].(string)
	if !strings.Contains(proof, `claims.azp ~= "browser"`) || !strings.Contains(proof, "__Host-browser-authservice-session-id-cookie") {
		t.Fatal("gateway must require verified browser claims and remove the platform session cookie")
	}
	classify := config(2)["inlineCode"].(string)
	for _, part := range []string{
		`method == "GET" or method == "PUT"`, `path:sub(1, 5) == "/api/"`, `decoded:sub(1, 5) == "/api/"`,
		`decoded == "/data&a"`, `rule = "special \"raw\""`, `decoded:sub(-4) == "/raw"`,
		`decoded:find("events/", 1, true) ~= nil`, `headers:remove("x-uds-authservice-token")`,
		`headers:remove("x-uds-machine-presenter")`, `"Unexpected protected host route"`, `"Ambiguous request path"`,
	} {
		if !strings.Contains(classify, part) {
			t.Errorf("missing ingress predicate or guard %q", part)
		}
	}
	jwtRules, _, _ := unstructured.NestedSlice(updated[4].obj.Object, "spec", "jwtRules")
	if jwtRules[0].(object)["forwardOriginalToken"] != true {
		t.Fatal("forwardToken did not update workload JWT forwarding")
	}
}

func checkLiveRouteIdentity(t *testing.T, pkg *api.UDSPackage) {
	t.Helper()
	// Exercise the key order seen by a Pepr watcher, not the field order
	// of either the original TypeScript fixture or our typed Go struct.
	content, err := runtime.DefaultUnstructuredConverter.ToUnstructured(pkg)
	if err != nil {
		t.Fatal(err)
	}
	wire, err := runtime.Encode(unstructured.UnstructuredJSONScheme, &unstructured.Unstructured{Object: content})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(wire), `"excludedRoutes":[{"methods":["GET","PUT"],"name":"data","path":`) {
		t.Fatalf("unexpected Kubernetes serialization of excludedRoutes: %s", wire)
	}
	var live api.UDSPackage
	if err := json.Unmarshal(wire, &live); err != nil {
		t.Fatal(err)
	}
	// Neither the handoff itself nor a subsequent reconciliation increments
	// generation, so every route-scoped policy must reuse its existing name.
	live.Generation = 1
	for mode, revision := range map[api.Mode]string{api.Ambient: "9d401aa1c66a1a5e", api.Sidecar: "93237c86f2dd9aa5"} {
		live.Spec.Network.ServiceMesh.Mode = &mode
		resources := renderHost(t, &live)
		for index, suffix := range map[int]string{0: "logging", 2: "browser", 5: "forward"} {
			want := "host-auth-pkg-" + revision + "-" + suffix
			if got := resources[index].obj.GetName(); got != want {
				t.Errorf("%s handoff would duplicate %s as %s", mode, want, got)
			}
		}
	}
}

// Pin all six hostManifests outputs from UDS Core 1.20.0 (6294c5fd),
// including the exact rendered Lua. The Pepr input is the Package returned by
// the API, with excludedRoutes keys in methods, name, path order. Each digest
// covers one JSON result encoded as a map. Pepr adds apiVersion during Apply.
func checkPeprManifests(t *testing.T, manifests []manifest) {
	t.Helper()
	want := []string{
		"7b700ce5145e0f9f3448018a39e6b9e75c2955abad870711fd42bc885d44dd7f",
		"90d4fea0e67b5052f145822bd3134ae3c48799b32798034a4d267adefcc674bb",
		"869b9b9439d004baa2ff615b3729002bbbbd71a7edee19a24fcdd93cd35ea42e",
		"8d6f5a885c695627762797defde8e01a70f0de98155cbca46638b8eea606cb1a",
		"5032ee7131ba2a16144d1d9a31946645bfaf5269c79c405511493d0739ccdafd",
		"bd08572b0005526f2667e7990029119e199152139706930930dd4c9a1cd40fec",
	}
	if len(manifests) != len(want) {
		t.Fatalf("got %d manifests, Pepr rendered %d", len(manifests), len(want))
	}
	for i, resource := range manifests {
		content := resource.obj.UnstructuredContent()
		if resource.obj.GetAPIVersion() != resource.gvr.GroupVersion().String() {
			t.Fatalf("incorrect API version on %s", resource.obj.GetName())
		}
		output := object{"kind": content["kind"], "metadata": content["metadata"], "spec": content["spec"]}
		raw, err := json.Marshal(output)
		if err != nil {
			t.Fatal(err)
		}
		if got := fmt.Sprintf("%x", sha256.Sum256(raw)); got != want[i] {
			t.Errorf("%s/%s differs from Pepr 1.20.0: got %s, want %s", resource.obj.GetKind(), resource.obj.GetName(), got, want[i])
		}
	}
}
