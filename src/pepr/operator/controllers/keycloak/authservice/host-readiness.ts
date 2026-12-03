/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { isDeepStrictEqual } from "node:util";
import { randomBytes } from "node:crypto";
import { rootCertificates } from "node:tls";
import { buildCABundleContent } from "../../ca-bundles/ca-bundle";
import { request } from "node:https";
import { K8s, kind } from "pepr";
import { Expose, IstioGateway, IstioVirtualService, Sso, UDSPackage } from "../../../crd";
import { Mode } from "../../../crd/generated/package-v1alpha1";
import { TrafficExtension } from "../../../crd/generated/istio/trafficextension-v1alpha1";
import { deleteResourceIfUnchanged } from "../../utils";
import { getFqdn, hostAuthRouteName } from "../../domain-utils";
import { getWaypointName } from "../../istio/waypoint-utils";
import { gatewayNamespace, hostWorkloadPolicyPrefix } from "./host-manifests";
import { probePath } from "./host-workload-filter";

const ready = (pod: kind.Pod) =>
  !pod.metadata?.deletionTimestamp &&
  pod.status?.podIP &&
  pod.status.conditions?.some(c => c.type === "Ready" && c.status === "True");

async function selectedPods(namespace: string, selector: Record<string, string>) {
  let query = K8s(kind.Pod).InNamespace(namespace);
  for (const [key, value] of Object.entries(selector)) query = query.WithLabel(key, value);
  return (await query.Get()).items.filter(ready);
}

