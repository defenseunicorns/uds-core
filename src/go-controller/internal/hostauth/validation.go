// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

// Package hostauth shares tenant host validation between admission and reconciliation.
package hostauth

import (
	"errors"
	"net/url"
	"path"
	"regexp"
	"strings"

	api "github.com/defenseunicorns/uds-core/src/go-controller/api/uds/v1alpha1"
)

func value[T any](p *T) T {
	if p != nil {
		return *p
	}
	var zero T
	return zero
}

func MatchesLabels(labels, selector map[string]string) bool {
	for k, want := range selector {
		if got, ok := labels[k]; !ok || got != want {
			return false
		}
	}
	return true
}

// SelectorsOverlap reports whether a single pod could satisfy both selectors.
func SelectorsOverlap(a, b map[string]string) bool {
	for k, left := range a {
		if right, ok := b[k]; ok && left != right {
			return false
		}
	}
	return true
}

func WaypointName(clientID string) string {
	if strings.HasSuffix(clientID, "-waypoint") {
		return clientID
	}
	return clientID + "-waypoint"
}

func IsHostProbePath(p string) bool {
	return strings.HasPrefix(p, "/.well-known/uds-host-auth/") || strings.HasPrefix(p, "/.well-known/uds-host-route/")
}

func GetHostExposure(pkg *api.UDSPackage, client *api.Sso) *api.Expose {
	if client.Authservice == nil || pkg.Spec == nil || pkg.Spec.Network == nil {
		return nil
	}
	for i := range pkg.Spec.Network.Expose {
		expose := &pkg.Spec.Network.Expose[i]
		if expose.Host != nil && *expose.Host == client.Authservice.Host.ExposeHost {
			return expose
		}
	}
	return nil
}

func FQDN(expose *api.Expose, domain, adminDomain string) string {
	if custom := value(expose.Domain); custom != "" {
		domain = custom
	} else if strings.Contains(value(expose.Gateway), "admin") {
		domain = adminDomain
	}
	if value(expose.Host) == "." {
		return domain
	}
	return value(expose.Host) + "." + domain
}

// Only an omitted redirect list opts into the generated host callback.
func EffectiveRedirectURIs(pkg *api.UDSPackage, client *api.Sso, domain string) []string {
	if client.RedirectUris != nil || client.Authservice == nil {
		return client.RedirectUris
	}
	expose := GetHostExposure(pkg, client)
	if expose == nil {
		return nil
	}
	return []string{"https://" + FQDN(expose, domain, "") + "/authservice/callback"}
}

func ambient(pkg *api.UDSPackage) bool {
	return pkg.Spec == nil || pkg.Spec.Network == nil || pkg.Spec.Network.ServiceMesh == nil ||
		value(pkg.Spec.Network.ServiceMesh.Mode) != api.Sidecar
}

var browserID = regexp.MustCompile("^[a-z0-9]([-a-z0-9]*[a-z0-9])?$")

func ValidatePackage(pkg *api.UDSPackage, domain, adminDomain string) error {
	if pkg.Spec == nil {
		return nil
	}
	protected := map[string]bool{}
	for i := range pkg.Spec.Sso {
		client := &pkg.Spec.Sso[i]
		if client.Authservice == nil {
			continue
		}
		if client.EnableAuthserviceSelector != nil {
			return errors.New("enableAuthserviceSelector cannot be combined with authservice.host.exposeHost")
		}
		host := client.Authservice.Host.ExposeHost
		expose := GetHostExposure(pkg, client)
		if host == "" || expose == nil || protected[host] {
			return errors.New("Each authservice.host.exposeHost must identify exactly one exposure and one protecting client in this Package")
		}
		protected[host] = true
		if err := validateExposure(pkg, expose, domain, adminDomain); err != nil {
			return err
		}
		if err := validateBrowser(pkg, client, FQDN(expose, domain, adminDomain), domain); err != nil {
			return err
		}
	}
	return nil
}

