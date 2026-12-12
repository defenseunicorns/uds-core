/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import yaml from "js-yaml";
import { describe, expect, it } from "vitest";

interface RbacRule {
  apiGroups?: string[];
  resources?: string[];
  verbs?: string[];
}

interface PeprValues {
  rbac?: RbacRule[];
}

const values = yaml.load(
  readFileSync(resolve(process.cwd(), "src/pepr/values.yaml"), "utf8"),
) as PeprValues;

function ruleFor(apiGroup: string, resource: string): RbacRule | undefined {
  return values.rbac?.find(
    rule => rule.apiGroups?.includes(apiGroup) && rule.resources?.includes(resource),
  );
}

describe("IDPS watcher RBAC", () => {
  it("can watch Falcosidekick PolicyReports", () => {
    expect(ruleFor("wgpolicyk8s.io", "policyreports")?.verbs).toEqual(
      expect.arrayContaining(["get", "list", "watch"]),
    );
  });

  it("can restart and watch Pods during recovery", () => {
    expect(ruleFor("", "pods")?.verbs).toEqual(
      expect.arrayContaining(["delete", "get", "list", "watch"]),
    );
  });

  it("can replace NetworkPolicies during quarantine and recovery", () => {
    expect(ruleFor("networking.k8s.io", "networkpolicies")?.verbs).toEqual(
      expect.arrayContaining(["create", "delete", "get", "list", "patch"]),
    );
  });

  it("can consume Package recovery annotations", () => {
    expect(ruleFor("uds.dev", "packages")?.verbs).toEqual(
      expect.arrayContaining(["get", "list", "patch", "watch"]),
    );
  });
});
