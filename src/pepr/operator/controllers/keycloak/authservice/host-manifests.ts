/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { createHash, randomUUID } from "node:crypto";
import { Expose, Sso, UDSPackage } from "../../../crd";
import { Mode } from "../../../crd/generated/package-v1alpha1";
import { UDSConfig } from "../../config/config";
import { getFqdn } from "../../domain-utils";
import { getOwnerRef, PROMETHEUS_PRINCIPAL } from "../../utils";
import { getWaypointName } from "../../istio/waypoint-utils";
import {
  buildMonitorOperations,
  computeMonitorExemptions,
} from "../../monitoring/monitor-exemptions";
import { buildAuthenticationPolicies } from "./host-authentication-policies";
import { buildAuthorizationPolicies } from "./host-authorization-policies";
import { buildIngressFilter } from "./host-ingress-filter";
import { buildWorkloadFilter } from "./host-workload-filter";

export const gatewayNamespace = "istio-tenant-gateway";
const gatewaySelector = { selector: { matchLabels: { app: "tenant-ingressgateway" } } };

export function hostWorkloadPolicyPrefix(pkg: UDSPackage, expose: Expose, browser: Sso) {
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
    browser.redirectUris?.[0],
    browser.authservice?.nativeAuthExceptions ?? [],
    browser.authservice?.forwardToken ?? false,
  ];
  const hash = createHash("sha256").update(JSON.stringify(revision)).digest("hex").slice(0, 16);
  return `uds-host-auth-${pkg.metadata!.uid}-${hash}`;
}

export function hostManifests(
  pkg: UDSPackage,
  expose: Expose,
  browser: Sso,
  namespaceUid: string,
  receipt: string = randomUUID(),
) {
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
  const rules = browser.authservice?.nativeAuthExceptions ?? [];
  const authenticationSpecs = buildAuthenticationPolicies(
    issuer,
    browser.clientId,
    browser.authservice?.forwardToken,
  );
  const authorizationSpecs = buildAuthorizationPolicies(
    issuer,
    browser.clientId,
    [host, `${host}:*`],
    metadataKey,
    workloadKey,
    gatewayNamespace,
  );
  if (!isSidecar) {
    // The Ambient monitor grant is L4. Enforce the path at the waypoint without adding an ALLOW list.
    const { nonMetrics } = buildMonitorOperations(
      computeMonitorExemptions(pkg, expose.selector!, true),
    );
    const offPath = nonMetrics.filter(({ operation }) => operation?.notPaths);
    if (offPath.length) {
      authorizationSpecs.workload.rules!.push({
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
        annotations: { "uds/guard-receipt": receipt, "uds/protected-host": host },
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
          routeName,
          receipt,
          browser.authservice?.forwardToken,
        ),
      },
    },
    {
      kind: "AuthorizationPolicy",
      metadata: metadata("browser", gatewayNamespace),
      spec: { ...gatewaySelector, ...authorizationSpecs.browser },
    },
    {
      kind: "AuthorizationPolicy",
      metadata: workloadMetadata("workload"),
      spec: { ...workloadTarget, ...authorizationSpecs.workload },
    },
    {
      kind: "RequestAuthentication",
      metadata: workloadMetadata("workload"),
      spec: { ...workloadTarget, ...authenticationSpecs.workload },
    },
    {
      kind: "EnvoyFilter",
      metadata: metadata("forward", gatewayNamespace),
      spec: buildIngressFilter(
        host,
        routeName,
        rules,
        metadataKey,
        receipt,
        issuer,
        browser.clientId,
      ),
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