export function gatewayProbePort(service: kind.Service, pod: kind.Pod): number {
  const https = service.spec?.ports?.find(
    port => port.port === 443 && (port.protocol ?? "TCP") === "TCP",
  );
  const target = https?.targetPort ?? https?.port;
  const port =
    typeof target === "string"
      ? [...(pod.spec?.containers ?? []), ...(pod.spec?.initContainers ?? [])]
          .flatMap(container => container.ports ?? [])
          .find(port => port.name === target && (port.protocol ?? "TCP") === "TCP")?.containerPort
      : target;
  if (!port || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("Cannot resolve the tenant gateway HTTPS target port");
  return port;
}

async function probeGateway(
  gateway: kind.Pod,
  service: kind.Service,
  host: string,
  path: string,
  ca: string,
  key?: string,
) {
  return new Promise<Record<string, string | string[] | undefined>>((resolve, reject) => {
    const req = request(
      {
        hostname: gateway.status!.podIP!,
        port: gatewayProbePort(service, gateway),
        servername: host,
        path,
        method: "GET",
        agent: false,
        ca,
        headers: { Host: host, ...(key && { "x-uds-probe-key": key }) },
      },
      response => {
        response.resume();
        response.on("end", () =>
          response.statusCode === 204
            ? resolve(response.headers)
            : reject(new Error(`Host enforcement probe returned ${response.statusCode}`)),
        );
      },
    );
    req.setTimeout(2000, () => req.destroy(new Error("Host enforcement probe timed out")));
    req.on("error", reject);
    req.end();
  });
}

async function gatewayCA() {
  const gateways = (await K8s(IstioGateway).InNamespace(gatewayNamespace).Get()).items;
  const credentials = new Set(
    gateways.flatMap(
      g =>
        g.spec?.servers
          ?.filter(s => s.port.number === 443)
          .map(s => s.tls?.credentialName)
          .filter((s): s is string => !!s) ?? [],
    ),
  );
  if (!credentials.size) throw new Error("No tenant HTTPS gateway certificate configured");
  const secrets = await Promise.all(
    [...credentials].map(name => K8s(kind.Secret).InNamespace(gatewayNamespace).Get(name)),
  );
  return [
    ...rootCertificates,
    buildCABundleContent(),
    ...secrets.map(s => Buffer.from(s.data?.["tls.crt"] ?? "", "base64").toString()),
  ].join("\n");
}

/** Never publish application traffic until every ready gateway and workload proxy has acknowledged it in band. */
export async function publishHostRoute(
  pkg: UDSPackage,
  expose: Expose,
  browser: Sso,
  route: IstioVirtualService,
): Promise<void> {
  const namespace = pkg.metadata!.namespace!;
  const generation = hostAuthRouteName(pkg, expose);
  const guard = await K8s(TrafficExtension)
    .InNamespace(namespace)
    .Get(`${hostWorkloadPolicyPrefix(pkg, expose, browser)}-channel`);
  const receipt = guard.metadata?.annotations?.["uds/guard-receipt"];
  if (!receipt || guard.metadata?.labels?.["uds/generation"] !== String(pkg.metadata!.generation))
    throw new Error("Missing workload guard receipt for current generation");
  const ca = await gatewayCA();
  const service = await K8s(kind.Service)
    .InNamespace(gatewayNamespace)
    .Get("tenant-ingressgateway");
  const gateways = await selectedPods(gatewayNamespace, { app: "tenant-ingressgateway" });
  const selector =
    pkg.spec?.network?.serviceMesh?.mode === Mode.Sidecar
      ? expose.selector!
      : { "gateway.networking.k8s.io/gateway-name": getWaypointName(browser.clientId) };
  const workloads = await selectedPods(namespace, selector);
  if (!gateways.length || !workloads.length)
    throw new Error("Waiting for ready host enforcement proxies");
  const host = getFqdn(expose);
  const existingRoute = await K8s(IstioVirtualService)
    .InNamespace(namespace)
    .Get(route.metadata!.name!)
    .catch(error => {
      if (error.status !== 404) throw error;
      return undefined;
    });
  if (isDeepStrictEqual(existingRoute?.spec, route.spec)) {
    const pending = new Set(workloads.map(pod => pod.metadata!.name!));
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      try {
        for (const gateway of gateways) {
          const nonce = randomBytes(16).toString("hex");
          const state = await probeGateway(
            gateway,
            service,
            host,
            `/.well-known/uds-host-route/${nonce}`,
            ca,
            receipt,
          );
          if (state["x-uds-active-route"] !== generation || state["x-uds-route-probe"] !== nonce)
            throw new Error("Route has not converged");
          const proof = await probeGateway(
            gateway,
            service,
            host,
            probePath(generation),
            ca,
            receipt,
          );
          if (
            proof["x-uds-guard-receipt"] !== receipt ||
            proof["x-uds-host-generation"] !== generation
          )
            throw new Error("Guard has not converged");
          pending.delete(String(proof["x-uds-proxy-id"]));
        }
        if (!pending.size) return;
      } catch {
        break;
      }
    }
  }
  const blocked = generation + "-blocked";
  const quarantine = structuredClone(route);
  const original = quarantine.spec!.http![0];
  quarantine.spec!.http = [
    { ...original, name: generation, match: [{ uri: { exact: probePath(generation) } }] },
    {
      ...original,
      name: blocked,
      fault: { abort: { httpStatus: 503, percentage: { value: 100 } } },
    },
  ];
  await K8s(IstioVirtualService).Apply(quarantine, { force: true });
  // Earlier builds used an AUTHN TrafficExtension at ingress. Keeping that
  // classifier alongside the pre-CUSTOM filter can consume a private probe twice.
  const legacy = await K8s(TrafficExtension)
    .InNamespace(gatewayNamespace)
    .WithLabel("uds/for", "host-auth")
    .WithLabel("uds/package", pkg.metadata!.name!)
    .Get();
  for (const resource of legacy.items) {
    if (
      resource.metadata?.name?.startsWith(`host-auth-${pkg.metadata!.uid}-`) &&
      resource.metadata.name.endsWith("-forward") &&
      Number(resource.metadata.labels?.["uds/generation"]) <= pkg.metadata!.generation!
    )
      await deleteResourceIfUnchanged(resource);
  }
  const observed = new Set<string>();
  const pending = new Set(workloads.map(p => p.metadata!.name!));
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      for (const gateway of gateways) {
        const nonce = randomBytes(16).toString("hex");
        const state = await probeGateway(
          gateway,
          service,
          host,
          `/.well-known/uds-host-route/${nonce}`,
          ca,
          receipt,
        );
        if (state["x-uds-route-probe"] !== nonce || state["x-uds-active-route"] !== blocked)
          throw new Error("Waiting for quarantined route");
        observed.add(gateway.metadata!.name!);
        const proof = await probeGateway(
          gateway,
          service,
          host,
          probePath(generation),
          ca,
          receipt,
        );
        if (
          proof["x-uds-guard-receipt"] === receipt &&
          proof["x-uds-host-generation"] === generation
        )
          pending.delete(String(proof["x-uds-proxy-id"]));
      }
      if (observed.size === gateways.length && !pending.size) break;
    } catch {
      /* A missing or stale filter keeps the host quarantined. */
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  if (pending.size || observed.size !== gateways.length)
    throw new Error("Waiting for active host guards; application route remains quarantined");
  await K8s(IstioVirtualService).Apply(route, { force: true });
  // Ready follows route activation, not just the Kubernetes apply response.
  for (const gateway of gateways) {
    let active = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      const nonce = randomBytes(16).toString("hex");
      try {
        const state = await probeGateway(
          gateway,
          service,
          host,
          `/.well-known/uds-host-route/${nonce}`,
          ca,
          receipt,
        );
        active = state["x-uds-route-probe"] === nonce && state["x-uds-active-route"] === generation;
      } catch {
        /* Retry while Envoy receives the route. */
      }
      if (active) break;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    if (!active) throw new Error("Waiting for protected route activation");
  }
}

