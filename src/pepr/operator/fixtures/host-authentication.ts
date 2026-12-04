/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { UDSPackage } from "../crd";
import { Mode } from "../crd/generated/package-v1alpha1";

export function hostPackage(mode = Mode.Ambient): UDSPackage {
  return {
    metadata: { name: "app", namespace: "app", uid: "pkg", generation: 1 },
    spec: {
      network: {
        serviceMesh: { mode },
        expose: [{ host: "app", service: "web", port: 80, selector: { app: "web" } }],
      },
      sso: [{ name: "browser", clientId: "browser", authservice: { host: { exposeHost: "app" } } }],
    },
  };
}
