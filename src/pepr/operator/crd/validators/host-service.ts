/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { isDeepStrictEqual } from "node:util";
import { K8s, kind, PeprValidateRequest } from "pepr";
import { Expose, IstioVirtualService, Phase, UDSPackage } from "..";
import { matchesLabels, selectorsOverlap } from "../../controllers/istio/waypoint-utils";
import { getHostExposure } from "../../controllers/utils";
import { Direction, Mode, RemoteProtocol } from "../generated/package-v1alpha1";
import { validateHostAuthentication } from "./host-authentication";

const tcpPort = (service: kind.Service | undefined, port?: number) =>
  service?.spec?.ports?.find(p => p.port === port && (p.protocol ?? "TCP") === "TCP");

const isIstiodService = (namespace?: string, name?: string) =>
  namespace === "istio-system" && name === "istiod";

export type ProtectedServiceErrorCode =
  | "service-not-found"
  | "external-name-service"
  | "selector-missing"
  | "selector-mismatch"
  | "tcp-port-missing"
  | "target-port-mismatch"
  | "named-target-port-changed"
  | "ambient-ingress-selector-conflict";

export type ProtectedServiceResult =
  | { ok: true; selector: Record<string, string> }
  | { ok: false; code: ProtectedServiceErrorCode; message: string };

const invalid = (code: ProtectedServiceErrorCode, message: string): ProtectedServiceResult => ({
  ok: false,
  code,
  message,
});

export function validateProtectedService(
  pkg: UDSPackage,
  expose: Expose,
  service?: kind.Service,
  previousService?: kind.Service,
): ProtectedServiceResult {
  if (!service)
    return invalid(
      "service-not-found",
      `Host authentication requires Service ${expose.service} to exist`,
    );
  if (service.spec?.type === "ExternalName")
    return invalid(
      "external-name-service",
      `Host authentication cannot protect ExternalName Service ${expose.service}; use a selector-backed Service`,
    );

  const selector = service?.spec?.selector;
  if (!selector || !Object.keys(selector).length)
    return invalid(
      "selector-missing",
      `Host authentication requires Service ${expose.service} to have a non-empty pod selector`,
    );
  if (!Object.entries(expose.selector ?? {}).every(([key, value]) => selector[key] === value))
    return invalid(
      "selector-mismatch",
      `Service ${expose.service} selector ${JSON.stringify(selector)} must include Package exposure selector ${JSON.stringify(expose.selector ?? {})}`,
    );
  const port = tcpPort(service, expose.port);
  if (!port)
    return invalid(
      "tcp-port-missing",
      `Service ${expose.service} must expose TCP port ${expose.port}`,
    );
  const targetPort = port.targetPort ?? port.port;
  // Named ports resolve per pod. Sidecar checks the configured numeric port at the workload.
  if (typeof targetPort === "number" && targetPort !== (expose.targetPort ?? expose.port))
    return invalid(
      "target-port-mismatch",
      `Service ${expose.service} port ${expose.port} has targetPort ${targetPort}, but the Package exposure expects targetPort ${expose.targetPort ?? expose.port}`,
    );
  const previousPort = tcpPort(previousService, expose.port);
  if (typeof targetPort === "string" && previousPort && previousPort.targetPort !== targetPort)
    return invalid(
      "named-target-port-changed",
      `Withdraw the protected Package exposure before changing Service ${expose.service} targetPort from ${previousPort.targetPort ?? previousPort.port} to ${targetPort}`,
    );

  if (pkg.spec?.network?.serviceMesh?.mode !== Mode.Sidecar) {
    const incompatible = (pkg.spec?.network?.allow ?? []).findIndex(
      rule =>
        rule.direction === Direction.Ingress &&
        rule.remoteProtocol !== RemoteProtocol.UDP &&
        selectorsOverlap(selector, rule.selector ?? {}) &&
        !matchesLabels(selector, rule.selector ?? {}),
    );
    if (incompatible >= 0)
      return invalid(
        "ambient-ingress-selector-conflict",
        `Ambient host authentication requires network.allow[${incompatible}].selector to cover the full selector of Service ${expose.service}`,
      );
  }
  return { ok: true, selector };
}

