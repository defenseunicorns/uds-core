// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package hostauth

import (
	"encoding/json"
	"maps"
	"strings"
	"testing"

	api "github.com/defenseunicorns/uds-core/src/go-controller/api/uds/v1alpha1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"
	"k8s.io/client-go/kubernetes/fake"
)

func testPackage(t *testing.T) *api.UDSPackage {
	t.Helper()
	var pkg api.UDSPackage
	if err := json.Unmarshal([]byte(`{
        "metadata":{"namespace":"apps","name":"tenant"},
        "spec":{"network":{"expose":[{"host":"app","service":"web","port":80,"selector":{"app":"web"}}]},
                "sso":[{"name":"Browser","clientId":"app2","authservice":{"host":{"exposeHost":"app"}}}]}
    }`), &pkg); err != nil {
		t.Fatal(err)
	}
	return &pkg
}

func pointer[T any](v T) *T { return &v }

func TestHostAuthentication(t *testing.T) {
	pkg := testPackage(t)
	if err := ValidatePackage(pkg, "uds.dev", "admin.uds.dev"); err != nil {
		t.Fatal(err)
	}
	if got := EffectiveRedirectURIs(pkg, &pkg.Spec.Sso[0], "uds.dev"); len(got) != 1 || got[0] != "https://app.uds.dev/authservice/callback" {
		t.Fatal(got)
	}
	for _, tc := range []struct {
		name   string
		mutate func(*api.Spec)
		want   string
	}{
		{"empty callback", func(s *api.Spec) { s.Sso[0].RedirectUris = []string{} }, "callback"},
		{"duplicate host", func(s *api.Spec) { s.Network.Expose = append(s.Network.Expose, s.Network.Expose[0]) }, "one exposure"},
		{"legacy and host", func(s *api.Spec) { s.Sso[0].EnableAuthserviceSelector = map[string]string{} }, "cannot be combined"},
		{"shared waypoint", func(s *api.Spec) {
			s.Sso = append(s.Sso, api.Sso{ClientID: "app2-waypoint", EnableAuthserviceSelector: map[string]string{"app": "other"}})
		}, "distinct waypoint"},
		{"long waypoint", func(s *api.Spec) { s.Sso[0].ClientID = strings.Repeat("a", 55) }, "63-character"},
		{"admin gateway", func(s *api.Spec) { s.Network.Expose[0].Gateway = pointer("admin") }, "tenant HTTP"},
		{"public client", func(s *api.Spec) { s.Sso[0].PublicClient = pointer(true) }, "confidential"},
		{"wildcard monitor", func(s *api.Spec) {
			s.Monitor = []api.Monitor{{Selector: map[string]string{"app": "web"}, Path: pointer("/metrics/{**}")}}
		}, "literal monitoring"},
		{"disjoint monitor", func(s *api.Spec) {
			s.Monitor = []api.Monitor{{Selector: map[string]string{"app": "other"}, Path: pointer("/metrics*")}}
		}, ""},
		{"relative SAML callback", func(s *api.Spec) {
			s.Sso = append(s.Sso, api.Sso{Protocol: pointer(api.Saml), RootURL: pointer("https://app.uds.dev/"), Attributes: map[string]string{"saml_assertion_consumer_url_post": "authservice/callback"}})
		}, "overlaps"},
		{"other login", func(s *api.Spec) {
			s.Sso = append(s.Sso, api.Sso{RedirectUris: []string{"https://app.uds.dev/.well-known/app-callback"}})
		}, ""},
		{"overlapping exposure", func(s *api.Spec) {
			s.Network.Expose = append(s.Network.Expose, api.Expose{Host: pointer("other"), Selector: map[string]string{"tier": "api"}})
		}, "conflicts"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			changed := pkg.DeepCopy()
			tc.mutate(changed.Spec)
			err := ValidatePackage(changed, "uds.dev", "admin.uds.dev")
			if (tc.want == "" && err != nil) || (tc.want != "" && (err == nil || !strings.Contains(err.Error(), tc.want))) {
				t.Fatalf("want %q, got %v", tc.want, err)
			}
		})
	}
}

