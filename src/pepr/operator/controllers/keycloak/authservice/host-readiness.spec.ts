/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { expect, it } from "vitest";
import { kind } from "pepr";
import { gatewayProbePort } from "./host-readiness";

const pod: kind.Pod = {
  spec: { containers: [{ name: "proxy", ports: [{ name: "https", containerPort: 8443 }] }] },
};

it.each([
  [{ port: 443 }, 443],
  [{ port: 443, targetPort: 443 }, 443],
  [{ port: 443, targetPort: 8443 }, 8443],
  [{ port: 443, targetPort: "https" }, 8443],
])("probes the HTTPS Service's pod port for %j", (port, expected) => {
  expect(gatewayProbePort({ spec: { ports: [port] } }, pod)).toBe(expected);
});

it.each([
  { ports: [] },
  { ports: [{ port: 80 }] },
  { ports: [{ port: 443, protocol: "UDP" }] },
  { ports: [{ port: 443, targetPort: "missing" }] },
])("fails closed when the HTTPS pod port cannot be resolved: %j", ({ ports }) => {
  expect(() => gatewayProbePort({ spec: { ports } }, pod)).toThrow(/HTTPS target port/);
});
