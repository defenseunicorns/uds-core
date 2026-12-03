/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

import { createHash } from "node:crypto";
import { Allow, Direction, RemoteProtocol, UDSPackage } from "../../crd";
import { getWaypointName, matchesLabels, shouldUseAmbientWaypoint } from "../istio/waypoint-utils";
import { getAuthserviceClients } from "../utils";
import { generateName } from "./generate";

type AllowTarget = { selector: Allow["selector"]; waypoint?: string; grantName?: string };

export function ingressAllowTargets(pkg: UDSPackage, rule: Allow): AllowTarget[] {
  const direct = { selector: rule.selector };
  if (rule.direction !== Direction.Ingress || !shouldUseAmbientWaypoint(pkg)) return [direct];

  const waypointTarget = (clientId: string): AllowTarget => {
    const waypoint = getWaypointName(clientId);
    const ruleName = generateName(rule);
    const identity = JSON.stringify([waypoint, ruleName]);
    // Keep distinct rule names after resource-name truncation.
    const hash = createHash("sha256").update(identity).digest("hex").slice(0, 16);
    const grantName = `grant-${hash}-${waypoint}-${ruleName}`;
    return { selector: { "istio.io/gateway-name": waypoint }, waypoint, grantName };
  };

  const selector = rule.selector ?? {};
  const clients = getAuthserviceClients(pkg);
  const legacy =
    rule.selector &&
    clients.find(
      client => !client.authservice && matchesLabels(selector, client.enableAuthserviceSelector!),
    );
  if (legacy) return [waypointTarget(legacy.clientId)];
  if (rule.remoteProtocol === RemoteProtocol.UDP) return [direct];

  // A waypoint grant applies to the whole Service, so the rule must cover every backend pod.
  const hosts = clients.filter(
    client => client.authservice && matchesLabels(client.enableAuthserviceSelector!, selector),
  );
  const waypoints = hosts.map(client => waypointTarget(client.clientId));
  // Broader rules can also select unprotected pods.
  return hosts.some(client => matchesLabels(selector, client.enableAuthserviceSelector!))
    ? waypoints
    : [direct, ...waypoints];
}
