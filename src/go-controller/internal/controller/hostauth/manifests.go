// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

// Package hostauth renders and reconciles the Istio resources that protect
// host-based Authservice routes at the tenant gateway and at the workload.
package hostauth

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"sort"
	"strconv"
	"strings"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/utils/ptr"

	api "github.com/defenseunicorns/uds-core/src/go-controller/api/uds/v1alpha1"
	"github.com/defenseunicorns/uds-core/src/go-controller/internal/config"
	hostcheck "github.com/defenseunicorns/uds-core/src/go-controller/internal/hostauth"
	"github.com/defenseunicorns/uds-core/src/go-controller/internal/utils"
)

const (
	gatewayNamespace    = "istio-tenant-gateway"
	gatewayPrincipal    = "cluster.local/ns/istio-tenant-gateway/sa/tenant-ingressgateway"
	prometheusPrincipal = "cluster.local/ns/monitoring/sa/kube-prometheus-stack-prometheus"
)

type object = map[string]any

type resourceType struct {
	kind string
	gvr  schema.GroupVersionResource
}

var (
	telemetry     = resourceType{"Telemetry", schema.GroupVersionResource{Group: "telemetry.istio.io", Version: "v1", Resource: "telemetries"}}
	authorization = resourceType{"AuthorizationPolicy", schema.GroupVersionResource{Group: "security.istio.io", Version: "v1", Resource: "authorizationpolicies"}}
	requestAuth   = resourceType{"RequestAuthentication", schema.GroupVersionResource{Group: "security.istio.io", Version: "v1", Resource: "requestauthentications"}}
	extension     = resourceType{"TrafficExtension", schema.GroupVersionResource{Group: "extensions.istio.io", Version: "v1alpha1", Resource: "trafficextensions"}}
	envoyFilter   = resourceType{"EnvoyFilter", schema.GroupVersionResource{Group: "networking.istio.io", Version: "v1alpha3", Resource: "envoyfilters"}}
)

type manifest struct {
	gvr schema.GroupVersionResource
	obj *unstructured.Unstructured
}

// Match Pepr's JSON.stringify binding, including literal '<', '>' and '&' in rules.
func revisionHash(fields ...any) string {
	var content bytes.Buffer
	encoder := json.NewEncoder(&content)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(fields); err != nil {
		// Only typed data decoded from the Package JSON enters a revision.
		panic(err)
	}
	digest := sha256.Sum256(bytes.TrimSuffix(content.Bytes(), []byte("\n")))
	return fmt.Sprintf("%x", digest[:8])
}

func workloadPrefix(pkg *api.UDSPackage, expose *api.Expose, client *api.Sso, host string) string {
	entries := make([][2]string, 0, len(expose.Selector))
	for key, value := range expose.Selector {
		entries = append(entries, [2]string{key, value})
	}
	// JavaScript sorts the string representation of each key,value pair.
	sort.Slice(entries, func(i, j int) bool {
		return entries[i][0]+","+entries[i][1] < entries[j][0]+","+entries[j][1]
	})
	binding := revisionHash(host, client.ClientID, pkg.Spec.GetServiceMeshMode() == api.Sidecar, entries)
	return "host-auth-" + string(pkg.UID) + "-" + binding
}

// HostAuthRouteName identifies the route and its gateway filters as one revision.
// Workload guards stay stable when only the browser or native rules change.
func HostAuthRouteName(pkg *api.UDSPackage, expose *api.Expose, client *api.Sso) string {
	cfg := config.Get()
	host := hostcheck.FQDN(expose, cfg.Domain, cfg.AdminDomain)
	return routeName(pkg, expose, client, workloadPrefix(pkg, expose, client, host), cfg.Domain)
}