func TestCallbackAndExclusions(t *testing.T) {
	for _, path := range []string{"/", "/logout", "/.well-known/uds-host-auth/x", "/.well-known/uds-host-route/x", "/cb;param=test", "/a/../callback", "//cb", "/callback?x=true", "/bad%2Fcb", "/*"} {
		if validCallback("https://app.uds.dev"+path, "app.uds.dev") {
			t.Errorf("accepted reserved callback %s", path)
		}
	}
	valid := []api.ExcludedRoutes{
		{Name: "git", Methods: []string{"GET"}, Path: api.Path{Suffix: pointer("/info/refs")}},
		{Name: "lfs", Methods: []string{"POST"}, Path: api.Path{Contains: pointer(".git/info/lfs/")}},
	}
	if err := validateExclusions(valid, "/authservice/callback"); err != nil {
		t.Fatal(err)
	}
	for _, rule := range []api.ExcludedRoutes{
		valid[0],
		{Name: "dup", Methods: []string{"GET", "GET"}, Path: api.Path{Exact: pointer("/test")}},
		{Name: "invalid", Methods: []string{"GET POST"}, Path: api.Path{Exact: pointer("/test")}},
		{Name: "logout", Methods: []string{"GET"}, Path: api.Path{Exact: pointer("/logout")}},
		{Name: "collision", Methods: []string{"GET"}, Path: api.Path{Prefix: pointer("/authservice/")}},
		{Name: "ambiguous", Methods: []string{"GET"}, Path: api.Path{Prefix: pointer("/git")}},
		{Name: "encoded", Methods: []string{"GET"}, Path: api.Path{Exact: pointer("/%2e/app")}},
		{Name: "both", Methods: []string{"GET"}, Path: api.Path{Exact: pointer("/app"), Suffix: pointer("/git")}},
	} {
		if err := validateExclusions(append(valid, rule), "/authservice/callback"); err == nil {
			t.Errorf("accepted invalid rule %s", rule.Name)
		}
	}
}

func TestResolveProtectedService(t *testing.T) {
	pkg := testPackage(t)
	ctx := t.Context()
	kube := fake.NewClientset().CoreV1()
	if err := CheckHostServices(ctx, kube, pkg); err != nil {
		t.Fatal(err)
	}
	if err := ResolveHostSelectors(ctx, kube, pkg); err == nil || !strings.Contains(err.Error(), "requires Service web to exist") {
		t.Fatal(err)
	}
	svc := &corev1.Service{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "apps"}, Spec: corev1.ServiceSpec{
		Selector: map[string]string{"app": "web", "release": "blue"}, Ports: []corev1.ServicePort{{Port: 80}},
	}}
	if _, err := kube.Services("apps").Create(ctx, svc, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	if err := CheckHostServices(ctx, kube, pkg); err != nil {
		t.Fatal(err)
	}
	expose := &pkg.Spec.Network.Expose[0]
	if len(expose.Selector) != 1 || pkg.Spec.Sso[0].EnableAuthserviceSelector != nil {
		t.Fatal("admission persisted a resolved selector")
	}
	pkg.Spec.Network.Allow = []api.Allow{{Direction: api.Ingress, Selector: map[string]string{"release": "blue", "tier": "app"}}}
	if err := ResolveHostSelectors(ctx, kube, pkg); err == nil || !strings.Contains(err.Error(), "network.allow[0]") {
		t.Fatal(err)
	}
	rule := &pkg.Spec.Network.Allow[0]
	rule.PodLabels, rule.Selector = rule.Selector, nil
	if err := CheckHostServices(ctx, kube, pkg); err == nil || !strings.Contains(err.Error(), "network.allow[0]") {
		t.Fatal("ignored deprecated ingress selector", err)
	}
	pkg.Spec.Network.Allow[0].RemoteProtocol = pointer(api.RemoteProtocolUDP)
	if err := ResolveHostSelectors(ctx, kube, pkg); err != nil {
		t.Fatal(err)
	}
	if !maps.Equal(expose.Selector, svc.Spec.Selector) || !maps.Equal(pkg.Spec.Sso[0].EnableAuthserviceSelector, svc.Spec.Selector) {
		t.Fatal("incomplete resolution")
	}
	for _, pair := range []struct {
		kind   string
		mutate func(*corev1.Service)
		want   string
	}{
		{"external", func(s *corev1.Service) { s.Spec.Type = corev1.ServiceTypeExternalName }, "ExternalName"},
		{"empty selector", func(s *corev1.Service) { s.Spec.Selector = nil }, "non-empty"},
		{"selector mismatch", func(s *corev1.Service) { s.Spec.Selector["app"] = "other" }, "must include"},
		{"different port", func(s *corev1.Service) { s.Spec.Ports[0].Port = 8080 }, "TCP port"},
		{"different target", func(s *corev1.Service) { s.Spec.Ports[0].TargetPort = intstr.FromInt32(8080) }, "expects targetPort"},
		{"named target changed", func(s *corev1.Service) { s.Spec.Ports[0].TargetPort = intstr.FromString("web") }, "before changing"},
	} {
		t.Run(pair.kind, func(t *testing.T) {
			candidate := svc.DeepCopy()
			pair.mutate(candidate)
			if _, err := ValidateProtectedService(pkg, expose, candidate, svc); err == nil || !strings.Contains(err.Error(), pair.want) {
				t.Fatal(err)
			}
		})
	}
}