func validateExposure(pkg *api.UDSPackage, expose *api.Expose, domain, adminDomain string) error {
	gateway, protocol := value(expose.Gateway), value(expose.Protocol)
	if value(expose.Service) == "" || value(expose.Port) == 0 || len(expose.Selector) == 0 ||
		(gateway != "" && gateway != "tenant") || value(expose.Domain) != "" || strings.Contains(value(expose.Host), "*") ||
		(protocol != "" && protocol != api.ExposeHTTP) || expose.AdvancedHTTP != nil || expose.Match != nil || expose.Uptime != nil {
		return errors.New("Host authentication requires a tenant HTTP Service exposure without advanced routing or uptime checks")
	}
	if pkg.Namespace == "istio-system" && value(expose.Service) == "istiod" {
		return errors.New("Host authentication cannot protect the Istio control-plane Service istio-system/istiod")
	}
	for _, monitor := range pkg.Spec.Monitor {
		selector := monitor.PodSelector
		if selector == nil {
			selector = monitor.Selector
		}
		p := value(monitor.Path)
		if (strings.HasPrefix(p, "*") || strings.HasSuffix(p, "*") || strings.Contains(p, "{*}") || strings.Contains(p, "{**}")) && SelectorsOverlap(expose.Selector, selector) {
			return errors.New("Host authentication requires literal monitoring paths")
		}
	}
	for _, sso := range pkg.Spec.Sso {
		if sso.EnableAuthserviceSelector != nil && SelectorsOverlap(sso.EnableAuthserviceSelector, expose.Selector) {
			return errors.New("Host authentication conflicts with another exposure or Authservice selector")
		}
	}
	for i := range pkg.Spec.Network.Expose {
		other := &pkg.Spec.Network.Expose[i]
		if other == expose {
			continue
		}
		if value(other.Host) == value(expose.Host) {
			return errors.New("Each authservice.host.exposeHost must identify exactly one exposure and one protecting client in this Package")
		}
		if value(other.Service) == value(expose.Service) || (other.Selector != nil && SelectorsOverlap(other.Selector, expose.Selector)) ||
			FQDN(other, domain, adminDomain) == FQDN(expose, domain, adminDomain) {
			return errors.New("Host authentication conflicts with another exposure or Authservice selector")
		}
	}
	return nil
}

func validateBrowser(pkg *api.UDSPackage, browser *api.Sso, fqdn, domain string) error {
	if value(browser.PublicClient) || value(browser.Protocol) == api.Saml ||
		(browser.StandardFlowEnabled != nil && !*browser.StandardFlowEnabled) || value(browser.ServiceAccountsEnabled) ||
		(browser.Enabled != nil && !*browser.Enabled) || value(browser.ClientAuthenticatorType) == api.ClientJwt || !browserID.MatchString(browser.ClientID) {
		return errors.New("Host authentication requires a confidential browser client with the standard flow enabled")
	}
	waypoint := WaypointName(browser.ClientID)
	if ambient(pkg) && len(waypoint) > 63 {
		return errors.New("The Authservice waypoint name must fit in a 63-character Kubernetes label")
	}
	uris := EffectiveRedirectURIs(pkg, browser, domain)
	if len(uris) == 0 || !validCallback(uris[0], fqdn) {
		return errors.New("First browser redirect URI must be an exact HTTPS callback on the exposed host, distinct from /, /logout, and Core probe paths")
	}
	callback := strings.TrimPrefix(uris[0], "https://"+fqdn)
	if err := validateExclusions(browser.Authservice.Host.ExcludedRoutes, callback); err != nil {
		return err
	}
	for i := range pkg.Spec.Sso {
		other := &pkg.Spec.Sso[i]
		if other == browser {
			continue
		}
		if ambient(pkg) && (other.Authservice != nil || other.EnableAuthserviceSelector != nil) && WaypointName(other.ClientID) == waypoint {
			return errors.New("Each Ambient Authservice client must have a distinct waypoint name")
		}
		if callbackConflict(other, fqdn, callback) {
			return errors.New("Authservice callback or /logout overlaps another SSO client's application route")
		}
	}
	return nil
}

