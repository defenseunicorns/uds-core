/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { createHash } from "node:crypto";
import { Expose, IstioAction, IstioAuthorizationPolicy, Sso, UDSPackage } from "../../../crd";
import { Mode } from "../../../crd/generated/package-v1alpha1";
import { UDSConfig } from "../../config/config";
import { getEffectiveRedirectUris, getFqdn } from "../../domain-utils";
import { getOwnerRef, PROMETHEUS_PRINCIPAL } from "../../utils";
import { getWaypointName } from "../../istio/waypoint-utils";
import {
  buildMonitorOperations,
  computeMonitorExemptions,
} from "../../monitoring/monitor-exemptions";
import { browserHeader } from "./native-auth";
import { buildIngressFilter } from "./host-ingress-filter";
import { buildWorkloadFilter } from "./host-workload-filter";

export const gatewayNamespace = "istio-tenant-gateway";
const gatewaySelector = { selector: { matchLabels: { app: "tenant-ingressgateway" } } };

function hostWorkloadPolicyPrefix(pkg: UDSPackage, expose: Expose, browser: Sso) {
  const isSidecar = pkg.spec?.network?.serviceMesh?.mode === Mode.Sidecar;
  const binding = [
    getFqdn(expose),
    browser.clientId,
    isSidecar,
    Object.entries(expose.selector!).sort(),
  ];
  const hash = createHash("sha256").update(JSON.stringify(binding)).digest("hex").slice(0, 16);
  return `host-auth-${pkg.metadata!.uid}-${hash}`;
}

// Rotate the route and its gateway filters when the binding or authentication changes.
export function hostAuthRouteName(pkg: UDSPackage, expose: Expose, browser: Sso) {
  const revision = [
    hostWorkloadPolicyPrefix(pkg, expose, browser),
    expose.service,
    expose.port,
    expose.targetPort ?? expose.port,
    getEffectiveRedirectUris(pkg, browser)?.[0],
    browser.authservice?.host?.excludedRoutes ?? [],
    browser.authservice?.host?.forwardToken ?? false,
  ];
  const hash = createHash("sha256").update(JSON.stringify(revision)).digest("hex").slice(0, 16);
  return `uds-host-auth-${pkg.metadata!.uid}-${hash}`;
}

