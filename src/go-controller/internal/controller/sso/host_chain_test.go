// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package sso

import (
	"context"
	"encoding/json"
	"testing"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"

	uds "github.com/defenseunicorns/uds-core/src/go-controller/api/uds/v1alpha1"
)

func TestHostChainSurvivesMixedModeConfigUpdates(t *testing.T) {
	ctx := context.Background()
	kube := fake.NewClientset(&corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: authserviceSecretName, Namespace: authserviceNamespace},
		Data: map[string][]byte{authserviceSecretKey: []byte(`{"chains":[{
			"name":"z-browser","match":{"header":":authority","equality":"app.uds.dev"},
			"filters":[{"oidc_override":{"client_id":"z-browser","id_token":{"header":"x-uds-authservice-token","preamble":"Bearer"}}}]
		}]}`)},
	})
	cfg, err := getAuthserviceConfig(ctx, kube.CoreV1())
	if err != nil {
		t.Fatal(err)
	}
	legacy := buildChain(uds.Sso{}, Client{ClientID: "a-legacy", RedirectUris: []string{"https://app.uds.dev.example/callback"}}, "uds.dev")
	cfg.Chains = append([]AuthserviceChain{legacy}, cfg.Chains...)
	sortChains(cfg.Chains)
	if _, err := updateAuthserviceConfig(ctx, kube.CoreV1(), cfg); err != nil {
		t.Fatal(err)
	}
	got, err := getAuthserviceConfig(ctx, kube.CoreV1())
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Chains) != 2 || got.Chains[0].Name != "z-browser" || got.Chains[1].Match.Prefix != "app.uds.dev.example" {
		t.Fatalf("wrong chain order or selector: %+v", got.Chains)
	}
	host := got.Chains[0]
	token := host.Filters[0].OIDCOverride.IDToken
	if host.Match.Equality != "app.uds.dev" || token == nil || token.Header != "x-uds-authservice-token" || token.Preamble != "Bearer" {
		t.Fatal("lost host match or ID token override")
	}
	generated := buildChain(uds.Sso{Authservice: &uds.Authservice{}}, Client{ClientID: "z-browser", RedirectUris: []string{"https://app.uds.dev/authservice/callback"}}, "uds.dev")
	if generated.Match != host.Match || *generated.Filters[0].OIDCOverride.IDToken != *token {
		t.Fatal("fresh host client differs from the released wire format")
	}
	fields, err := json.Marshal(generated.Match)
	if err != nil || string(fields) != `{"header":":authority","equality":"app.uds.dev"}` {
		t.Fatalf("expected a single host match, got %s (%v)", fields, err)
	}
	if legacy.Filters[0].OIDCOverride.IDToken != nil {
		t.Fatal("legacy chain gained host-only token forwarding")
	}
}

func TestRetirePeprSelectorPoliciesKeepsUnrelatedResources(t *testing.T) {
	ctx := context.Background()
	pkg := &uds.UDSPackage{ObjectMeta: metav1.ObjectMeta{Namespace: "apps", Name: "pkg", UID: "owner", Generation: 2}, Status: &uds.PackageStatus{AuthserviceClients: []uds.AuthserviceClient{{ClientID: "browser"}}}}
	dyn := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{authPolicyGVR: "AuthorizationPolicyList", requestAuthGVR: "RequestAuthenticationList"})
	rc := dyn.Resource(authPolicyGVR).Namespace(pkg.Namespace)
	for _, name := range []string{"browser-authservice", "browser-jwt-authz", "other-authservice"} {
		obj := &unstructured.Unstructured{Object: map[string]any{"kind": "AuthorizationPolicy", "apiVersion": "security.istio.io/v1beta1"}}
		obj.SetName(name)
		obj.SetNamespace(pkg.Namespace)
		obj.SetLabels(map[string]string{"uds/package": pkg.Name, "uds/generation": "1"})
		owner := metav1.OwnerReference{APIVersion: "uds.dev/v1alpha1", Kind: "Package", Name: pkg.Name, UID: pkg.UID}
		if name == "browser-jwt-authz" {
			owner.UID = "another-owner"
		}
		obj.SetOwnerReferences([]metav1.OwnerReference{owner})
		obj.SetUID("physical")
		obj.SetResourceVersion("1")
		if _, err := rc.Create(ctx, obj, metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	if err := RetireAuthservicePolicies(ctx, dyn, pkg); err != nil {
		t.Fatal(err)
	}
	if _, err := rc.Get(ctx, "browser-authservice", metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("stale selector policy survived: %v", err)
	}
	for _, name := range []string{"browser-jwt-authz", "other-authservice"} {
		if _, err := rc.Get(ctx, name, metav1.GetOptions{}); err != nil {
			t.Fatal(err)
		}
	}
}
