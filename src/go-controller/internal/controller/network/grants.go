// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package network

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"

	uds "github.com/defenseunicorns/uds-core/src/go-controller/api/uds/v1alpha1"
	"github.com/defenseunicorns/uds-core/src/go-controller/internal/hostauth"
	"github.com/defenseunicorns/uds-core/src/go-controller/internal/utils"
)

// GrantTarget keeps the L3/L4 rule and the corresponding mesh grant aligned.
type GrantTarget struct {
	Selector  map[string]string
	Waypoint  string
	GrantName string
}

func waypointGrant(clientID string, rule uds.Allow) GrantTarget {
	waypoint := utils.WaypointName(clientID)
	name := generateName(rule)
	// Put the hash before any user-supplied text so truncation remains safe.
	key, _ := json.Marshal([2]string{waypoint, name})
	digest := sha256.Sum256(key)
	return GrantTarget{
		Selector:  waypointSelector(waypoint),
		Waypoint:  waypoint,
		GrantName: fmt.Sprintf("grant-%x-%s-%s", digest[:8], waypoint, name),
	}
}

// AllowTargets adds one grant for each fully covered protected Service. Keep
// the original direct grant if it can also select other workloads.
func AllowTargets(pkg *uds.UDSPackage, rule uds.Allow) []GrantTarget {
	selector := mergeSelectors(rule.Selector, rule.PodLabels)
	direct := GrantTarget{Selector: selector}
	if rule.Direction != uds.Ingress || pkg.Spec.GetServiceMeshMode() != uds.Ambient {
		return []GrantTarget{direct}
	}
	var waypoints []GrantTarget
	directNeeded := true
	for _, client := range pkg.GetSpec().Sso {
		protected := client.EnableAuthserviceSelector
		if protected == nil {
			continue
		}
		if client.Authservice == nil {
			if selector != nil && hostauth.MatchesLabels(selector, protected) {
				return []GrantTarget{waypointGrant(client.ClientID, rule)}
			}
			continue
		}
		if rule.RemoteProtocol != nil && *rule.RemoteProtocol == uds.RemoteProtocolUDP {
			continue
		}
		if hostauth.MatchesLabels(protected, selector) {
			waypoints = append(waypoints, waypointGrant(client.ClientID, rule))
			if hostauth.MatchesLabels(selector, protected) {
				directNeeded = false
			}
		}
	}
	if directNeeded {
		return append([]GrantTarget{direct}, waypoints...)
	}
	return waypoints
}

// MonitorTargets handles broader scrapes that include ordinary pods and
// multiple protected Services. A host waypoint restricts the scrape path.
func MonitorTargets(pkg *uds.UDSPackage, monitor uds.Monitor, legacySelector map[string]string) []GrantTarget {
	selector := mergeSelectors(monitor.PodSelector, monitor.Selector)
	direct := GrantTarget{Selector: selector}
	if pkg.Spec.GetServiceMeshMode() != uds.Ambient {
		return []GrantTarget{direct}
	}
	var waypoints []GrantTarget
	directNeeded := true
	for _, client := range pkg.GetSpec().Sso {
		protected := client.EnableAuthserviceSelector
		if protected == nil {
			continue
		}
		waypoint := utils.WaypointName(client.ClientID)
		target := GrantTarget{Selector: waypointSelector(waypoint), Waypoint: waypoint}
		if client.Authservice == nil {
			if direct.Waypoint == "" && hostauth.MatchesLabels(legacySelector, protected) {
				direct = target
			}
			continue
		}
		if hostauth.SelectorsOverlap(selector, protected) {
			waypoints = append(waypoints, target)
			if hostauth.MatchesLabels(selector, protected) {
				directNeeded = false
			}
		}
	}
	if directNeeded || direct.Waypoint != "" {
		return append([]GrantTarget{direct}, waypoints...)
	}
	return waypoints
}
