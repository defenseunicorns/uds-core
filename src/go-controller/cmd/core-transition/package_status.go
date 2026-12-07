// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
)

func (c cluster) prepareWriterHandoff() error {
	// Both the Go Package informer and the admission topology cache expect the
	// current status shape. Normalize storage while the Pepr watcher can still run.
	continuation := ""
	for {
		query := url.Values{"limit": {"20"}}
		if continuation != "" {
			query.Set("continue", continuation)
		}
		raw, err := c.request(http.MethodGet, "/apis/uds.dev/v1alpha1/packages?"+query.Encode(), nil, false)
		if err != nil {
			return err
		}
		var page struct {
			Metadata struct {
				Continue string `json:"continue"`
			} `json:"metadata"`
			Items []object `json:"items"`
		}
		if err := json.Unmarshal(raw, &page); err != nil {
			return err
		}
		for _, pkg := range page.Items {
			if err := c.normalizeAuthserviceStatus(pkg); err != nil {
				return fmt.Errorf("normalize Package %s/%s status before watcher handoff: %w",
					str(pkg, "metadata", "namespace"), str(pkg, "metadata", "name"), err)
			}
		}
		continuation = page.Metadata.Continue
		if continuation == "" {
			return c.drain()
		}
	}
}

func (c cluster) normalizeAuthserviceStatus(pkg object) error {
	field := get(pkg, "status", "authserviceClients")
	if field == nil {
		return nil
	}
	clients, ok := field.([]any)
	if !ok {
		return fmt.Errorf("expected status.authserviceClients array")
	}
	var migrated []object
	for _, client := range clients {
		switch entry := client.(type) {
		case map[string]any:
			// Already in the current format.
		case string:
			migrated = append(migrated, object{"clientId": entry, "selector": legacyAuthserviceSelector(pkg, entry)})
		default:
			return fmt.Errorf("unexpected authservice client entry of type %T", entry)
		}
	}
	if len(migrated) == 0 {
		return nil
	}
	if len(migrated) != len(clients) {
		return fmt.Errorf("mixed legacy and current authservice clients")
	}

	// Test the version used to derive the selectors. A concurrent change stops
	// the handoff; a retry lists fresh data, including any concurrent deletions.
	patch, err := json.Marshal(append(preconditions(pkg), object{"op": "replace", "path": "/status/authserviceClients", "value": migrated}))
	if err != nil {
		return err
	}
	path := "/apis/uds.dev/v1alpha1/namespaces/" + str(pkg, "metadata", "namespace") + "/packages/" + str(pkg, "metadata", "name") + "/status"
	_, err = c.request(http.MethodPatch, path, patch, false)
	return err
}

// Pepr used the first matching spec.sso entry and an empty object for a
// missing selector, including clients no longer present in the desired spec.
func legacyAuthserviceSelector(pkg object, clientID string) map[string]any {
	entries, _ := get(pkg, "spec", "sso").([]any)
	for _, raw := range entries {
		entry, _ := raw.(map[string]any)
		if id, ok := entry["clientId"].(string); ok && id == clientID {
			if selector, ok := entry["enableAuthserviceSelector"].(map[string]any); ok {
				return selector
			}
			break
		}
	}
	return map[string]any{}
}
