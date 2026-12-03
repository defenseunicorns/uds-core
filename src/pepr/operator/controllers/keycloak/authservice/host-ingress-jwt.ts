/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { IstioEnvoyFilter } from "../../../crd";
import { ApplyTo, Context, Operation } from "../../../crd/generated/istio/envoyfilter-v1alpha3";
import { stripHostSessionCookie } from "./host-session-cookie";
import { browserHeader } from "./host-authentication-policies";

/** Validate Authservice's output, not the untrusted headers that arrive before ext_authz. */
export function ingressJwtPatches(
  host: string,
  routeName: string,
  issuer: string,
  clientId: string,
) {
  const name = `uds.host-jwt.${routeName}`;
  const after = (filter: string) => ({
    context: Context.Gateway,
    listener: {
      filterChain: {
        filter: {
          name: "envoy.filters.network.http_connection_manager",
          subFilter: { name: filter },
        },
      },
    },
  });
  return [
    {
      applyTo: ApplyTo.HTTPFilter,
      match: after("envoy.filters.http.ext_authz"),
      patch: {
        operation: Operation.InsertAfter,
        value: {
          name,
          typed_config: {
            "@type":
              "type.googleapis.com/envoy.extensions.filters.http.jwt_authn.v3.JwtAuthentication",
            providers: {
              browser: {
                issuer,
                audiences: [clientId],
                require_expiration: true,
                clock_skew_seconds: 0,
                from_headers: [{ name: browserHeader, value_prefix: "Bearer " }],
                forward: true,
                payload_in_metadata: routeName,
                // Use Istio's existing mesh cluster so Keycloak key rotation does not require reconciliation.
                remote_jwks: {
                  http_uri: {
                    uri: "http://keycloak-http.keycloak.svc.cluster.local:8080/realms/uds/protocol/openid-connect/certs",
                    cluster: "outbound|8080||keycloak-http.keycloak.svc.cluster.local",
                    timeout: "5s",
                  },
                  cache_duration: "300s",
                },
              },
            },
            rules: [
              {
                match: {
                  prefix: "/",
                  headers: [{ name: ":authority", string_match: { exact: host } }],
                },
                // Native requests have no platform token. The following guard requires
                // verified claims on the browser channel, including an authorized-party check.
                requires: {
                  requires_any: {
                    requirements: [{ provider_name: "browser" }, { allow_missing: {} }],
                  },
                },
              },
            ],
          },
        },
      },
    },
    {
      applyTo: ApplyTo.HTTPFilter,
      match: after(name),
      patch: {
        operation: Operation.InsertAfter,
        value: {
          name: `uds.host-jwt-proof.${routeName}`,
          typed_config: {
            "@type": "type.googleapis.com/envoy.extensions.filters.http.lua.v3.Lua",
            inlineCode: `function envoy_on_request(handle)
  local route = handle:streamInfo():routeName() or ""
  if route ~= ${JSON.stringify(routeName)} and route ~= ${JSON.stringify(routeName + "-blocked")} then return end
  local info = handle:streamInfo()
  local marks = info:dynamicMetadata():get("uds.host_auth") or {}
  if marks[route] == "browser" then
    local claims = (info:dynamicMetadata():get("envoy.filters.http.jwt_authn") or {})[${JSON.stringify(routeName)}]
    if not claims or claims.azp ~= ${JSON.stringify(clientId)} then
      handle:respond({[":status"] = "403"}, "Missing verified ingress identity")
      return
    end
  end
  local headers = handle:headers()
  -- Authservice has finished reading its cookie. Never forward it to the app.
${stripHostSessionCookie(clientId)}  info:dynamicMetadata():set("uds.host_auth", route .. "-jwt", true)
end`,
          },
        },
      },
    },
  ] satisfies NonNullable<IstioEnvoyFilter["spec"]>["configPatches"];
}
