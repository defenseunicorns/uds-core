// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package policies

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"slices"
	"testing"

	admissionv1 "k8s.io/api/admissionregistration/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
	yamlutil "k8s.io/apimachinery/pkg/util/yaml"
)

func TestCore118IstioPolicyDelta(t *testing.T) {
	data, err := os.ReadFile("testdata/core-1.18-istio-delta.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		SourceRevision string
		Cases          []struct {
			Name, Function string
			Args           []json.RawMessage
			Result         json.RawMessage
		}
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	if fixture.SourceRevision != "28bc4221ff6add733ae666196ef949124b727bd6" || len(fixture.Cases) != 4 {
		t.Fatal("expected the four additional Core 1.18.0 Istio cases")
	}
	for _, tc := range fixture.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			actual, _, err := helperResult(tc.Function, tc.Args)
			if err != nil {
				t.Fatal(err)
			}
			if tc.Name == "checkIstioAmbientOverrides > should allow inbound bypass on Pepr admission pods only" {
				// Core 1.18's helper exempts its own old admission pod. The native
				// helper may reject this annotation because neither installation
				// routes requests for pepr-system pods to those policy checks.
				// TestCore118InstalledScope verifies the actual Helm selectors.
				meta := obj(tc.Args[0]).Object("metadata")
				labels := meta.Object("labels")
				if tc.Function != "checkIstioAmbientOverrides" || meta.String("namespace") != "pepr-system" ||
					labels.String("app") != "pepr-uds-core" || labels.String("pepr.dev/controller") != "admission" {
					t.Fatal("the only scoped difference applies to the historical Pepr admission pod")
				}
				assertJSON(t, tc.Result, []string{}, "Core 1.18 expectation")
				result, ok := actual.([]string)
				if ok && slices.Equal(result, []string{"ambient.istio.io/bypass-inbound-capture"}) {
					t.Log("unrouted native helper differs for the historical Pepr admission pod")
					return
				}
			}
			assertJSON(t, tc.Result, actual, "Core 1.18 helper result")
		})
	}
}

func TestCore118InstalledScope(t *testing.T) {
	manifest := os.Getenv("UDS_PEPR_PARITY_MANIFEST")
	if manifest == "" {
		t.Skip("requires the Pepr 1.18 manifest built from the pinned checkout")
	}
	pepr, err := os.ReadFile(manifest)
	if err != nil {
		t.Fatal(err)
	}
	checkCore118PodScope(t, pepr, false)
	for _, narrow := range []bool{false, true} {
		rendered, err := exec.Command("uds", "zarf", "tools", "helm", "template", "uds-controller", "../../../chart",
			"--namespace", "uds-system", "--kube-version", "1.37.1", "--api-versions", "admissionregistration.k8s.io/v1/MutatingAdmissionPolicy",
			"--set", fmt.Sprintf("nativeAdmission.narrowCallbacks=%t", narrow)).Output()
		if err != nil {
			t.Fatalf("rendering native callbacks (narrow=%t): %v", narrow, err)
		}
		checkCore118PodScope(t, rendered, true)
	}
}

// Match the actual namespace selectors on every callback that handles Pod
// creation and on both CEL validation bindings that enforce ambient overrides.
// A selector that excludes pepr-system rules the policy out before CEL or Go.
func checkCore118PodScope(t *testing.T, rendered []byte, native bool) {
	t.Helper()
	decoder := yamlutil.NewYAMLOrJSONDecoder(bytes.NewReader(rendered), 4096)
	podHooks := map[string]bool{}
	bindings := map[string]bool{}
	checkSelector := func(name string, selector *metav1.LabelSelector) bool {
		t.Helper()
		if selector == nil {
			t.Fatalf("%s would also select pepr-system", name)
		}
		compiled, err := metav1.LabelSelectorAsSelector(selector)
		if err != nil {
			t.Fatal(err)
		}
		if compiled.Matches(labels.Set{"kubernetes.io/metadata.name": "pepr-system"}) {
			t.Errorf("%s would also select pepr-system", name)
		}
		return compiled.Matches(labels.Set{"kubernetes.io/metadata.name": "default"})
	}
	for {
		var doc struct {
			Kind     string
			Webhooks []struct {
				Name              string
				NamespaceSelector *metav1.LabelSelector
				Rules             []admissionv1.RuleWithOperations
			}
			Spec struct {
				PolicyName     string
				MatchResources admissionv1.MatchResources
			}
		}
		err := decoder.Decode(&doc)
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		switch doc.Kind {
		case "MutatingWebhookConfiguration", "ValidatingWebhookConfiguration":
			for _, hook := range doc.Webhooks {
				for _, rule := range hook.Rules {
					if !(slices.Contains(rule.APIGroups, "") || slices.Contains(rule.APIGroups, "*")) ||
						!(slices.Contains(rule.APIVersions, "v1") || slices.Contains(rule.APIVersions, "*")) ||
						!(slices.Contains(rule.Operations, admissionv1.Create) || slices.Contains(rule.Operations, admissionv1.OperationAll)) ||
						!(slices.Contains(rule.Resources, "pods") || slices.Contains(rule.Resources, "*") || slices.Contains(rule.Resources, "*/*")) {
						continue
					}
					if checkSelector(hook.Name, hook.NamespaceSelector) {
						podHooks[doc.Kind] = true
					}
				}
			}
		case "ValidatingAdmissionPolicyBinding":
			name := doc.Spec.PolicyName
			if name == "uds-native-pod-profile" || name == "uds-native-controller-pod-recovery" {
				if checkSelector(name, doc.Spec.MatchResources.NamespaceSelector) && name == "uds-native-pod-profile" {
					podHooks["native profile"] = true
				}
				bindings[name] = true
			}
		}
	}
	if !podHooks["MutatingWebhookConfiguration"] || !podHooks["ValidatingWebhookConfiguration"] {
		t.Fatal("expected validating and mutating Pod registrations covering the default namespace")
	}
	if native && (!podHooks["native profile"] || len(bindings) != 2) {
		t.Fatal("expected the native Pod profile and recovery bindings")
	}
}