export function hostManifests(pkg: UDSPackage, expose: Expose, browser: Sso, namespaceUid: string) {
  const namespace = pkg.metadata!.namespace!;
  const routeName = hostAuthRouteName(pkg, expose, browser);
  const metadata = createMetadata(pkg, routeName, namespaceUid);
  const isSidecar = pkg.spec?.network?.serviceMesh?.mode === Mode.Sidecar;
  const enforcementPort = isSidecar ? (expose.targetPort ?? expose.port!) : expose.port!;
  const workloadTarget = isSidecar
    ? { selector: { matchLabels: expose.selector! } }
    : {
        targetRefs: [
          {
            group: "gateway.networking.k8s.io",
            kind: "Gateway",
            name: getWaypointName(browser.clientId),
          },
        ],
      };
  const host = getFqdn(expose);
  const issuer = `https://sso.${UDSConfig.domain}/realms/uds`;
  // Retained gateway policies use the classification from the active route.
  const metadataKey = `uds_native_${host}`;
  const workloadPrefix = hostWorkloadPolicyPrefix(pkg, expose, browser);
  const workloadMetadata = (suffix: string) => ({
    ...metadata(suffix, namespace),
    name: `${workloadPrefix}-${suffix}`,
  });
  const workloadKey = `uds_native_${workloadPrefix}`;
  const rules = browser.authservice?.host?.excludedRoutes ?? [];
  const hosts = [host, `${host}:*`];
  const channelKey = `experimental.envoy.filters.http.lua[${workloadKey}]`;
  const browserChannel = { key: channelKey, values: ["browser"] };
  const ingress: NonNullable<IstioAuthorizationPolicy["spec"]> = {
    ...gatewaySelector,
    action: IstioAction.Custom,
    provider: { name: "authservice" },
    // Missing classification still invokes Authservice.
    rules: [
      {
        to: [{ operation: { hosts } }],
        when: [
          { key: `experimental.envoy.filters.http.lua[${metadataKey}]`, notValues: ["native"] },
        ],
      },
    ],
  };
  // Scope every host denial to tenant ingress. Internal requests keep Core's network grants.
  const workload: NonNullable<IstioAuthorizationPolicy["spec"]> = {
    action: IstioAction.Deny,
    rules: [
      { to: [{ operation: { notHosts: hosts } }] },
      { when: [browserChannel, { key: "request.auth.audiences", notValues: [browser.clientId] }] },
      { when: [browserChannel, { key: "request.auth.claims[iss]", notValues: [issuer] }] },
      { when: [{ key: channelKey, notValues: ["browser", "native"] }] },
      { when: [browserChannel, { key: "request.auth.presenter", notValues: [browser.clientId] }] },
    ].map(rule => ({
      ...rule,
      from: [
        {
          source: { principals: [`cluster.local/ns/${gatewayNamespace}/sa/tenant-ingressgateway`] },
        },
      ],
    })),
  };
  if (!isSidecar) {
    // The Ambient monitor grant is L4. Enforce the path at the waypoint without adding an ALLOW list.
    const { nonMetrics } = buildMonitorOperations(
      computeMonitorExemptions(pkg, expose.selector!, true),
    );
    const offPath = nonMetrics.filter(({ operation }) => operation?.notPaths);
    if (offPath.length) {
      workload.rules!.push({
        from: [{ source: { principals: [PROMETHEUS_PRINCIPAL] } }],
        to: offPath,
      });
    }
  }
  // Install safe logging before exposing requests to the workload.
  // Apply the classifier before enforcement and the route marker last.
  return [
    {
      kind: "Telemetry",
      metadata: metadata("logging", namespace),
      spec: {
        ...workloadTarget,
        accessLogging: [{ providers: [{ name: "uds-safe-request-logs" }] }],
      },
    },
    {
      kind: "TrafficExtension",
      metadata: {
        ...workloadMetadata("channel"),
        annotations: { "uds/protected-host": host },
      },
      spec: {
        ...workloadTarget,
        ...buildWorkloadFilter(
          enforcementPort,
          rules,
          workloadKey,
          host,
          issuer,
          browser.clientId,
          browser.authservice?.host?.forwardToken,
        ),
      },
    },
    {
      kind: "AuthorizationPolicy",
      metadata: metadata("browser", gatewayNamespace),
      spec: ingress,
    },
    {
      kind: "AuthorizationPolicy",
      metadata: workloadMetadata("workload"),
      spec: { ...workloadTarget, ...workload },
    },
    {
      kind: "RequestAuthentication",
      metadata: workloadMetadata("workload"),
      spec: {
        ...workloadTarget,
        jwtRules: [
          {
            issuer,
            jwksUri: `${issuer}/protocol/openid-connect/certs`,
            audiences: [browser.clientId],
            fromHeaders: [{ name: browserHeader, prefix: "Bearer " }],
            forwardOriginalToken: browser.authservice?.host?.forwardToken ?? false,
          },
        ],
      },
    },
    {
      kind: "EnvoyFilter",
      metadata: metadata("forward", gatewayNamespace),
      spec: buildIngressFilter(host, routeName, rules, metadataKey, issuer, browser.clientId),
    },
  ] as const;
}

function createMetadata(pkg: UDSPackage, routeName: string, namespaceUid: string) {
  const namespace = pkg.metadata!.namespace!;
  const generation = (pkg.metadata?.generation ?? 0).toString();
  const ownerRefs = getOwnerRef(pkg);
  return (suffix: string, ns: string) => ({
    name: `${routeName.slice("uds-".length)}-${suffix}`,
    namespace: ns,
    ownerReferences:
      ns === gatewayNamespace
        ? [{ apiVersion: "v1", kind: "Namespace", name: namespace, uid: namespaceUid }]
        : ownerRefs,
    labels: {
      "uds/package": pkg.metadata!.name!,
      "uds/for": "host-auth",
      "uds/generation": generation,
    },
  });
}
