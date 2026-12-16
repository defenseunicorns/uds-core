/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { expect, it, vi } from "vitest";
import { Allow, Direction } from "../../crd";
import { Mode } from "../../crd/generated/package-v1alpha1";
import { computeMonitorExemptions, monitorWaypoints } from "../monitoring/monitor-exemptions";
import { hostPackage } from "../../fixtures/host-authentication";
import { generateAuthorizationPolicies } from "./authorizationPolicies";
import { networkPolicies } from "./policies";

vi.mock("pepr", async original => ({
  ...(await original<typeof import("pepr")>()),
  K8s: () => ({
    Apply: vi.fn(),
    InNamespace() {
      return this;
    },
    WithLabel() {
      return this;
    },
    Get: async () => ({ items: [] }),
  }),
}));
vi.mock("../utils", async original => ({
  ...(await original<typeof import("../utils")>()),
  purgeOrphans: vi.fn(),
}));

it.each([false, true])(
  "keeps pod and covered-waypoint grants distinct (long names=%s)",
  async long => {
    const pkg = hostPackage();
    const apps = ["blue", "green", "other"];
    pkg.spec!.network!.expose = apps.map(host => ({
      host,
      port: 80,
      selector: { app: host === "other" ? "other" : "web", version: host },
    }));
    pkg.spec!.sso = apps.map(name => ({
      name,
      clientId: name,
      authservice: { host: { exposeHost: name } },
    }));
    const monitor = {
      selector: { service: "ignored" },
      podSelector: { app: "web" },
      targetPort: 80,
      portName: "http",
    };
    expect(monitorWaypoints(pkg, monitor)).toEqual([undefined, "blue-waypoint", "green-waypoint"]);
    expect(
      monitorWaypoints(pkg, { ...monitor, podSelector: { app: "web", version: "blue" } }),
    ).toEqual(["blue-waypoint"]);
    const overlapping = { ...monitor, podSelector: { app: "web", metrics: "enabled" } };
    pkg.spec!.monitor = [overlapping];
    expect(monitorWaypoints(pkg, overlapping)).toEqual([
      undefined,
      "blue-waypoint",
      "green-waypoint",
    ]);
    expect(computeMonitorExemptions(pkg, { app: "web", version: "blue" }, true)).toEqual([
      { port: "80", path: "/metrics" },
    ]);
    expect(computeMonitorExemptions(pkg, { app: "other" }, true)).toEqual([]);
    expect(computeMonitorExemptions(pkg, { app: "web", version: "blue" })).toEqual([]);
    expect(computeMonitorExemptions(pkg, {})).toEqual([{ port: "80", path: "/metrics" }]);
    const inputs: Pick<Allow, "selector" | "remoteSelector" | "port">[] = [
      { selector: { app: "web" }, remoteSelector: { app: "runner" }, port: 80 },
      { selector: { version: "blue" }, remoteSelector: { role: "runner" }, port: 81 },
      { selector: { app: "web", tier: "admin" }, remoteSelector: { app: "admin" }, port: 82 },
    ];
    pkg.spec!.network!.allow = inputs.map((grant, i) => ({
      ...grant,
      direction: Direction.Ingress,
      remoteNamespace: "runners",
      description: long ? "runner".repeat(36) + ["first", "second", "third"][i] : undefined,
    }));
    const targets = [
      { app: "web" },
      { "istio.io/gateway-name": "blue-waypoint" },
      { "istio.io/gateway-name": "green-waypoint" },
      { version: "blue" },
      { "istio.io/gateway-name": "blue-waypoint" },
      { app: "web", tier: "admin" },
    ];
    for (const monitor of [false, true]) {
      pkg.spec!.monitor = monitor
        ? ["web", "other"].map(app => ({ selector: { app }, targetPort: 80, portName: "http" }))
        : [];
      const network = await networkPolicies(pkg, "app", Mode.Ambient);
      const grants = network.filter(
        p =>
          p.spec?.ingress?.[0]?.from?.[0]?.namespaceSelector?.matchLabels?.[
            "kubernetes.io/metadata.name"
          ] === "runners",
      );
      expect(grants.map(p => p.spec!.podSelector?.matchLabels)).toEqual(targets);
      expect(new Set(grants.map(p => p.metadata!.name)).size).toBe(6);
      expect(
        grants.map(p => [
          p.spec!.ingress![0].from![0].podSelector?.matchLabels,
          p.spec!.ingress![0].ports,
        ]),
      ).toEqual(
        [0, 0, 0, 1, 1, 2].map(i => {
          const rule = pkg.spec!.network!.allow![i];
          return [
            rule.remoteSelector,
            [
              { port: rule.port, protocol: "TCP" },
              { port: 15008, protocol: "TCP" },
            ],
          ];
        }),
      );
      const policies = await generateAuthorizationPolicies(pkg, "app", Mode.Ambient);
      const rules = policies.filter(p =>
        p.spec?.rules?.[0]?.from?.[0]?.source?.namespaces?.includes("runners"),
      );
      expect(rules.map(p => p.spec!.selector!.matchLabels)).toEqual(targets);
      expect(new Set(policies.map(p => p.metadata!.name)).size).toBe(policies.length);
      expect(rules.map(p => p.spec!.rules![0].to)).toEqual(
        [80, 80, 80, 81, 81, 82].map(port => [{ operation: { ports: [String(port)] } }]),
      );
      for (const [i, app] of apps.entries())
        expect(policies.map(p => p.spec)).toContainEqual({
          action: "ALLOW",
          selector: { matchLabels: pkg.spec!.network!.expose![i].selector },
          rules: [
            { from: [{ source: { principals: [`cluster.local/ns/app/sa/${app}-waypoint`] } }] },
          ],
        });
    }
  },
);

it("keeps Sidecar monitor paths restricted without legacy identity egress grants", async () => {
  const pkg = hostPackage(Mode.Sidecar);
  pkg.spec!.network!.expose![0].selector = { app: "web", version: "v1" };
  pkg.spec!.monitor = [
    { selector: { app: "web" }, targetPort: 8083, path: "/scrape", portName: "metrics" },
  ];
  const policies = await generateAuthorizationPolicies(pkg, "app", Mode.Sidecar);
  expect(
    policies.find(p => p.metadata!.name === "protect-app-monitor-8083-web")?.spec!.rules![0].to,
  ).toEqual([{ operation: { ports: ["8083"], paths: ["/scrape"] } }]);
  const network = await networkPolicies(pkg, "app", Mode.Sidecar);
  const destinations = network.flatMap(p =>
    (p.spec?.egress ?? []).flatMap(r =>
      (r.to ?? []).map(peer => peer.podSelector?.matchLabels?.["app.kubernetes.io/name"]),
    ),
  );
  expect(destinations).not.toContain("authservice");
  expect(destinations).not.toContain("keycloak");
});
