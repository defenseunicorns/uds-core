/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import {
  TrafficExtension,
  Mode,
  Phase,
} from "../../../crd/generated/istio/trafficextension-v1alpha1";
import { PROMETHEUS_PRINCIPAL } from "../../utils";
import { MonitorExemption } from "../../monitoring/monitor-exemptions";
import { browserHeader, machineHeader } from "./host-authentication-policies";
import { NativeAuthException, nativeClassifier } from "./native-auth";

export function buildWorkloadFilter(
  isSidecar: boolean,
  port: number,
  rules: NativeAuthException[],
  metadataKey: string,
  host: string,
  issuer: string,
  clientId: string,
  routeName: string,
  monitors: MonitorExemption[],
  receipt: string,
  internalSources: string[],
  internalHosts: string[],
): NonNullable<TrafficExtension["spec"]> {
  const internal =
    internalSources
      .map(p =>
        p.endsWith("*")
          ? `principal and principal:sub(1, ${("spiffe://" + p.slice(0, -1)).length}) == ${JSON.stringify("spiffe://" + p.slice(0, -1))}`
          : `principal == ${JSON.stringify("spiffe://" + p)}`,
      )
      .map(p => `(${p})`)
      .join(" or ") || "false";
  const approvedHost = [host, ...internalHosts]
    .map(h => `authority == ${JSON.stringify(h)}`)
    .join(" or ");
  const metrics =
    monitors
      .map(
        m => `(path == ${JSON.stringify(m.path)} and destinationPort == ${JSON.stringify(m.port)})`,
      )
      .join(" or ") || "false";
  return {
    match: [{ mode: Mode.Server, ...(isSidecar && { ports: [{ number: port }] }) }],
    // One filter owns classification, provenance, browser proof checking, and stripping.
    // AUTHZ follows JWT validation and precedes Istio RBAC in both mesh modes.
    phase: Phase.Authz,
    lua: {
      inlineCode: `function envoy_on_request(handle)
  local headers = handle:headers()
  headers:remove("${browserHeader}")
  headers:remove("${machineHeader}")
  headers:remove("x-uds-probe-key")
  local metadata = handle:streamInfo():dynamicMetadata()
  metadata:set("uds.host_auth", "host", ${JSON.stringify(host)})
${nativeClassifier(rules, metadataKey)}
  metadata:set("uds.host_auth", "channel", channel)
  metadata:set("uds.host_auth", "rule", rule)
  local info = handle:streamInfo()
  local principal = info:filterState():get("io.istio.peer_principal")
  if not principal then
    local tls = info:downstreamSslConnection()
    if tls then principal = tls:uriSanPeerCertificate()[1] end
  end
  local destinationPort = info:downstreamLocalAddress():match(":(%d+)$")
  if principal == ${JSON.stringify(`spiffe://${PROMETHEUS_PRINCIPAL}`)} and (${metrics}) then return end
  local authority = (headers:get(":authority") or ""):lower():match("^([^:]+)")
  local approvedInternal = channel == "native" and destinationPort == "${port}" and (${internal}) and (${approvedHost})
  local approvedGateway = principal == "spiffe://cluster.local/ns/istio-tenant-gateway/sa/tenant-ingressgateway" and authority == ${JSON.stringify(host)} and destinationPort == "${port}"
  if not approvedGateway and not approvedInternal then
    handle:respond({[":status"] = "403"}, "Unapproved host or mesh source")
    return
  end
  if path:sub(1, ${probePrefix.length}) == ${JSON.stringify(probePrefix)} then
    if method ~= "GET" or path ~= ${JSON.stringify(probePath(routeName))} then return end
    handle:respond({[":status"] = "204", ["x-uds-host-generation"] = ${JSON.stringify(routeName)}, ["x-uds-guard-receipt"] = ${JSON.stringify(receipt)}, ["x-uds-proxy-id"] = os.getenv("POD_NAME") or os.getenv("INSTANCE_IP") or "unknown"}, "")
    return
  end
  if channel == "browser" then
    local claims = (info:dynamicMetadata():get("envoy.filters.http.jwt_authn") or {})["payload"]
    local audience = false
    if claims then
      if type(claims.aud) == "table" then
        for _, value in pairs(claims.aud) do if value == ${JSON.stringify(clientId)} then audience = true end end
      else audience = claims.aud == ${JSON.stringify(clientId)} end
    end
    if not claims or claims.iss ~= ${JSON.stringify(issuer)} or claims.azp ~= ${JSON.stringify(clientId)} or not audience then
      handle:respond({[":status"] = "403"}, "Missing verified browser identity")
    end
  end
end`,
    },
  };
}

export const probePrefix = "/.well-known/uds-host-auth/";

export function probePath(routeName: string): string {
  return `${probePrefix}${routeName}`;
}
