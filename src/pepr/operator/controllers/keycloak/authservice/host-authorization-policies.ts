/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { IstioAction, IstioAuthorizationPolicy } from "../../../crd";
import { PROMETHEUS_PRINCIPAL } from "../../utils";
import { buildMonitorOperations, MonitorExemption } from "../../monitoring/monitor-exemptions";

export function buildAuthorizationPolicies(
  issuer: string,
  clientId: string,
  hosts: string[],
  metadataKey: string,
  gatewayNamespace: string,
  isSidecar: boolean,
  monitorExemptions: MonitorExemption[],
  internalSources: string[],
  port: number,
) {
  const to = [{ operation: { hosts } }];
  const channelMetadataKey = `experimental.envoy.filters.http.lua[${metadataKey}]`;
  const browserChannel = { key: channelMetadataKey, values: ["browser"] };
  const browser: NonNullable<IstioAuthorizationPolicy["spec"]> = {
    action: IstioAction.Custom,
    provider: { name: "authservice" },
    // The ingress Lua filter derives metadata before CUSTOM runs. Missing metadata
    // invokes Authservice, and native rules are independently repeated at the workload.
    rules: [{ to, when: [{ key: channelMetadataKey, notValues: ["native"] }] }],
  };
  const workload: NonNullable<IstioAuthorizationPolicy["spec"]> = {
    action: IstioAction.Deny,
    rules: [
      { to: [{ operation: { notHosts: hosts } }] },
      {
        from: [
          {
            source: {
              notPrincipals: [`cluster.local/ns/${gatewayNamespace}/sa/tenant-ingressgateway`],
            },
          },
        ],
      },
      { when: [browserChannel, { key: "request.auth.audiences", notValues: [clientId] }] },
      { when: [browserChannel, { key: "request.auth.claims[iss]", notValues: [issuer] }] },
      { when: [{ key: channelMetadataKey, notValues: ["browser", "native"] }] },
      {
        when: [
          { key: channelMetadataKey, values: ["browser"] },
          { key: "request.auth.presenter", notValues: [clientId] },
        ],
      },
    ],
  };
  if (internalSources.length) {
    for (const rule of workload.rules!)
      rule.when = [...(rule.when ?? []), { key: "source.principal", notValues: internalSources }];
    workload.rules!.push(
      {
        from: [{ source: { principals: internalSources } }],
        when: [{ key: channelMetadataKey, notValues: ["native"] }],
      },
      {
        from: [{ source: { principals: internalSources } }],
        to: [{ operation: { notPorts: [String(port)] } }],
      },
    );
  }
  const { nonMetrics } = buildMonitorOperations([
    ...monitorExemptions,
    ...(isSidecar ? [{ port: "15020", path: "/stats/prometheus" }] : []),
  ]);
  if (nonMetrics.length) {
    // Exempt only Prometheus on configured endpoints; every other caller keeps all denials.
    for (const rule of workload.rules!) {
      rule.when = [
        ...(rule.when ?? []),
        { key: "source.principal", notValues: [PROMETHEUS_PRINCIPAL] },
      ];
    }
    workload.rules!.push({
      from: [{ source: { principals: [PROMETHEUS_PRINCIPAL] } }],
      to: nonMetrics,
    });
  }
  return { browser, workload };
}
