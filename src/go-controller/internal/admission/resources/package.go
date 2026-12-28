// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package resources

import (
	"bytes"
	"encoding/json"
	"fmt"
	"reflect"
	"strings"

	api "github.com/defenseunicorns/uds-core/src/go-controller/api/uds/v1alpha1"
	"github.com/defenseunicorns/uds-core/src/go-controller/internal/hostauth"
	"github.com/defenseunicorns/uds-core/src/go-controller/internal/utils"
)

type Config struct {
	Domain, AdminDomain string
	AllowPublicClients  bool
	CheckHostServices   func(*api.UDSPackage) error
}

func samePackageSpec(pkg, old Object) bool {
	if old == nil {
		return false
	}
	if bytes.Equal(pkg["spec"], old["spec"]) {
		return true
	}
	var currentSpec, oldSpec any
	return json.Unmarshal(pkg["spec"], &currentSpec) == nil && json.Unmarshal(old["spec"], &oldSpec) == nil && reflect.DeepEqual(currentSpec, oldSpec)
}

// ValidatePackage uses a synchronized Package snapshot for uniqueness checks.
// Only changed host-protected specs also require a live Service lookup.
func ValidatePackage(pkg, old Object, existing []Object, config Config) string {
	unchanged := samePackageSpec(pkg, old)
	if pkg.Object("metadata").Truthy("deletionTimestamp") && !unchanged {
		return "Package spec cannot change during deletion."
	}
	metadata, spec := pkg.Object("metadata"), pkg.Object("spec")
	namespace := defaultString(metadata.String("namespace"), "_unknown_")
	name := defaultString(metadata.String("name"), "_unknown_")
	for _, invalid := range []string{"kube-system", "kube-public", "_unknown_", "pepr-system"} {
		if namespace == invalid {
			return "invalid namespace"
		}
	}
	if !metadata.Truthy("deletionTimestamp") {
		for _, old := range existing {
			oldMeta := old.Object("metadata")
			if oldMeta.String("namespace") == namespace && oldMeta.String("name") != name {
				return fmt.Sprintf("A package with the name %q already exists in the namespace %q. Only one package can exist in a namespace.", oldMeta.String("name"), namespace)
			}
		}
	}
	network := spec.Object("network")
	mode := defaultString(network.Object("serviceMesh").String("mode"), "ambient")
	if !unchanged {
		if message := validateHostSpec(namespace, pkg["spec"], spec.List("sso"), config); message != "" {
			return message
		}
	}
	if message := validateExpose(name, namespace, metadata.Truthy("deletionTimestamp"), network.List("expose"), existing, config); message != "" {
		return message
	}
	if message := validateAllow(name, mode, network.List("allow")); message != "" {
		return message
	}
	if message := validateSSO(namespace, spec, existing, config.AllowPublicClients, metadata.Truthy("deletionTimestamp")); message != "" {
		return message
	}
	return validateMonitors(name, spec.List("monitor"))
}

func validateHostSpec(namespace string, raw json.RawMessage, clients []Object, config Config) string {
	protected := false
	for _, client := range clients {
		if !client.Truthy("authservice") {
			continue
		}
		protected = true
		// The CRD deliberately preserves unknown rule and path fields. Reject
		// them here before decoding into the generated, closed Go types.
		for _, rule := range client.Object("authservice").Object("host").List("excludedRoutes") {
			for key := range rule {
				if key != "name" && key != "methods" && key != "path" {
					return "excludedRoutes only support name, methods, and path; header conditions are not authentication"
				}
			}
			for key := range rule.Object("path") {
				if key != "exact" && key != "prefix" && key != "suffix" && key != "contains" {
					return "excludedRoutes.path requires exactly one of exact, prefix, suffix, or contains"
				}
			}
		}
	}
	if !protected {
		return ""
	}
	pkg := &api.UDSPackage{}
	pkg.Namespace = namespace
	if err := json.Unmarshal(raw, &pkg.Spec); err != nil {
		return fmt.Sprintf("Invalid host authentication spec: %v", err)
	}
	if err := hostauth.ValidatePackage(pkg, config.Domain, config.AdminDomain); err != nil {
		return err.Error()
	}
	if config.CheckHostServices == nil {
		return "Service validation is unavailable for host authentication"
	}
	if err := config.CheckHostServices(pkg); err != nil {
		return err.Error()
	}
	return ""
}

func fqdn(expose Object, config Config) string {
	gateway := defaultString(expose.String("gateway"), "tenant")
	domain := config.Domain
	if expose.Truthy("domain") {
		domain = expose.String("domain")
	} else if gateway == "admin" || strings.Contains(gateway, "admin") {
		domain = config.AdminDomain
	}
	if expose.String("host") == "." {
		return domain
	}
	return expose.Value("host") + "." + domain
}

func exposureKey(expose Object, config Config) string {
	return strings.ToLower(defaultString(expose.String("gateway"), "tenant") + ":" + fqdn(expose, config))
}

func advancedHTTP(expose Object) Object {
	advanced := expose.Object("advancedHTTP")
	if expose.Truthy("match") {
		if advanced == nil {
			advanced = Object{}
		}
		advanced["match"] = expose["match"]
	}
	return advanced
}

func effectiveMatch(expose Object) bool {
	matches := advancedHTTP(expose).List("match")
	if len(matches) == 0 {
		return false
	}
	for _, match := range matches {
		effective := len(match.Object("uri")) > 0 || len(match.Object("method")) > 0
		for _, raw := range match.Object("queryParams") {
			value, _ := Decode(raw)
			effective = effective || len(value) > 0
		}
		if !effective {
			return false
		}
	}
	return true
}

func virtualServiceName(pkgName string, expose Object) string {
	var matchNames []string
	for _, match := range advancedHTTP(expose).List("match") {
		matchNames = append(matchNames, match.String("name"))
	}
	host := expose.Value("host")
	if host == "." {
		host = "root-domain"
	}
	suffix := defaultString(expose.String("description"), host+"-"+expose.Value("port")+"-"+expose.Value("service")+"-"+strings.Join(matchNames, "-"))
	return utils.SanitizeResourceName(pkgName + "-" + defaultString(expose.String("gateway"), "tenant") + "-" + suffix)
}

func validateMonitors(pkgName string, monitors []Object) string {
	names := map[string]bool{}
	for _, monitor := range monitors {
		kind := "ServiceMonitor"
		if monitor.String("kind") == "PodMonitor" {
			kind = "PodMonitor"
		}
		suffix := defaultString(monitor.String("description"), strings.Join(values(monitor["selector"]), ",")+"-"+monitor.String("portName"))
		name := utils.SanitizeResourceName(pkgName + "-" + suffix)
		if names[kind+"/"+name] {
			return fmt.Sprintf("The combination of characteristics of this monitor entry would create a duplicate %s. Verify you do not have duplicate values, or add a unique \"description\" field for this monitor. The duplicate rule would be named %q.", kind, name)
		}
		names[kind+"/"+name] = true
	}
	return ""
}
