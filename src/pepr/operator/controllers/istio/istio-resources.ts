/**
 * Copyright 2024-2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

import { K8s } from "pepr";
import { createHash } from "node:crypto";

import { createHash } from "crypto";
import { Component, setupLogger } from "../../../logger";
import { IstioServiceEntry, IstioSidecar, IstioVirtualService, UDSPackage } from "../../crd";
import { ExposeProtocol } from "../../crd/generated/package-v1alpha1";
import { waitForHostRouteRetirement } from "../keycloak/authservice/host-routes";
import { hostAuthRouteName } from "../keycloak/authservice/host-manifests";
import { getFqdn } from "../domain-utils";
import { deleteResourceIfUnchanged, getOwnerRef, purgeOrphans, sanitizeResourceName } from "../utils";
import { generateIngressServiceEntry } from "./service-entry";
import { generateIngressVirtualService } from "./virtual-service";

// Central Ambient egress identifiers:
// - ambientEgressNamespace: namespace where shared Ambient egress resources live
// - sharedEgressPkgId: label value used to group and purge UDS-managed Ambient
//   egress resources by generation during reconciliation
export const ambientEgressNamespace = "istio-egress-ambient";
export const sharedEgressPkgId = "shared-ambient-egress-resource";

// configure subproject logger
export const log = setupLogger(Component.OPERATOR_ISTIO);

/**
 * Creates a VirtualService and ServiceEntry for each exposed service in the package
 * and creates or merges Istio resources for allowing egress traffic to external services
 *
 * @param pkg
 * @param namespace
 */