func routeName(pkg *api.UDSPackage, expose *api.Expose, client *api.Sso, prefix, domain string) string {
	var redirect *string
	if uris := hostcheck.EffectiveRedirectURIs(pkg, client, domain); len(uris) > 0 {
		redirect = &uris[0]
	}
	// Pepr hashes the object returned by the Kubernetes API. Its unstructured
	// encoder orders fields lexically, while the Go CRD type declares name
	// before methods. Preserve the wire order to reuse the live route and
	// gateway policies even when the Package generation has not changed.
	rules := make([]object, 0, len(client.Authservice.Host.ExcludedRoutes))
	for _, rule := range client.Authservice.Host.ExcludedRoutes {
		rules = append(rules, object{"methods": rule.Methods, "name": rule.Name, "path": rule.Path})
	}
	target := expose.TargetPort
	if target == nil {
		target = expose.Port
	}
	hash := revisionHash(prefix, expose.Service, expose.Port, target, redirect, rules, ptr.Deref(client.Authservice.Host.ForwardToken, false))
	return "uds-host-auth-" + string(pkg.UID) + "-" + hash
}

func workloadTarget(sidecar bool, expose *api.Expose, client *api.Sso) object {
	if sidecar {
		labels := object{}
		for k, v := range expose.Selector {
			labels[k] = v
		}
		return object{"selector": object{"matchLabels": labels}}
	}
	return object{"targetRefs": []any{object{
		"group": "gateway.networking.k8s.io", "kind": "Gateway", "name": hostcheck.WaypointName(client.ClientID),
	}}}
}

// Ambient monitoring grants are L4. Restrict Prometheus to the selected
// metrics paths at the waypoint, preserving the configured port/path order.
func offPathOperations(pkg *api.UDSPackage, selector map[string]string) []any {
	var ports []string
	grouped := map[string][]string{}
	for _, monitor := range pkg.GetSpec().Monitor {
		target := monitor.PodSelector
		if target == nil {
			target = monitor.Selector
		}
		if !hostcheck.SelectorsOverlap(target, selector) {
			continue
		}
		port := strconv.FormatFloat(monitor.TargetPort, 'f', -1, 64)
		path := ptr.Deref(monitor.Path, "")
		if path == "" {
			path = "/metrics"
		}
		if _, seen := grouped[port]; !seen {
			ports = append(ports, port)
		}
		if !slices.Contains(grouped[port], path) {
			grouped[port] = append(grouped[port], path)
		}
	}
	var operations []any
	for _, port := range ports {
		paths := make([]any, 0, len(grouped[port]))
		for _, p := range grouped[port] {
			paths = append(paths, p)
		}
		operations = append(operations, object{"operation": object{"ports": []any{port}, "notPaths": paths}})
	}
	return operations
}

func ingressPolicy(hosts []any, key string) object {
	return object{
		"selector": object{"matchLabels": object{"app": "tenant-ingressgateway"}},
		"action":   "CUSTOM",
		"provider": object{"name": "authservice"},
		"rules": []any{object{
			"to":   []any{object{"operation": object{"hosts": hosts}}},
			"when": []any{object{"key": "experimental.envoy.filters.http.lua[" + key + "]", "notValues": []any{"native"}}},
		}},
	}
}

func workloadRules(hosts []any, inputs filterInputs, offPath []any) []any {
	key := "experimental.envoy.filters.http.lua[" + inputs.MetadataKey + "]"
	browser := object{"key": key, "values": []any{"browser"}}
	requireClaim := func(claim, value string) object {
		return object{"when": []any{browser, object{"key": claim, "notValues": []any{value}}}}
	}
	rules := []any{
		object{"to": []any{object{"operation": object{"notHosts": hosts}}}},
		requireClaim("request.auth.audiences", inputs.ClientID),
		requireClaim("request.auth.claims[iss]", inputs.Issuer),
		object{"when": []any{object{"key": key, "notValues": []any{"browser", "native"}}}},
		requireClaim("request.auth.presenter", inputs.ClientID),
	}
	source := func(principal string) []any {
		return []any{object{"source": object{"principals": []any{principal}}}}
	}
	for _, rule := range rules {
		rule.(object)["from"] = source(gatewayPrincipal)
	}
	if len(offPath) > 0 {
		rules = append(rules, object{"from": source(prometheusPrincipal), "to": offPath})
	}
	return rules
}

