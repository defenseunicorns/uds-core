// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"testing"

	jsonpatch "gopkg.in/evanphx/json-patch.v4"
	"sigs.k8s.io/yaml"
)

func TestPreflightMigratesOnlyStockFalcoGrant(t *testing.T) {
	const template = "../../../falco/chart/templates/uds-exemption.yaml"
	manifest, err := os.ReadFile(template)
	if err != nil {
		t.Fatal(err)
	}
	for _, scenario := range []string{"stock", "foreign owner", "foreign release", "different namespace", "custom policies", "also invalid", "concurrent change"} {
		t.Run(scenario, func(t *testing.T) {
			var stored map[string]any
			if err := yaml.Unmarshal(manifest, &stored); err != nil {
				t.Fatal(err)
			}
			meta := stored["metadata"].(map[string]any)
			meta["uid"], meta["resourceVersion"] = "stock-id", "5"
			labels := map[string]any{"meta.helm.sh/release-name": "uds-falco-config", "meta.helm.sh/release-namespace": "falco"}
			meta["annotations"] = labels
			manager := "helm"
			if scenario == "foreign owner" {
				manager = "tenant"
			}
			if scenario == "foreign release" {
				labels["meta.helm.sh/release-namespace"] = "other"
			}
			meta["managedFields"] = []any{map[string]any{"manager": manager, "fieldsV1": map[string]any{"f:spec": map[string]any{"f:exemptions": map[string]any{}}}, "fieldsType": "FieldsV1"}}
			spec := stored["spec"].(map[string]any)
			entries := spec["exemptions"].([]any)
			entry := entries[0].(map[string]any)
			matcher := entry["matcher"].(map[string]any)
			if scenario == "different namespace" {
				matcher["namespace"] = "other"
			}
			if scenario == "custom policies" {
				entry["policies"] = []any{"DisallowPrivileged"}
			}
			other := map[string]any{"matcher": map[string]any{"name": "other", "namespace": "demo"}, "policies": []any{"RestrictVolumeTypes"}}
			if scenario == "also invalid" {
				other["matcher"].(map[string]any)["name"] = "(?=other)"
			}
			spec["exemptions"] = append(entries, other)
			want, err := json.Marshal(stored)
			if err != nil {
				t.Fatal(err)
			}
			matcher["name"] = historicalFalcoMatcher
			current, err := json.Marshal(stored)
			if err != nil {
				t.Fatal(err)
			}
			patches := 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodGet && r.URL.Path == "/apis/uds.dev/v1alpha1/exemptions" {
					json.NewEncoder(w).Encode(map[string]any{"apiVersion": "uds.dev/v1alpha1", "kind": "ExemptionList", "items": []json.RawMessage{current}})
					return
				}
				if r.Method != http.MethodPatch || r.URL.Path != "/apis/uds.dev/v1alpha1/namespaces/uds-policy-exemptions/exemptions/falco" || r.URL.Query().Get("fieldManager") != "helm" {
					t.Errorf("unexpected request %s %s", r.Method, r.URL)
					http.Error(w, "unexpected", 400)
					return
				}
				patches++
				patchBytes, err := io.ReadAll(r.Body)
				if err != nil {
					t.Error(err)
					return
				}
				patch, err := jsonpatch.DecodePatch(patchBytes)
				if err != nil {
					t.Error(err)
					return
				}
				if scenario == "concurrent change" {
					meta["resourceVersion"] = "6"
					current, _ = json.Marshal(stored)
				}
				next, err := patch.Apply(current)
				if err != nil {
					http.Error(w, "conflicting resource version", 409)
					return
				}
				current = next
				w.Write(current)
			}))
			defer server.Close()
			c := cluster{ctx: context.Background(), server: server.URL, http: server.Client(), falcoManifest: template}
			err = c.preflightExemptions()
			if scenario != "stock" {
				if err == nil {
					t.Fatal("expected a safe preflight failure")
				}
				if scenario != "concurrent change" && patches != 0 {
					t.Fatal("patched a custom grant")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if err = c.preflightExemptions(); err != nil {
				t.Fatal(err)
			}
			var gotObject, wantObject any
			if err = json.Unmarshal(current, &gotObject); err != nil {
				t.Fatal(err)
			}
			if err = json.Unmarshal(want, &wantObject); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(gotObject, wantObject) || patches != 1 {
				t.Fatalf("did not exclusively migrate the stock matcher once; patches=%d", patches)
			}
		})
	}
}