export async function istioResources(pkg: UDSPackage, namespace: string) {
  const pkgName = pkg.metadata!.name!;
  const generation = (pkg.metadata?.generation ?? 0).toString();
  const ownerRefs = getOwnerRef(pkg);

  // Get the list of exposed services
  const exposeList = (pkg.spec?.network?.expose ?? []).filter(
    expose => expose.protocol !== ExposeProtocol.UDP,
  );

  // Create a Set of processed hosts (to maintain uniqueness)
  const hosts = new Set<string>();

  const existingRoutes = (
    await K8s(IstioVirtualService).InNamespace(namespace).WithLabel("uds/package", pkgName).Get()
  ).items;
  const previousProtectedRoutes = existingRoutes.filter(
    route => route.metadata?.labels?.["uds/for"] === "host-auth",
  );
  const retiredRouteNames = new Set<string>();

  // Track which ServiceEntries we've created
  const serviceEntryNames: Map<string, boolean> = new Map();

  // Iterate over each exposed service
  for (const expose of exposeList) {
    // Generate a VirtualService for this `expose` entry
    const vsPayload = generateIngressVirtualService(
      expose,
      namespace,
      pkgName,
      generation,
      ownerRefs,
    );

    const protectingClient = pkg.spec?.sso?.find(
      s => s.authservice?.host?.exposeHost === expose.host,
    );
    const catchalls = existingRoutes
      .filter(
        route =>
          route.metadata?.ownerReferences?.some(owner => owner.uid === pkg.metadata!.uid) &&
          route.spec?.hosts?.length === 1 &&
          route.spec.hosts[0] === getFqdn(expose) &&
          route.spec.gateways?.length === 1 &&
          route.spec.gateways[0] === "istio-tenant-gateway/tenant-gateway" &&
          route.spec.http?.some(http => !http.match?.length),
      )
      .sort((a, b) => a.metadata!.name!.localeCompare(b.metadata!.name!));
    if (
      protectingClient ||
      catchalls.some(route => route.metadata?.labels?.["uds/for"] === "host-auth")
    ) {
      const hostId = createHash("sha256").update(getFqdn(expose)).digest("hex").slice(0, 12);
      // Reuse existing routes during opt-in and opt-out. New protected hosts have stable names.
      vsPayload.metadata!.name =
        catchalls[0]?.metadata?.name ?? `host-auth-${pkg.metadata!.uid}-${hostId}`;
      if (catchalls.length > 1) {
        // Withdraw duplicate routes from the API while keeping their guards installed.
        // A retry after interruption can publish one protected catch-all.
        for (const route of catchalls) await deleteResourceIfUnchanged(route);
        const remaining = (await K8s(IstioVirtualService).InNamespace(namespace).Get()).items;
        if (
          remaining.some(route =>
            catchalls.some(old => old.metadata?.name === route.metadata?.name),
          )
        )
          throw new Error(`Waiting for duplicate protected routes on ${getFqdn(expose)} to retire`);
        await waitForHostRouteRetirement(catchalls, pkg.metadata!.uid!);
        for (const route of catchalls) retiredRouteNames.add(route.metadata!.name!);
      }
    }
    if (protectingClient) {
      vsPayload.metadata!.labels!["uds/for"] = "host-auth";
      vsPayload.spec!.http![0].name = hostAuthRouteName(pkg, expose, protectingClient);
    }
    log.debug(vsPayload, `Applying VirtualService ${vsPayload.metadata?.name}`);

    if (
      !protectingClient &&
      previousProtectedRoutes.some(route => route.metadata?.name === vsPayload.metadata?.name)
    ) {
      vsPayload.spec!.http![0].name = `uds-host-retired-${pkg.metadata!.uid}-${generation}-${exposeList.indexOf(expose)}`;
    }

    // Apply the VirtualService and force overwrite any existing policy
    await K8s(IstioVirtualService).Apply(vsPayload, { force: true });
    if (!protectingClient) {
      await waitForHostRouteRetirement(
        previousProtectedRoutes.filter(route => route.metadata?.name === vsPayload.metadata?.name),
        pkg.metadata!.uid!,
      );
    }

    vsPayload.spec!.hosts!.forEach(h => hosts.add(h));

    // Generate a ServiceEntry for this `expose` entry
    const sePayload = generateIngressServiceEntry(
      expose,
      namespace,
      pkgName,
      generation,
      ownerRefs,
    );

    // If we have already made a ServiceEntry with this name, skip (i.e. if advancedHTTP was used)
    if (serviceEntryNames.get(sePayload.metadata!.name!)) {
      continue;
    }

    log.debug(sePayload, `Applying ServiceEntry ${sePayload.metadata?.name}`);

    // Apply the ServiceEntry and force overwrite any existing policy
    await K8s(IstioServiceEntry).Apply(sePayload, { force: true });

    serviceEntryNames.set(sePayload.metadata!.name!, true);
  }

  // Purge any orphaned resources
  await purgeOrphans(generation, namespace, pkgName, IstioVirtualService, log);
  // A conflicted or terminating route can survive deletion. Keep its policies until it is gone.
  const routes = await K8s(IstioVirtualService)
    .InNamespace(namespace)
    .WithLabel("uds/package", pkgName)
    .WithLabel("uds/for", "host-auth")
    .Get();
  if (
    routes.items.some(
      route =>
        route.metadata?.deletionTimestamp ||
        route.metadata?.labels?.["uds/generation"] !== generation,
    )
  ) {
    throw new Error(
      `Waiting for protected VirtualServices to match ${namespace}/${pkgName} generation ${generation}`,
    );
  }
  await waitForHostRouteRetirement(
    previousProtectedRoutes.filter(
      route =>
        !retiredRouteNames.has(route.metadata!.name!) &&
        !routes.items.some(current => current.metadata?.name === route.metadata?.name),
    ),
    pkg.metadata!.uid!,
  );
  await purgeOrphans(generation, namespace, pkgName, IstioServiceEntry, log); // for ingress and egress
  await purgeOrphans(generation, namespace, pkgName, IstioSidecar, log); // for egress only

  // Return the list of unique hostnames
  return [...hosts];
}

/**
 * Creates a ServiceEntry and Sidecar resource for egress traffic and reconciles
 * shared egress resources
 *
 * @param pkg
 * @param namespace
 */

// Get the shared annotation key for the package
export function getSharedAnnotationKey(pkgId: string) {
  return `uds.dev/user-${pkgId}`;
}

export function getAmbientEgressResourceName(kind: "se" | "ap", host: string): string {
  if (!host.startsWith("*.")) {
    return sanitizeResourceName(`ambient-${kind}-${host}`);
  }

  const hostHash = createHash("sha256").update(host.toLowerCase()).digest("hex").slice(0, 32);
  return `ambient-wildcard-${kind}-${hostHash}`;
}

// Get the unique package ID
export function getPackageId(pkg: UDSPackage) {
  return `${pkg.metadata?.name}-${pkg.metadata?.namespace}`;
}