/** Keep workload guards until gateways stop serving every withdrawn protected route. */
export async function waitForHostRouteRetirement(
  routes: IstioVirtualService[],
  packageUid: string,
): Promise<void> {
  if (!routes.length) return;
  const gateways = await selectedPods(gatewayNamespace, { app: "tenant-ingressgateway" });
  if (!gateways.length) return;
  const ca = await gatewayCA();
  const service = await K8s(kind.Service)
    .InNamespace(gatewayNamespace)
    .Get("tenant-ingressgateway");
  for (const host of new Set(routes.flatMap(route => route.spec?.hosts ?? []))) {
    const namespaces = new Set(
      routes
        .filter(route => route.spec?.hosts?.includes(host))
        .map(route => route.metadata?.namespace)
        .filter((ns): ns is string => !!ns),
    );
    const receipts: string[] = [];
    for (const namespace of namespaces) {
      const guards = await K8s(TrafficExtension)
        .InNamespace(namespace)
        .WithLabel("uds/for", "host-auth")
        .Get();
      for (const guard of guards.items) {
        if (
          guard.metadata?.name?.startsWith(`host-auth-${packageUid}-`) &&
          guard.metadata.annotations?.["uds/protected-host"] === host &&
          guard.metadata.annotations?.["uds/guard-receipt"]
        )
          receipts.push(guard.metadata.annotations["uds/guard-receipt"]);
      }
    }
    if (!receipts.length) throw new Error(`Missing retirement probe receipt for ${host}`);
    for (const gateway of gateways) {
      let retired = false;
      for (let attempt = 0; attempt < 30; attempt++) {
        const nonce = randomBytes(16).toString("hex");
        for (const receipt of receipts) {
          try {
            const state = await probeGateway(
              gateway,
              service,
              host,
              `/.well-known/uds-host-route/${nonce}`,
              ca,
              receipt,
            );
            retired =
              state["x-uds-route-probe"] === nonce &&
              !String(state["x-uds-active-route"] ?? "").startsWith(`uds-host-auth-${packageUid}-`);
            if (retired) break;
          } catch {
            /* Try another retained generation without dropping its guards. */
          }
        }
        if (retired) break;
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      if (!retired) throw new Error(`Waiting for protected route retirement on ${host}`);
    }
  }
}
