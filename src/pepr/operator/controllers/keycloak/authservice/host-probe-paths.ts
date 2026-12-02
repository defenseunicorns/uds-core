/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

export const probePrefix = "/.well-known/uds-host-auth/";
export const routeProbePrefix = "/.well-known/uds-host-route/";

export function probePath(routeName: string): string {
  return `${probePrefix}${routeName}`;
}

export function isHostProbePath(path: string): boolean {
  return [probePrefix, routeProbePrefix].some(prefix => path.startsWith(prefix));
}
