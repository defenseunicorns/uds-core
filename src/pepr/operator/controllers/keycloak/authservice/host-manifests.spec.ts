/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { Mode } from "../../../crd/generated/package-v1alpha1";
import { expect, it } from "vitest";
import { hostManifests } from "./host-manifests";
import { UDSPackage } from "../../../crd";
import { PROMETHEUS_PRINCIPAL } from "../../utils";

const expose = {
  host: "app",
  domain: "uds.dev",
  service: "web",
  port: 80,
  selector: { app: "web" },
};
const browser = {
  name: "browser",
  clientId: "browser",
  authservice: { host: { exposeHost: "app" } },
};
const makePackage = (mode: Mode) => ({
  metadata: { name: "app", namespace: "app", uid: "uid", generation: 1 },
  spec: { network: { expose: [expose], serviceMesh: { mode } }, sso: [browser] },
});

it.each([
  { mode: Mode.Ambient, overlapping: false },
  { mode: Mode.Ambient, overlapping: true },
  { mode: Mode.Sidecar, overlapping: true },
])(
  "keeps monitor denials scoped to Prometheus paths in $mode (overlapping=$overlapping)",
  ({ mode, overlapping }) => {
    const pkg: UDSPackage = makePackage(mode);
    const target = { ...expose, selector: { ...expose.selector, release: "blue" } };
    pkg.spec!.network!.expose = [target];
    pkg.spec!.monitor = [
      {
        selector: overlapping ? { ...expose.selector, metrics: "enabled" } : expose.selector,
        portName: "http",
        targetPort: 80,
      },
    ];
    const manifests = hostManifests(pkg, target, browser, "namespace-uid");
    const authorization = manifests.filter(r => r.kind === "AuthorizationPolicy");
    // Monitor grants remain separate from browser authentication.
    const workload = authorization[1].spec;
    expect(workload.action).toBe("DENY");
    const monitorRules = workload.rules!.filter(rule =>
      rule.from?.some(({ source }) => source?.principals?.includes(PROMETHEUS_PRINCIPAL)),
    );
    expect(monitorRules).toEqual(
      mode === Mode.Ambient
        ? [
            {
              from: [{ source: { principals: [PROMETHEUS_PRINCIPAL] } }],
              to: [{ operation: { ports: ["80"], notPaths: ["/metrics"] } }],
            },
          ]
        : [],
    );
  },
);

it.each([Mode.Ambient, Mode.Sidecar])(
  "keeps auth resources stable through description changes in %s",
  mode => {
    const pkg = makePackage(mode);
    const render = (target: typeof expose) => hostManifests(pkg, target, browser, "namespace-uid");
    const before = render(expose);
    pkg.metadata.generation++;
    const renamed = { ...expose, description: "renamed" };
    const after = render(renamed);
    for (const index of before.keys()) {
      expect(after[index].metadata.name).toBe(before[index].metadata.name);
      expect(after[index].metadata.labels?.["uds/generation"]).toBe("2");
      expect(after[index].spec).toEqual(before[index].spec);
    }
    const moved = render({ ...expose, port: 8080 });
    expect(moved[1].metadata.name).toBe(before[1].metadata.name);
    expect(moved[5].metadata.name).not.toBe(before[5].metadata.name);
  },
);

it.each([Mode.Ambient, Mode.Sidecar])("generates host authentication policies for %s", mode => {
  const manifests = hostManifests(makePackage(mode), expose, browser, "namespace-uid");
  const authentication = manifests.filter(r => r.kind === "RequestAuthentication");
  const authorization = manifests.filter(r => r.kind === "AuthorizationPolicy");

  const logging = manifests.find(r => r.kind === "Telemetry")!;
  expect(logging.spec).toMatchObject({
    accessLogging: [{ providers: [{ name: "uds-safe-request-logs" }] }],
  });
  expect(authentication[0].metadata.labels).toEqual({
    "uds/package": "app",
    "uds/generation": "1",
    "uds/for": "host-auth",
  });
  expect(authentication[0].spec.jwtRules).toHaveLength(1);
  expect(authentication[0].spec.jwtRules![0].audiences).toEqual([browser.clientId]);
  expect(authentication[0].spec.jwtRules![0].fromHeaders).toEqual([
    { name: "x-uds-authservice-token", prefix: "Bearer " },
  ]);
  const actions = authorization.map(policy => policy.spec?.action);
  expect(actions).toEqual(["CUSTOM", "DENY"]);
  const denial = authorization[1].spec;
  expect(denial.rules!.length).toBeGreaterThan(0);
  for (const rule of denial.rules!)
    expect(rule.from).toEqual([
      {
        source: { principals: ["cluster.local/ns/istio-tenant-gateway/sa/tenant-ingressgateway"] },
      },
    ]);
  const expectedTarget =
    mode === Mode.Ambient
      ? { targetRefs: [{ name: "browser-waypoint" }] }
      : { selector: { matchLabels: expose.selector } };
  expect(authentication[0].spec).toMatchObject(expectedTarget);
  expect(logging.spec).toMatchObject(expectedTarget);
  expect(authorization[1].spec).toMatchObject(expectedTarget);
});

it.each([
  [Mode.Ambient, 8080],
  [Mode.Sidecar, undefined],
  [Mode.Sidecar, 8080],
] as const)("builds %s filters with targetPort %s", (mode, targetPort) => {
  const target = { ...expose, targetPort };
  const pkg = makePackage(mode);
  pkg.spec.network.expose = [target];
  const [, classifier, , workload, , ingressHost] = hostManifests(
    pkg,
    target,
    browser,
    "namespace-uid",
  );

  expect(classifier.spec?.phase).toBe("AUTHZ");
  expect(classifier.spec?.match).toEqual([{ mode: "SERVER" }]);
  expect(classifier.spec.lua?.inlineCode).toContain(
    `destinationPort == "${mode === Mode.Sidecar ? (targetPort ?? 80) : 80}"`,
  );
  expect(ingressHost.metadata?.namespace).toBe("istio-tenant-gateway");
  expect(classifier.spec).toMatchObject(
    mode === Mode.Sidecar
      ? { selector: { matchLabels: target.selector } }
      : { targetRefs: workload.spec.targetRefs },
  );
});

it("keeps ingress Authservice decisions consistent across retained Package generations", () => {
  const pkg = makePackage(Mode.Sidecar);
  const previous = hostManifests(pkg, expose, browser, "namespace")[2];
  pkg.metadata.generation++;
  const updated = {
    ...browser,
    authservice: { host: { ...browser.authservice.host, forwardToken: true } },
  };
  const current = hostManifests(pkg, expose, updated, "namespace")[2];
  expect(current.metadata.name).not.toBe(previous.metadata.name);
  const key = current.spec.rules![0].when![0].key;
  expect(key).toBe("experimental.envoy.filters.http.lua[uds_native_app.uds.dev]");
  for (const policy of [previous, current]) {
    expect(policy.spec).toMatchObject({
      action: "CUSTOM",
      provider: { name: "authservice" },
      rules: [
        {
          to: [{ operation: { hosts: ["app.uds.dev", "app.uds.dev:*"] } }],
          when: [{ key, notValues: ["native"] }],
        },
      ],
    });
  }
});
