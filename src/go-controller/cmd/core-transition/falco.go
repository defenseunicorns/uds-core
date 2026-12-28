// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"slices"

	"github.com/defenseunicorns/uds-core/src/go-controller/internal/admission/exemptions"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"sigs.k8s.io/yaml"
)

const historicalFalcoMatcher = "falco-(?!falcosidekick-).*"

type falcoGrant struct {
	Policies []string
	Matcher  struct{ Kind, Namespace, Name string }
}

// The installed matcher and its replacement have identical name scope in Pepr.
// Read the replacement from the shipped chart so a disconnected upgrade needs
// only the Core package, including when it skips the preparatory release.
func (c cluster) upgradeFalcoMatcher(live *unstructured.Unstructured) error {
	annotations := live.GetAnnotations()
	if live.GetName() != "falco" || live.GetNamespace() != "uds-policy-exemptions" ||
		annotations["meta.helm.sh/release-name"] != "uds-falco-config" || annotations["meta.helm.sh/release-namespace"] != "falco" ||
		live.GetUID() == "" || live.GetResourceVersion() == "" {
		return fmt.Errorf("cannot migrate Falco exemption without the original Helm ownership and resource identity")
	}
	var packaged struct {
		Spec struct{ Exemptions []falcoGrant }
	}
	raw, err := os.ReadFile(c.falcoManifest)
	if err != nil {
		return fmt.Errorf("read packaged Falco exemption: %w", err)
	}
	if err := yaml.Unmarshal(raw, &packaged); err != nil {
		return err
	}
	if len(packaged.Spec.Exemptions) != 1 {
		return fmt.Errorf("expected a single packaged Falco grant")
	}
	grant := packaged.Spec.Exemptions[0]
	if grant.Matcher.Namespace != "falco" || (grant.Matcher.Kind != "" && grant.Matcher.Kind != "pod") ||
		grant.Matcher.Name == "" || len(grant.Policies) == 0 {
		return fmt.Errorf("invalid packaged Falco grant")
	}
	if err := exemptions.ValidatePattern(grant.Matcher.Name); err != nil {
		return err
	}
	slices.Sort(grant.Policies)
	var installed []falcoGrant
	entries, found, err := unstructured.NestedSlice(live.Object, "spec", "exemptions")
	if err != nil || !found {
		return fmt.Errorf("expected Falco exemption entries")
	}
	data, err := json.Marshal(entries)
	if err != nil {
		return err
	}
	if err := json.Unmarshal(data, &installed); err != nil {
		return err
	}
	patch := preconditions(live.Object)
	for i, entry := range installed {
		if entry.Matcher.Name != historicalFalcoMatcher {
			continue
		}
		slices.Sort(entry.Policies)
		if (entry.Matcher.Kind != "" && entry.Matcher.Kind != "pod") || entry.Matcher.Namespace != grant.Matcher.Namespace ||
			!slices.Equal(entry.Policies, grant.Policies) {
			return fmt.Errorf("customized Falco exemption matcher[%d] requires manual RE2 migration", i)
		}
		patch = append(patch, object{"op": "replace", "path": fmt.Sprintf("/spec/exemptions/%d/matcher/name", i), "value": grant.Matcher.Name})
	}
	manager := ""
	for _, field := range live.GetManagedFields() {
		if field.FieldsV1 == nil {
			continue
		}
		var fields map[string]map[string]json.RawMessage
		if err := json.Unmarshal(field.FieldsV1.Raw, &fields); err != nil {
			return err
		}
		if _, owns := fields["f:spec"]["f:exemptions"]; !owns {
			continue
		}
		if (field.Manager != "helm" && field.Manager != "uds" && field.Manager != "zarf") ||
			(manager != "" && manager != field.Manager) {
			return fmt.Errorf("ambiguous or foreign Falco exemption field owner")
		}
		manager = field.Manager
	}
	if manager == "" {
		return fmt.Errorf("missing Helm field owner for Falco exemption")
	}
	data, err = json.Marshal(patch)
	if err != nil {
		return err
	}
	_, err = c.request(http.MethodPatch, "/apis/uds.dev/v1alpha1/namespaces/uds-policy-exemptions/exemptions/falco?fieldManager="+url.QueryEscape(manager), data, false)
	return err
}
