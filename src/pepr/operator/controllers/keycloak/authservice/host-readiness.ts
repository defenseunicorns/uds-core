/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { K8s } from "pepr";
import { IstioVirtualService } from "../../../crd";

/** Package readiness reflects reconciliation, independently of proxy propagation. */
export async function publishHostRoute(route: IstioVirtualService): Promise<void> {
  await K8s(IstioVirtualService).Apply(route, { force: true });
}

/** Confirm API withdrawal. Proxy propagation is independent of reconciliation. */
export async function waitForHostRouteRetirement(
  routes: IstioVirtualService[],
  packageUid: string,
): Promise<void> {
  for (const namespace of new Set(routes.map(r => r.metadata?.namespace).filter(Boolean))) {
    const current = (await K8s(IstioVirtualService).InNamespace(namespace!).Get()).items;
    for (const route of routes.filter(r => r.metadata?.namespace === namespace)) {
      const hosts = route.spec?.hosts ?? [];
      if (
        current.some(
          r =>
            r.spec?.hosts?.some(host => hosts.includes(host)) &&
            r.spec.http?.some(http => http.name?.startsWith(`uds-host-auth-${packageUid}-`)),
        )
      ) {
        throw new Error("Waiting for protected routes to be withdrawn from the API");
      }
    }
  }
}
