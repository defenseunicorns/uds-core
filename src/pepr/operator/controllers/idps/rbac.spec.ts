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

  it("can watch VirtualServices for quarantine acknowledgments", () => {
    expect(ruleFor("networking.istio.io", "virtualservices")?.verbs).toEqual(
      expect.arrayContaining(["get", "list", "watch"]),
    );
  });
});
