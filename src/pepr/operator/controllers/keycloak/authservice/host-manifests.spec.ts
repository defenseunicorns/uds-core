/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { Mode } from "../../../crd/generated/package-v1alpha1";
import { expect, it } from "vitest";
import { hostManifests, hostWorkloadPolicyPrefix } from "./host-manifests";
import { IstioAuthorizationPolicy, UDSPackage } from "../../../crd";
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

// Evaluate the generated rule combinations against concrete traffic, including overlapping denials.
function denied(policy: IstioAuthorizationPolicy, attributes: Record<string, string | undefined>) {
  const matches = (values: string[], value: string | undefined) =>
    values.some(pattern =>
      pattern === "*"
        ? !!value
        : pattern.endsWith("*")
          ? value?.startsWith(pattern.slice(0, -1))
          : pattern.startsWith("*")
            ? value?.endsWith(pattern.slice(1))
            : pattern === value,
    );
  return policy.spec!.rules!.some(
    rule =>
      (!rule.from ||
        rule.from.some(
          ({ source }) =>
            (!source?.principals || matches(source.principals, attributes["source.principal"])) &&
            (!source?.notPrincipals ||
              !matches(source.notPrincipals, attributes["source.principal"])),
        )) &&
      (!rule.to ||
        rule.to.some(({ operation }) =>
          (
            [
              ["hosts", "notHosts"],
              ["ports", "notPorts"],
              ["paths", "notPaths"],
              ["methods", "notMethods"],
            ] as const
          ).every(([key, negative]) => {
            const values = operation?.[key];
            const notValues = operation?.[negative];
            return (
              (!values || matches(values, attributes[key])) &&
              (!notValues || !matches(notValues, attributes[key]))
            );
          }),
        )) &&
      (!rule.when ||
        rule.when.every(
          condition =>
            (!condition.values || matches(condition.values, attributes[condition.key])) &&
            (!condition.notValues || !matches(condition.notValues, attributes[condition.key])),
        )),
  );
}

it.each([Mode.Ambient, Mode.Sidecar])(
  "leaves internal access and monitoring to existing network controls in %s",
  mode => {
    const policy = hostManifests(makePackage(mode), expose, browser, "namespace-uid").filter(
      r => r.kind === "AuthorizationPolicy",
    )[1];
    // Host authentication adds no ALLOW rule and no token or public-path requirement for internal callers.
    expect(policy.spec.action).toBe("DENY");
    for (const principal of [
      PROMETHEUS_PRINCIPAL,
      "cluster.local/ns/app/sa/backend",
      "cluster.local/ns/peer/sa/worker",
    ]) {
      for (const path of ["/metrics", "/private-api", "/headers"]) {
        expect(
          denied(policy, {
            "source.principal": principal,
            hosts: "web.app.svc.cluster.local",
            ports: "80",
            paths: path,
          }),
        ).toBe(false);
      }
    }
    expect(
      denied(policy, {
        "source.principal": "cluster.local/ns/istio-tenant-gateway/sa/tenant-ingressgateway",
        hosts: "web.app.svc.cluster.local",
        ports: "80",
        paths: "/private-api",
      }),
    ).toBe(true);
  },
);

it.each(
  [Mode.Ambient, Mode.Sidecar].flatMap(mode =>
    [false, true].map(overlapping => ({ mode, overlapping })),
  ),
)(
  "still authenticates tenant requests to configured metrics in $mode (overlapping=$overlapping)",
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
    const authentication = manifests.filter(r => r.kind === "RequestAuthentication");
    const channelKey = `experimental.envoy.filters.http.lua[uds_native_${hostWorkloadPolicyPrefix(pkg, target, browser)}]`;
    const request = {
      "source.principal": "cluster.local/ns/istio-tenant-gateway/sa/tenant-ingressgateway",
      hosts: "app.uds.dev",
      ports: "80",
      paths: "/metrics",
      "request.auth.claims[iss]": authentication[0].spec.jwtRules![0].issuer,
      "request.auth.audiences": browser.clientId,
      "request.auth.presenter": browser.clientId,
      [channelKey]: "browser",
    };
    expect(denied(authorization[1], request)).toBe(false);
    expect(denied(authorization[1], { ...request, "request.auth.audiences": "wrong" })).toBe(true);
    expect(
      denied(authorization[1], {
        ...request,
        [channelKey]: "",
      }),
    ).toBe(true);
    const scrape = { ...request, "source.principal": PROMETHEUS_PRINCIPAL };
    expect(denied(authorization[1], scrape)).toBe(false);
    expect(denied(authorization[1], { ...scrape, paths: "/private-api" })).toBe(
      mode === Mode.Ambient,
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
  const actions = authorization.map(policy => policy.spec?.action);
  expect(actions).toEqual(["CUSTOM", "DENY"]);
  const expectedTarget =
    mode === Mode.Ambient
      ? { targetRefs: [{ name: "browser-waypoint" }] }
      : { selector: { matchLabels: expose.selector } };
  expect(authentication[0].spec).toMatchObject(expectedTarget);
  expect(logging.spec).toMatchObject(expectedTarget);
  expect(authorization[1].spec).toMatchObject(expectedTarget);
});

it.each([
  [Mode.Ambient, 8080, [{ mode: "SERVER" }]],
  [Mode.Sidecar, undefined, [{ mode: "SERVER" }]],
  [Mode.Sidecar, 8080, [{ mode: "SERVER" }]],
] as const)("builds %s filters with targetPort %s", (mode, targetPort, expectedMatch) => {
  const target = { ...expose, targetPort };
  const pkg = {
    metadata: { name: "app", namespace: "app", uid: "uid", generation: 1 },
    spec: { network: { expose: [target], serviceMesh: { mode } }, sso: [browser] },
  };
  const [, classifier, , workload, , ingressHost] = hostManifests(
    pkg,
    target,
    browser,
    "namespace-uid",
  );

  expect(classifier.spec?.phase).toBe("AUTHZ");
  expect(classifier.spec?.match).toEqual(expectedMatch);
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
    expect(denied(policy, { hosts: "app.uds.dev", [key]: "native" })).toBe(false);
    for (const value of [undefined, "browser", "spoofed"])
      expect(denied(policy, { hosts: "app.uds.dev", [key]: value })).toBe(true);
  }
});
