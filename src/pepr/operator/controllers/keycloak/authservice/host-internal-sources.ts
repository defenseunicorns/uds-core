/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { Direction, Expose, RemoteGenerated, RemoteProtocol, UDSPackage } from "../../../crd";
import { selectorsOverlap } from "../../../crd/validators/host-authentication";

/** Explicit mesh ingress rules still require a native exception and the application's credential. */
export function nativeInternalSources(pkg: UDSPackage, expose: Expose): string[] {
  const port = expose.targetPort ?? expose.port!;
  return [
    ...new Set(
      (pkg.spec?.network?.allow ?? []).flatMap(rule => {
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
