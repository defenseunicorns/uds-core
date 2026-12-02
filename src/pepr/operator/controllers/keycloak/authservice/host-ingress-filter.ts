/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { IstioEnvoyFilter } from "../../../crd";
import { browserHeader, machineHeader } from "./host-authentication-policies";
import { ApplyTo, Context, Operation } from "../../../crd/generated/istio/envoyfilter-v1alpha3";
import { probePath, probePrefix, routeProbePrefix } from "./host-probe-paths";
import { NativeAuthException, nativeClassifier } from "./native-auth";
import { ingressJwtPatches } from "./host-ingress-jwt";

export function buildIngressFilter(
  host: string,
  routeName: string,
  rules: NativeAuthException[],
  metadataKey: string,
  receipt: string,
  issuer: string,
  clientId: string,
): NonNullable<IstioEnvoyFilter["spec"]> {
  return {
    workloadSelector: { labels: { app: "tenant-ingressgateway" } },
    configPatches: [
      ...ingressJwtPatches(host, routeName, issuer, clientId),
      {
        applyTo: ApplyTo.HTTPFilter,
        match: {
          context: Context.Gateway,
          listener: {
            filterChain: { filter: { name: "envoy.filters.network.http_connection_manager" } },
          },
        },
        // CUSTOM precedes AUTHN TrafficExtensions. INSERT_FIRST also avoids depending
        // on the number of RBAC filters present on a shared gateway.
        patch: {
          operation: Operation.InsertFirst,
          value: {
            name: `uds.native-auth.${routeName}`,
            typed_config: {
              "@type": "type.googleapis.com/envoy.extensions.filters.http.lua.v3.Lua",
              inlineCode: `function envoy_on_request(handle)
  local authority = handle:headers():get(":authority")
  if authority and authority:lower():match("^([^:]+)") == ${JSON.stringify(host)} then
    local headers = handle:headers()
    if authority:lower() ~= ${JSON.stringify(host)} and authority:lower() ~= ${JSON.stringify(`${host}:443`)} then
      handle:respond({[":status"] = "403"}, "Unsupported protected host port")
      return
    end
    if authority ~= ${JSON.stringify(host)} then
      headers:replace(":authority", ${JSON.stringify(host)})
      handle:clearRouteCache()
    end
    handle:streamInfo():dynamicMetadata():set("uds.host_auth", "host", ${JSON.stringify(host)})
${nativeClassifier(rules, metadataKey, false)}
    local activeRoute = handle:streamInfo():routeName() or ""
    local currentRoute = activeRoute == ${JSON.stringify(routeName)} or activeRoute == ${JSON.stringify(routeName + "-blocked")}
    local activeProtectedRoute = activeRoute:sub(1, 14) == "uds-host-auth-"
    if path:sub(1, ${routeProbePrefix.length}) == ${JSON.stringify(routeProbePrefix)} or decoded:sub(1, ${routeProbePrefix.length}) == ${JSON.stringify(routeProbePrefix)} then
      local statusNonce = path:match("^/%.well%-known/uds%-host%-route/([a-f0-9]+)$")
      if method ~= "GET" or not statusNonce or #statusNonce ~= 32 then
        handle:respond({[":status"] = "403"}, "Private route probe")
      elseif headers:get("x-uds-probe-key") == ${JSON.stringify(receipt)} then
        handle:respond({[":status"] = "204", ["x-uds-route-probe"] = statusNonce, ["x-uds-active-route"] = handle:streamInfo():routeName() or ""}, "")
      elseif currentRoute or not activeProtectedRoute then
        handle:respond({[":status"] = "403"}, "Private route probe")
      end
      return
    end
    if path:sub(1, ${probePrefix.length}) == ${JSON.stringify(probePrefix)} or decoded:sub(1, ${probePrefix.length}) == ${JSON.stringify(probePrefix)} then
      -- Older generations let the current guard answer a private rollout probe.
      handle:streamInfo():dynamicMetadata():set("envoy.filters.http.lua", ${JSON.stringify(metadataKey)}, "native")
      if not currentRoute then
        if not activeProtectedRoute then handle:respond({[":status"] = "403"}, "Private enforcement probe") end
        return
      end
      if path ~= ${JSON.stringify(probePath(routeName))} or method ~= "GET" or headers:get("x-uds-probe-key") ~= ${JSON.stringify(receipt)} then
        handle:respond({[":status"] = "403"}, "Private enforcement probe")
        return
      end
      headers:remove("x-uds-probe-key")
      channel = "native"
    end
    if not currentRoute then
      -- Another retained generation may own this route. Its guard must make the decision.
      if not activeProtectedRoute then handle:respond({[":status"] = "403"}, "Unexpected protected host route") end
      return
    end
    if currentRoute then
      handle:streamInfo():dynamicMetadata():set("envoy.filters.http.lua", ${JSON.stringify(metadataKey)}, channel)
      headers:remove("${browserHeader}")
      headers:remove("${machineHeader}")
      headers:remove("x-uds-machine-presenter")
      handle:streamInfo():dynamicMetadata():set("uds.host_auth", activeRoute, channel)
      handle:streamInfo():dynamicMetadata():set("uds.host_auth", "rule", rule)
      handle:streamInfo():dynamicMetadata():set("uds.host_auth", "channel", channel)
    end
  end
end`,
            },
          },
        },
      },
    ],
  };
}
