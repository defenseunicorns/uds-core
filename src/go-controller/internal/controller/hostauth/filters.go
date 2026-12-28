// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

package hostauth

import (
	_ "embed"
	"fmt"
	"strconv"
	"strings"
	"text/template"

	api "github.com/defenseunicorns/uds-core/src/go-controller/api/uds/v1alpha1"
)

const (
	browserHeader = "x-uds-authservice-token"
	machineHeader = "x-uds-machine-token"
	luaType       = "type.googleapis.com/envoy.extensions.filters.http.lua.v3.Lua"
)

//go:embed filters.lua.tmpl
var luaSource string

var filters = template.Must(template.New("filters").Funcs(template.FuncMap{"quote": strconv.Quote}).Parse(luaSource))

// Exclusion names can contain Unicode. Lua 5.1 accepts literal UTF-8 but
// does not understand Go's Unicode escape sequences.
func quoteRuleName(name string) string {
	var out strings.Builder
	out.WriteByte('"')
	for i := range len(name) {
		b := name[i]
		switch {
		case b == '"' || b == '\\':
			out.WriteByte('\\')
			out.WriteByte(b)
		case b < 32 || b == 127:
			fmt.Fprintf(&out, "\\%03d", b)
		default:
			out.WriteByte(b)
		}
	}
	out.WriteByte('"')
	return out.String()
}

type filterInputs struct {
	Host, HostHTTPS, Issuer, ClientID, RouteName string
	Cookie, BrowserHeader, MachineHeader         string
	ProbePrefix, RouteProbePrefix                string
	Port                                         int
	Tests, MetadataKey                           string
	ForwardToken, PublishDecision                bool
}

// Both the original and decoded request path must match the same literal rule.
// A contains condition must use Lua's plain search, never pattern matching.
func pathPredicate(path api.Path, value string) string {
	switch {
	case path.Exact != nil:
		return fmt.Sprintf("%s == %q", value, *path.Exact)
	case path.Prefix != nil:
		return fmt.Sprintf("%s:sub(1, %d) == %q", value, len(*path.Prefix), *path.Prefix)
	case path.Suffix != nil:
		return fmt.Sprintf("%s:sub(-%d) == %q", value, len(*path.Suffix), *path.Suffix)
	case path.Contains != nil:
		return fmt.Sprintf("%s:find(%q, 1, true) ~= nil", value, *path.Contains)
	default:
		return "false"
	}
}

func nativeRules(rules []api.ExcludedRoutes) string {
	var tests []string
	for _, rule := range rules {
		var methods []string
		for _, method := range rule.Methods {
			methods = append(methods, "method == "+strconv.Quote(method))
		}
		if len(methods) == 0 {
			continue
		}
		tests = append(tests, fmt.Sprintf(
			`  if channel ~= "native" and (%s) and (%s) and (%s) then channel = "native"; rule = %s end`,
			strings.Join(methods, " or "), pathPredicate(rule.Path, "path"), pathPredicate(rule.Path, "decoded"), quoteRuleName(rule.Name)))
	}
	return strings.Join(tests, "\n")
}

func (in filterInputs) render(name string) (string, error) {
	var out strings.Builder
	if err := filters.ExecuteTemplate(&out, name, in); err != nil {
		return "", fmt.Errorf("render %s host authentication filter: %w", name, err)
	}
	return out.String(), nil
}

func gatewayPatch(name, after string, config object) object {
	filter := object{"name": "envoy.filters.network.http_connection_manager"}
	operation := "INSERT_FIRST"
	if after != "" {
		operation = "INSERT_AFTER"
		filter["subFilter"] = object{"name": after}
	}
	return object{
		"applyTo": "HTTP_FILTER",
		"match": object{
			"context":  "GATEWAY",
			"listener": object{"filterChain": object{"filter": filter}},
		},
		"patch": object{
			"operation": operation,
			"value":     object{"name": name, "typed_config": config},
		},
	}
}

func (in filterInputs) ingressFilter() (object, error) {
	ingress, err := in.render("ingress")
	if err != nil {
		return nil, err
	}
	proof, err := in.render("proof")
	if err != nil {
		return nil, err
	}
	// Validate the token from Authservice after ext_authz. Native requests may
	// omit it; the subsequent proof filter requires verified browser claims.
	jwtName := "uds.host-jwt." + in.RouteName
	jwt := object{
		"@type": "type.googleapis.com/envoy.extensions.filters.http.jwt_authn.v3.JwtAuthentication",
		"providers": object{"browser": object{
			"issuer":              in.Issuer,
			"audiences":           []any{in.ClientID},
			"require_expiration":  true,
			"clock_skew_seconds":  int64(0),
			"from_headers":        []any{object{"name": browserHeader, "value_prefix": "Bearer "}},
			"forward":             true,
			"payload_in_metadata": in.RouteName,
			"remote_jwks": object{
				"http_uri": object{
					"uri":     "http://keycloak-http.keycloak.svc.cluster.local:8080/realms/uds/protocol/openid-connect/certs",
					"cluster": "outbound|8080||keycloak-http.keycloak.svc.cluster.local",
					"timeout": "5s",
				},
				"cache_duration": "300s",
			},
		}},
		"rules": []any{object{
			"match": object{
				"prefix":  "/",
				"headers": []any{object{"name": ":authority", "string_match": object{"exact": in.Host}}},
			},
			"requires": object{"requires_any": object{
				"requirements": []any{object{"provider_name": "browser"}, object{"allow_missing": object{}}},
			}},
		}},
	}
	return object{
		"workloadSelector": object{"labels": object{"app": "tenant-ingressgateway"}},
		"configPatches": []any{
			gatewayPatch(jwtName, "envoy.filters.http.ext_authz", jwt),
			gatewayPatch("uds.host-jwt-proof."+in.RouteName, jwtName, object{"@type": luaType, "inlineCode": proof}),
			gatewayPatch("uds.native-auth."+in.RouteName, "", object{"@type": luaType, "inlineCode": ingress}),
		},
	}, nil
}