export async function validateHostServices(pkg: UDSPackage, mode: "admission" | "reconcile") {
  const error = validateHostAuthentication(pkg);
  if (error) return error;
  const targets = (pkg.spec?.sso ?? [])
    .map(client => getHostExposure(pkg, client))
    .filter(expose => expose !== undefined);
  if (!targets.length) return;

  const namespace = pkg.metadata!.namespace!;
  if (targets.some(expose => isIstiodService(namespace, expose.service)))
    return "Host authentication cannot protect the Istio control-plane Service istio-system/istiod";
  const { items } = await K8s(kind.Service).InNamespace(namespace).Get();
  for (const expose of targets) {
    const service = items.find(s => s.metadata?.name === expose.service);
    if (!service && mode === "admission") continue;
    const validation = validateProtectedService(pkg, expose, service);
    if (!validation.ok) return validation.message;
    const { selector } = validation;

    for (const other of pkg.spec?.network?.expose ?? []) {
      if (other === expose || !other.service) continue;
      const peer = items.find(s => s.metadata?.name === other.service);
      if (!peer && mode === "admission") continue;
      if (
        peer?.spec?.type === "ExternalName" ||
        !peer?.spec?.selector ||
        selectorsOverlap(selector, peer.spec.selector)
      )
        return `Cannot isolate ${expose.service} from ${other.service}`;
    }
    if (
      pkg.spec?.sso?.some(
        client =>
          client.enableAuthserviceSelector &&
          selectorsOverlap(client.enableAuthserviceSelector, selector),
      )
    )
      return `Legacy Authservice selector overlaps ${expose.service}`;

    if (mode === "reconcile") expose.selector = selector;
  }
}

async function hasPreviousRoute(pkg: UDSPackage, namespace: string, name: string) {
  const generation = pkg.metadata?.generation ?? 1;
  if (
    generation === 1 ||
    (generation === pkg.status?.observedGeneration && pkg.status.phase === Phase.Ready) ||
    !pkg.metadata?.uid
  )
    return false;
  const routes = await K8s(IstioVirtualService)
    .InNamespace(namespace)
    .WithLabel("uds/package", pkg.metadata!.name!)
    .WithLabel("uds/for", "host-auth")
    .Get();
  return routes.items.some(route =>
    route.spec?.http?.some(http =>
      http.route?.some(r => r.destination.host === `${name}.${namespace}.svc.cluster.local`),
    ),
  );
}

export async function validateHostService(req: PeprValidateRequest<kind.Service>) {
  const service = req.Raw;
  const namespace = service.metadata?.namespace ?? req.Request.namespace;
  const name = service.metadata?.name;
  const old = req.OldResource as kind.Service | undefined;
  const deleting = req.Request.operation === "DELETE";
  // Istiod can be removed after the mesh stops carrying Pepr's API traffic.
  if (deleting && isIstiodService(namespace, name)) return req.Approve();
  if (
    !deleting &&
    old &&
    old.spec?.type === service.spec?.type &&
    isDeepStrictEqual(old.spec?.selector, service.spec?.selector) &&
    isDeepStrictEqual(old.spec?.ports, service.spec?.ports)
  )
    return req.Approve();
  if (!namespace || !name) return req.Deny("Service admission requires a namespace and name");

  const packages = await K8s(UDSPackage).InNamespace(namespace).Get();
  for (const pkg of packages.items) {
    const exposures = pkg.spec?.network?.expose ?? [];
    const clients = (pkg.spec?.sso ?? []).filter(client => client.authservice);
    const protectedExposures = exposures.filter(expose =>
      clients.some(client => client.authservice!.host!.exposeHost === expose.host),
    );
    const target = protectedExposures.find(expose => expose.service === name);

    // During a Package update the previous route can still be serving the old Service.
    const previousTarget = !target && (await hasPreviousRoute(pkg, namespace, name));
    if (deleting && (target || previousTarget)) {
      if ((await K8s(kind.Namespace).Get(namespace)).metadata?.deletionTimestamp) continue;
      return req.Deny(`Withdraw the protected Package exposure before deleting Service ${name}`);
    }
    if (previousTarget)
      return req.Deny(`Wait for the Package to withdraw the protected route to Service ${name}`);
    if (deleting) continue;
    if (target) {
      const validation = validateProtectedService(pkg, target, service, old);
      if (!validation.ok) return req.Deny(validation.message);
      const client = clients.find(client => client.authservice!.host!.exposeHost === target.host)!;
      const previousSelector = old
        ? old.spec?.selector
        : pkg.status?.authserviceClients?.find(sso => sso.clientId === client.clientId)?.selector;
      if (previousSelector && !isDeepStrictEqual(previousSelector, service.spec?.selector))
        return req.Deny(
          `Withdraw the protected Package exposure before changing the selector for Service ${name}`,
        );
    } else if (!exposures.some(expose => expose.service === name)) continue;
    const peers = (target ? exposures : protectedExposures).filter(
      peer => peer.service && peer.service !== name,
    );
    if (!peers.length) continue;
    const services = await K8s(kind.Service).InNamespace(namespace).Get();
    for (const peer of peers) {
      const live = services.items.find(s => s.metadata?.name === peer.service);
      // A new protected Service must include its declared labels, even if the two creates race.
      if (!live && !protectedExposures.includes(peer)) continue;
      const peerSelector = live ? live.spec?.selector : peer.selector;
      if (
        service.spec?.type === "ExternalName" ||
        live?.spec?.type === "ExternalName" ||
        !service.spec?.selector ||
        !peerSelector ||
        selectorsOverlap(service.spec.selector, peerSelector)
      )
        return req.Deny(`Cannot isolate Service ${name} from ${peer.service}`);
    }
  }
  return req.Approve();
}
