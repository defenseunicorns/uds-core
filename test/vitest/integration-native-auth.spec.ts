/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { dump, loadAll } from "js-yaml";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vitest";
import { hostAuthenticationFixture } from "./helpers/host-authentication";
import { Kind } from "../../src/pepr/operator/crd/generated/package-v1alpha1";

test("matches policies for one protected Ambient pod", async ({ onTestFinished }) => {
  const fixture = hostAuthenticationFixture("ambient");
  const { ns, spec } = fixture;
  onTestFinished(async () => {
    await fixture.cleanup();
  }, 245000);
  spec.network.expose.splice(1);
  const selector = { app: "httpbin", version: "v1" };
  const monitor = { kind: Kind.PodMonitor, selector, portName: "http", targetPort: 80 };
  const packageSpec = { ...spec, monitor: [monitor] };
  await fixture.deploy(packageSpec);

  const owner = `uds/package=${ns}`;
  const [gateway, app] = await Promise.all([
    fixture.read("authorizationpolicies", owner, "istio-tenant-gateway"),
    fixture.read("authorizationpolicies,networkpolicies", owner),
  ]);
  const policies = [...gateway.items, ...app.items].map(({ apiVersion, kind, metadata, spec }) => {
    const { name, namespace } = metadata;
    return { apiVersion, kind, metadata: { name, namespace }, spec };
  });

  // Normalize generated names and their rule references together.
  let json = JSON.stringify(policies).replaceAll(ns, "host-auth-test");
  for (const { metadata } of policies) {
    const binding = metadata.name.match(
      /^(host-auth-[a-f0-9-]{36}-[a-f0-9]{16})-(browser|workload)$/,
    );
    if (!binding) continue;
    const alias = binding[2] === "browser" ? "host-auth-route" : "host-auth-binding";
    json = json.replaceAll(binding[1], alias);
  }
  const actual: unknown[] = JSON.parse(json);
  console.log(actual.map(policy => dump(policy)).join("---\n"));

  const expected = ["authorization-policies.yaml", "network-policies.yaml"].flatMap(file =>
    loadAll(readFileSync(resolve(__dirname, "fixtures/host-auth-ambient", file), "utf8")),
  );
  expect(actual).toHaveLength(expected.length);
  expect(actual).toEqual(expect.arrayContaining(expected));
}, 480000);
