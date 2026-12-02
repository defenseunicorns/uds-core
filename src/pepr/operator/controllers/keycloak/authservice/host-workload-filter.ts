/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import {
  TrafficExtension,
  Mode,
  Phase,
} from "../../../crd/generated/istio/trafficextension-v1alpha1";
import { browserHeader, machineHeader } from "./host-authentication-policies";
import { NativeAuthException, nativeClassifier } from "./native-auth";
import { probePath, probePrefix, routeProbePrefix } from "./host-probe-paths";
export { probePath, probePrefix } from "./host-probe-paths";

export function buildWorkloadFilter(
  port: number,
  rules: NativeAuthException[],
  metadataKey: string,
  host: string,
  issuer: string,
  clientId: string,
  routeName: string,
  receipt: string,
  forwardToken = false,
): NonNullable<TrafficExtension["spec"]> {
  return {
    // Apply optional-token checks and stripping on every HTTP port of the protected workload.
    match: [{ mode: Mode.Server }],
    // One filter owns classification, provenance, browser proof checking, and stripping.
    // AUTHZ follows JWT validation and precedes Istio RBAC in both mesh modes.
    phase: Phase.Authz,
    lua: {
      inlineCode: `function envoy_on_request(handle)
  local headers = handle:headers()
  headers:remove("${machineHeader}")
  headers:remove("x-uds-probe-key")
  -- Authservice v1.1.11 uses this exact cookie name when no Domain attribute is configured.
  -- Read every Cookie field before mutating the header map. Keep app pairs and field order.
  local cookies = {}
  local changed = false
  for index = 0, headers:getNumValues("cookie") - 1 do
    local field = headers:getAtIndex("cookie", index)
    local kept = {}
    local removed = false
    for pair in field:gmatch("[^;]+") do
      if pair:match("^%s*([^=;%s]+)%s*=") == ${JSON.stringify(`__Host-${clientId}-authservice-session-id-cookie`)} then
        removed = true
      else
        table.insert(kept, pair)
      end
    end
    changed = changed or removed
    if not removed then table.insert(cookies, field)
    elseif #kept > 0 then table.insert(cookies, table.concat(kept, ";")) end
  end
  if changed then
    headers:remove("cookie")
    if #cookies > 0 then headers:add("cookie", table.concat(cookies, "; ")) end
  end
  local metadata = handle:streamInfo():dynamicMetadata()
  metadata:set("uds.host_auth", "host", ${JSON.stringify(host)})
  local info = handle:streamInfo()
  local principal = info:filterState():get("io.istio.peer_principal")
  if not principal then
    local tls = info:downstreamSslConnection()
    if tls then principal = tls:uriSanPeerCertificate()[1] end
  end
  local gatewayPeer = principal == "spiffe://cluster.local/ns/istio-tenant-gateway/sa/tenant-ingressgateway"
  local ingressPeer = principal and principal:match("^spiffe://cluster%.local/ns/istio%-.+%-gateway/sa/.+%-ingressgateway$") ~= nil
  local claims = (info:dynamicMetadata():get("envoy.filters.http.jwt_authn") or {})["payload"]
  local audience = false
  if claims then
    if type(claims.aud) == "table" then
      for _, value in pairs(claims.aud) do if value == ${JSON.stringify(clientId)} then audience = true end end
    else audience = claims.aud == ${JSON.stringify(clientId)} end
  end
  local validToken = claims and type(claims.exp) == "number" and claims.exp > os.time() and claims.iss == ${JSON.stringify(issuer)} and claims.azp == ${JSON.stringify(clientId)} and audience
  -- JWT validation precedes this filter. Reject unrecognized header formats too.
  if (claims or headers:get("${browserHeader}")) and not validToken then
    handle:respond({[":status"] = "403"}, "Invalid platform identity")
    return
  end
  if not ingressPeer then
    if ${forwardToken ? "false" : "true"} or not validToken then headers:remove("${browserHeader}") end
    local path = (headers:get(":path") or "/"):match("^[^?]*")
    local decoded = path:gsub("%%(%x%x)", function(hex) return string.char(tonumber(hex, 16)) end)
    if path:sub(1, ${probePrefix.length}) == ${JSON.stringify(probePrefix)} or decoded:sub(1, ${probePrefix.length}) == ${JSON.stringify(probePrefix)} or path:sub(1, ${routeProbePrefix.length}) == ${JSON.stringify(routeProbePrefix)} or decoded:sub(1, ${routeProbePrefix.length}) == ${JSON.stringify(routeProbePrefix)} then
      handle:respond({[":status"] = "403"}, "Private enforcement probe")
      return
    end
    local method = headers:get(":method")
    local safeMethod = "OTHER"
    for _, known in ipairs({"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT", "TRACE"}) do
      if method == known then safeMethod = known end
    end
    metadata:set("uds.host_auth", "method", safeMethod)
    metadata:set("uds.host_auth", "channel", "internal")
    metadata:set("uds.host_auth", "rule", "internal")
    -- Existing network controls decide access. Internal calls do not need a public exception.
    return
  end
${nativeClassifier(rules, metadataKey)}
  if ${forwardToken ? "false" : "true"} or channel ~= "browser" then headers:remove("${browserHeader}") end
  metadata:set("uds.host_auth", "channel", channel)
  metadata:set("uds.host_auth", "rule", rule)
  local destinationPort = info:downstreamLocalAddress():match(":(%d+)$")
  local authority = (headers:get(":authority") or ""):lower():match("^([^:]+)")
  local approvedGateway = gatewayPeer and authority == ${JSON.stringify(host)} and destinationPort == "${port}"
  if path:sub(1, ${probePrefix.length}) == ${JSON.stringify(probePrefix)} or decoded:sub(1, ${probePrefix.length}) == ${JSON.stringify(probePrefix)} or path:sub(1, ${routeProbePrefix.length}) == ${JSON.stringify(routeProbePrefix)} or decoded:sub(1, ${routeProbePrefix.length}) == ${JSON.stringify(routeProbePrefix)} then
    if approvedGateway and method == "GET" and path == ${JSON.stringify(probePath(routeName))} then
      handle:respond({[":status"] = "204", ["x-uds-host-generation"] = ${JSON.stringify(routeName)}, ["x-uds-guard-receipt"] = ${JSON.stringify(receipt)}, ["x-uds-proxy-id"] = os.getenv("POD_NAME") or os.getenv("INSTANCE_IP") or "unknown"}, "")
    elseif gatewayPeer and method == "GET" and path:sub(1, ${probePrefix.length}) == ${JSON.stringify(probePrefix)} and path ~= ${JSON.stringify(probePath(routeName))} then
      -- Ingress has checked the current receipt. Let another retained generation answer its probe.
      return
    else
      handle:respond({[":status"] = "403"}, "Private enforcement probe")
    end
    return
  end
  if not approvedGateway then
    handle:respond({[":status"] = "403"}, "Unapproved ingress host or source")
    return
  end
  if channel == "browser" and not validToken then
    handle:respond({[":status"] = "403"}, "Missing verified browser identity")
  end
end`,
    },
  };
}
