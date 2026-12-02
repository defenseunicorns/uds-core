/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { Direction, Expose, RemoteGenerated, RemoteProtocol, UDSPackage } from "../../../crd";
import { selectorsOverlap } from "../../../crd/validators/host-authentication";

export function resolveNativeInternalSources(pkg: UDSPackage): Map<string, string[]> {
  return new Map(
    (pkg.spec?.network?.expose ?? [])
      .filter(expose => pkg.spec?.sso?.some(s => s.authservice?.exposeHost === expose.host))
      .map(expose => [expose.host!, nativeInternalSources(pkg, expose)]),
  );
}

/** Explicit mesh ingress rules still require a native exception and the application's credential. */
export function nativeInternalSources(pkg: UDSPackage, expose: Expose): string[] {
  const port = expose.targetPort ?? expose.port!;
  return [
    ...new Set(
      (pkg.spec?.network?.allow ?? []).flatMap(rule => {
        if (rule.remoteNamespace === "" || rule.remoteNamespace === "*") return [];
        if (
          rule.remoteServiceAccount &&
          !/^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/.test(rule.remoteServiceAccount)
        )
          return [];
        // Mesh principals cannot express pod labels. Do not turn a selector into a namespace grant.
        if (Object.keys(rule.remoteSelector ?? {}).length && !rule.remoteServiceAccount) return [];
        if (
          rule.remoteProtocol === RemoteProtocol.UDP ||
          rule.direction !== Direction.Ingress ||
          !selectorsOverlap(rule.selector ?? {}, expose.selector!)
        )
          return [];
        if (
          (rule.port !== undefined || rule.ports?.length) &&
          ![rule.port, ...(rule.ports ?? [])].includes(port)
        )
          return [];
        if (
          rule.remoteCidr ||
          (rule.remoteGenerated && rule.remoteGenerated !== RemoteGenerated.IntraNamespace)
        )
          return [];
        const namespace =
          rule.remoteGenerated === RemoteGenerated.IntraNamespace
            ? pkg.metadata!.namespace!
            : rule.remoteNamespace ||
              (rule.remoteServiceAccount ||
              (rule.remoteNamespace === undefined && rule.remoteSelector !== undefined)
                ? pkg.metadata!.namespace!
                : undefined);
        if (!namespace || !/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(namespace)) return [];
        return [`cluster.local/ns/${namespace}/sa/${rule.remoteServiceAccount || "*"}`];
      }),
    ),
  ];
}