func validCallback(raw, fqdn string) bool {
	uri, err := url.Parse(raw)
	if err != nil || uri.Host == "" || uri.Host != strings.ToLower(fqdn) || uri.Scheme != "https" ||
		raw != "https://"+fqdn+uri.EscapedPath() || uri.Path == "" || uri.Path == "/" || uri.Path == "/logout" ||
		IsHostProbePath(uri.Path) || strings.ContainsAny(uri.Path, "%*;\\") || strings.Contains(raw, "%") || strings.Contains(uri.Path, "//") {
		return false
	}
	return path.Clean(uri.Path) == strings.TrimSuffix(uri.Path, "/")
}

func callbackConflict(client *api.Sso, fqdn, callback string) bool {
	routes := client.RedirectUris
	if value(client.Protocol) == api.Saml {
		routes = append([]string{value(client.AdminURL)}, routes...)
		for _, key := range []string{"saml_assertion_consumer_url_post", "saml_assertion_consumer_url_redirect", "saml_single_logout_service_url_post", "saml_single_logout_service_url_redirect"} {
			routes = append(routes, client.Attributes[key])
		}
	}
	root, _ := url.Parse(value(client.RootURL))
	for _, route := range routes {
		if route == "" {
			continue
		}
		uri, err := url.Parse(route)
		if err != nil {
			continue
		}
		if root != nil {
			uri = root.ResolveReference(uri)
		}
		if uri.Scheme != "https" || !strings.EqualFold(strings.TrimSuffix(uri.Host, ":443"), fqdn) {
			continue
		}
		p := path.Clean(uri.EscapedPath())
		if strings.HasSuffix(uri.Path, "/") && p != "/" {
			p += "/"
		}
		if p == callback || p == "/logout" || IsHostProbePath(p) {
			return true
		}
	}
	return false
}

var (
	unsafeName = regexp.MustCompile(`[\x00-\x1f\x7f-\x9f]`)
	unsafePath = regexp.MustCompile(`[^\x21-\x7e]|[%*?\\#;]|//|(^|/)\.{1,2}(/|$)`)
	httpMethod = regexp.MustCompile("^[!#$%&'*+.^_`|~0-9A-Za-z-]+$")
)

func validateExclusions(rules []api.ExcludedRoutes, callback string) error {
	names := map[string]bool{}
	for _, rule := range rules {
		if rule.Name == "" || names[rule.Name] || unsafeName.MatchString(rule.Name) {
			return errors.New("excludedRoutes require unique, nonempty names without control characters")
		}
		names[rule.Name] = true
		methods := map[string]bool{}
		for _, method := range rule.Methods {
			if methods[method] || !httpMethod.MatchString(method) {
				return errors.New("excludedRoutes require explicit, unique HTTP methods")
			}
			methods[method] = true
		}
		if len(methods) == 0 {
			return errors.New("excludedRoutes require explicit, unique HTTP methods")
		}
		if err := validatePath(rule.Path, callback); err != nil {
			return err
		}
	}
	return nil
}

func validatePath(p api.Path, callback string) error {
	count := 0
	for _, pattern := range []*string{p.Exact, p.Prefix, p.Suffix, p.Contains} {
		if pattern != nil {
			count++
		}
	}
	if count != 1 {
		return errors.New("excludedRoutes.path requires exactly one of exact, prefix, suffix, or contains")
	}
	var pattern string
	var matches func(string, string) bool
	switch {
	case p.Exact != nil:
		pattern, matches = *p.Exact, func(a, b string) bool { return a == b }
	case p.Prefix != nil:
		pattern, matches = *p.Prefix, strings.HasPrefix
	case p.Suffix != nil:
		pattern, matches = *p.Suffix, strings.HasSuffix
	case p.Contains != nil:
		pattern, matches = *p.Contains, strings.Contains
	}
	if unsafePath.MatchString(pattern) || (p.Contains == nil && !strings.HasPrefix(pattern, "/")) ||
		((p.Prefix != nil || p.Contains != nil) && !strings.HasSuffix(pattern, "/")) {
		return errors.New("excludedRoutes require literal paths without encodings, wildcards, ambiguous segments, or query parameters; exact/prefix/suffix paths must be absolute, and prefix/contains paths must end with /")
	}
	if matches(callback, pattern) || matches("/logout", pattern) {
		return errors.New("excludedRoutes must not cover the Authservice callback or /logout")
	}
	return nil
}