func hostManifests(pkg *api.UDSPackage, expose *api.Expose, client *api.Sso, namespaceUID types.UID) ([]manifest, error) {
	if expose == nil || expose.Port == nil || len(expose.Selector) == 0 {
		return nil, fmt.Errorf("host Authservice client %q requires a resolved service port and selector", client.ClientID)
	}
	cfg := config.Get()
	host := hostcheck.FQDN(expose, cfg.Domain, cfg.AdminDomain)
	prefix := workloadPrefix(pkg, expose, client, host)
	route := routeName(pkg, expose, client, prefix, cfg.Domain)
	routePrefix := strings.TrimPrefix(route, "uds-")
	sidecar := pkg.Spec.GetServiceMeshMode() == api.Sidecar
	port := *expose.Port
	if sidecar && expose.TargetPort != nil {
		port = *expose.TargetPort
	}
	issuer := "https://sso." + cfg.Domain + "/realms/uds"
	in := filterInputs{
		Host: host, HostHTTPS: host + ":443", Issuer: issuer, ClientID: client.ClientID, RouteName: route,
		Cookie:        "__Host-" + client.ClientID + "-authservice-session-id-cookie",
		BrowserHeader: browserHeader, MachineHeader: machineHeader,
		ProbePrefix: "/.well-known/uds-host-auth/", RouteProbePrefix: "/.well-known/uds-host-route/",
		Port: int(port), Tests: nativeRules(client.Authservice.Host.ExcludedRoutes),
		ForwardToken: ptr.Deref(client.Authservice.Host.ForwardToken, false),
		MetadataKey:  "uds_native_" + host,
	}
	ingress, err := in.ingressFilter()
	if err != nil {
		return nil, err
	}
	hosts := []any{host, host + ":*"}
	browser := ingressPolicy(hosts, in.MetadataKey)
	in.MetadataKey = "uds_native_" + prefix
	in.PublishDecision = true
	code, err := in.render("workload")
	if err != nil {
		return nil, err
	}
	var offPath []any
	if !sidecar {
		offPath = offPathOperations(pkg, expose.Selector)
	}
	target := workloadTarget(sidecar, expose, client)
	// The Package may itself live in the tenant gateway namespace. Select
	// workload targets by the policy's role, independently of its owner.
	workload := func(spec object) object {
		maps.Copy(spec, target)
		return spec
	}
	resource := func(kind resourceType, namespace, name string, spec object) manifest {
		obj := &unstructured.Unstructured{Object: object{"spec": spec}}
		obj.SetGroupVersionKind(kind.gvr.GroupVersion().WithKind(kind.kind))
		obj.SetName(name)
		obj.SetNamespace(namespace)
		labels := utils.StandardLabels(pkg.Name, utils.PkgGeneration(pkg))
		labels["uds/for"] = "host-auth"
		obj.SetLabels(labels)
		if namespace == gatewayNamespace {
			obj.SetOwnerReferences([]metav1.OwnerReference{{APIVersion: "v1", Kind: "Namespace", Name: pkg.Namespace, UID: namespaceUID}})
		} else {
			obj.SetOwnerReferences(utils.GetOwnerRef(pkg))
		}
		return manifest{kind.gvr, obj}
	}
	channel := resource(extension, pkg.Namespace, prefix+"-channel", workload(object{
		"match": []any{object{"mode": "SERVER"}},
		"phase": "AUTHZ",
		"lua":   object{"inlineCode": code},
	}))
	channel.obj.SetAnnotations(map[string]string{"uds/protected-host": host})

	// Logging and classification precede enforcement. Install the route marker
	// last, after both the gateway and workload can enforce the new revision.
	return []manifest{
		resource(telemetry, pkg.Namespace, routePrefix+"-logging", workload(object{
			"accessLogging": []any{object{"providers": []any{object{"name": "uds-safe-request-logs"}}}},
		})),
		channel,
		resource(authorization, gatewayNamespace, routePrefix+"-browser", browser),
		resource(authorization, pkg.Namespace, prefix+"-workload", workload(object{
			"action": "DENY", "rules": workloadRules(hosts, in, offPath),
		})),
		resource(requestAuth, pkg.Namespace, prefix+"-workload", workload(object{
			"jwtRules": []any{object{
				"issuer": issuer, "jwksUri": issuer + "/protocol/openid-connect/certs",
				"audiences":            []any{client.ClientID},
				"fromHeaders":          []any{object{"name": browserHeader, "prefix": "Bearer "}},
				"forwardOriginalToken": in.ForwardToken,
			}},
		})),
		resource(envoyFilter, gatewayNamespace, routePrefix+"-forward", ingress),
	}, nil
}
