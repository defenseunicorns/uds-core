/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { Monitor, UDSPackage } from "../../crd";
import { To } from "../../crd/generated/istio/authorizationpolicy-v1";
import {
  getWaypointName,
  matchesLabels,
  selectorsOverlap,
  shouldUseAmbientWaypoint,
} from "../istio/waypoint-utils";
import { getAuthserviceClients } from "../utils";

export interface MonitorExemption {
  port: string;
  path: string;
}

export function computeMonitorExemptions(
  pkg: UDSPackage,
  selector: Record<string, string>,
  hostAuth = false,
): MonitorExemption[] {
  const matches = hostAuth ? selectorsOverlap : matchesLabels;
  return (pkg.spec?.monitor ?? [])
    .filter(m => matches(m.podSelector ?? m.selector, selector))
    .map(m => ({ port: String(m.targetPort), path: m.path || "/metrics" }));
}

export function monitorWaypoints(
  pkg: UDSPackage,
  monitor: Monitor,
  legacySelector = monitor.podSelector ?? monitor.selector,
): (string | undefined)[] {
  if (!shouldUseAmbientWaypoint(pkg)) return [undefined];
  const selector = monitor.podSelector ?? monitor.selector;
  const clients = getAuthserviceClients(pkg);
  const legacy = clients.find(
    sso => !sso.authservice && matchesLabels(legacySelector, sso.enableAuthserviceSelector!),
  );
  const hosts = clients.filter(
    sso => sso.authservice && selectorsOverlap(selector, sso.enableAuthserviceSelector!),
  );
  const waypoints = hosts.map(sso => getWaypointName(sso.clientId));
  if (legacy) return [getWaypointName(legacy.clientId), ...waypoints];
  // A monitor that also selects unprotected pods needs a direct grant.
  return hosts.some(sso => matchesLabels(selector, sso.enableAuthserviceSelector!))
    ? waypoints
    : [undefined, ...waypoints];
}

export function buildMonitorOperations(exemptions: MonitorExemption[]) {
  const pathsByPort = new Map<string, Set<string>>();
  for (const { port, path } of exemptions) {
    const paths = pathsByPort.get(port) ?? new Set<string>();
    paths.add(path);
    pathsByPort.set(port, paths);
  }
  const metrics: To[] = [];
  const nonMetrics: To[] = [];
  for (const [port, paths] of pathsByPort) {
    const endpoints = [...paths];
    metrics.push({ operation: { ports: [port], paths: endpoints } });
    nonMetrics.push({ operation: { ports: [port], notPaths: endpoints } });
  }
  if (pathsByPort.size) nonMetrics.push({ operation: { notPorts: [...pathsByPort.keys()] } });
  return { metrics, nonMetrics };
}
