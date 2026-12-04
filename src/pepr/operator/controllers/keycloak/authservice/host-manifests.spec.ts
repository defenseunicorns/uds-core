/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { expect, it } from "vitest";
import { Mode } from "../../../crd/generated/package-v1alpha1";
import { hostPackage } from "../../../fixtures/host-authentication";
import { PROMETHEUS_PRINCIPAL } from "../../utils";
import { getFqdn } from "../../domain-utils";
import { hostManifests } from "./host-manifests";

it.each([
  [Mode.Ambient, 8080],
  [Mode.Sidecar, undefined],
  [Mode.Sidecar, 8080],
] as const)("restricts overlapping monitors in %s (targetPort=%s)", (mode, targetPort) => {
  const pkg = hostPackage(mode);
  const expose = pkg.spec!.network!.expose![0];
  expose.targetPort = targetPort;
  expose.selector = { app: "web", release: "blue" };
  pkg.spec!.monitor = [
    { selector: { app: "web", metrics: "enabled" }, portName: "http", targetPort: 80 },
  ];
  const resources = hostManifests(pkg, expose, pkg.spec!.sso![0], "namespace");
  const denial = resources[3].spec;
  expect(resources[1].spec.lua?.inlineCode).toContain(
    `destinationPort == "${mode === Mode.Sidecar ? (targetPort ?? 80) : 80}"`,
  );
  expect(
    denial.rules!.filter(rule =>
      rule.from?.some(({ source }) => source?.principals?.includes(PROMETHEUS_PRINCIPAL)),
    ),
  ).toEqual(
    mode === Mode.Ambient
      ? [
          {
            from: [{ source: { principals: [PROMETHEUS_PRINCIPAL] } }],
            to: [{ operation: { ports: ["80"], notPaths: ["/metrics"] } }],
          },
        ]
      : [],
  );
});

it("retains the ingress Authservice decision key across generations", () => {
  const pkg = hostPackage(Mode.Sidecar);
  const expose = pkg.spec!.network!.expose![0];
  const browser = pkg.spec!.sso![0];
  const previous = hostManifests(pkg, expose, browser, "namespace")[2];
  pkg.metadata!.generation!++;
  browser.authservice!.host!.forwardToken = true;
  const current = hostManifests(pkg, expose, browser, "namespace")[2];
  expect(current.metadata.name).not.toBe(previous.metadata.name);
  const host = getFqdn(expose);
  for (const policy of [previous, current])
    expect(policy.spec).toMatchObject({
      action: "CUSTOM",
      provider: { name: "authservice" },
      rules: [
        {
          to: [{ operation: { hosts: [host, host + ":*"] } }],
          when: [
            {
              key: `experimental.envoy.filters.http.lua[uds_native_${host}]`,
              notValues: ["native"],
            },
          ],
        },
      ],
    });
});
