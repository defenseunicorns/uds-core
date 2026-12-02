/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { describe, expect, it } from "vitest";
import { Allow, Direction, Expose, RemoteGenerated, UDSPackage } from "../../../crd";
import { nativeInternalSources, resolveNativeInternalSources } from "./host-internal-sources";

const expose: Expose = { host: "app", port: 80, targetPort: 8080, selector: { app: "protected" } };
const grant: Allow = { direction: Direction.Ingress, selector: { app: "protected" }, port: 8080 };
const fixture = (allow: Allow[]): UDSPackage => ({
  metadata: { namespace: "application" },
  spec: {
    network: { expose: [expose], allow },
    sso: [{ name: "Browser", clientId: "browser", authservice: { exposeHost: "app" } }],
  },
});

describe("native internal mesh grants", () => {
  it.each(["*", "runner*", "*/sa/worker", " worker "])(
    "does not broaden invalid account %s",
    remoteServiceAccount => {
      const pkg = fixture([
        {
          ...grant,
          remoteNamespace: "clients",
          remoteSelector: { app: "runner" },
          remoteServiceAccount,
        },
      ]);
      expect(nativeInternalSources(pkg, expose)).toEqual([]);
    },
  );
  it("does not widen a remote pod selector into a namespace principal", () => {
    const pkg = fixture([
      { ...grant, remoteNamespace: "clients", remoteSelector: { app: "runner" } },
    ]);
    expect(nativeInternalSources(pkg, expose)).toEqual([]);
  });

  it.each([undefined, "clients"])(
    "binds a selector to its explicit service account in %s",
    remoteNamespace => {
      const pkg = fixture([
        {
          ...grant,
          remoteNamespace,
          remoteSelector: { app: "runner" },
          remoteServiceAccount: "runner",
        },
      ]);
      expect(nativeInternalSources(pkg, expose)).toEqual([
        `cluster.local/ns/${remoteNamespace ?? "application"}/sa/runner`,
      ]);
    },
  );

  it.each(["*", ""])(
    "does not invent an exact identity for wildcard namespace %s",
    remoteNamespace => {
      const pkg = fixture([{ ...grant, remoteNamespace, remoteServiceAccount: "runner" }]);
      expect(nativeInternalSources(pkg, expose)).toEqual([]);
    },
  );

  it("keeps intentional namespace-wide and generated same-namespace grants", () => {
    const pkg = fixture([
      { ...grant, remoteNamespace: "clients" },
      { ...grant, remoteGenerated: RemoteGenerated.IntraNamespace },
    ]);
    expect(nativeInternalSources(pkg, expose)).toEqual([
      "cluster.local/ns/clients/sa/*",
      "cluster.local/ns/application/sa/*",
    ]);
  });

  it("uses the app target port and destination selector rather than the Service port", () => {
    const pkg = fixture([
      { ...grant, remoteNamespace: "wrong-port", port: 80 },
      { ...grant, remoteNamespace: "other-workload", selector: { app: "other" } },
      { ...grant, remoteNamespace: "allowed", remoteServiceAccount: "worker" },
    ]);
    expect(nativeInternalSources(pkg, expose)).toEqual(["cluster.local/ns/allowed/sa/worker"]);
  });

  it("captures destination scope before Ambient changes the NetworkPolicy selector", () => {
    const other: Allow = { ...grant, selector: { app: "other" }, remoteNamespace: "other" };
    const pkg = fixture([other]);
    const captured = resolveNativeInternalSources(pkg);
    other.selector = { "gateway.networking.k8s.io/gateway-name": "shared" };
    expect(captured.get("app")).toEqual([]);
  });
});
