// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package network

import (
	"reflect"
	"strings"
	"testing"

	uds "github.com/defenseunicorns/uds-core/src/go-controller/api/uds/v1alpha1"
	"github.com/defenseunicorns/uds-core/src/go-controller/internal/utils"
	"k8s.io/utils/ptr"
)

func TestHostGrantsCoverOnlySelectedServices(t *testing.T) {
	pkg := &uds.UDSPackage{Spec: &uds.Spec{}}
	for _, id := range []string{"blue", "green"} {
		pkg.Spec.Sso = append(pkg.Spec.Sso, uds.Sso{
			ClientID: id, Authservice: &uds.Authservice{Host: uds.Host{ExposeHost: id}},
			EnableAuthserviceSelector: map[string]string{"app": "web", "version": id},
		})
	}
	broad := map[string]string{"app": "web"}
	exact := pkg.Spec.Sso[0].EnableAuthserviceSelector
	partial := map[string]string{"app": "web", "tier": "metrics"}
	for _, tc := range []struct {
		selector       map[string]string
		allow, monitor []string
	}{
		{broad, []string{"", "blue-waypoint", "green-waypoint"}, []string{"", "blue-waypoint", "green-waypoint"}},
		{exact, []string{"blue-waypoint"}, []string{"blue-waypoint"}},
		{partial, []string{""}, []string{"", "blue-waypoint", "green-waypoint"}},
	} {
		names := func(targets []GrantTarget) []string {
			var result []string
			for _, target := range targets {
				result = append(result, target.Waypoint)
			}
			return result
		}
		rule := uds.Allow{Selector: tc.selector, Direction: uds.Ingress}
		if got := names(AllowTargets(pkg, rule)); !reflect.DeepEqual(got, tc.allow) {
			t.Errorf("ingress %v: %v", tc.selector, got)
		}
		if got := names(MonitorTargets(pkg, uds.Monitor{Selector: tc.selector}, tc.selector)); !reflect.DeepEqual(got, tc.monitor) {
			t.Errorf("monitor %v: %v", tc.selector, got)
		}
		rule.RemoteProtocol = ptr.To(uds.RemoteProtocolUDP)
		if got := names(AllowTargets(pkg, rule)); !reflect.DeepEqual(got, []string{""}) {
			t.Error("UDP was sent to a host waypoint", got)
		}
	}
	seen := map[string]bool{}
	for _, suffix := range []string{"first", "second"} {
		rule := uds.Allow{Direction: uds.Ingress, Selector: broad, Description: ptr.To(strings.Repeat("a", 260) + suffix)}
		for _, target := range AllowTargets(pkg, rule)[1:] {
			name := utils.SanitizeResourceName("protect-example-" + target.GrantName)
			if seen[name] {
				t.Fatal("truncation collapsed distinct waypoint grants")
			}
			seen[name] = true
		}
	}
}
