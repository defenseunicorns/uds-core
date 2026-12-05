// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

function zarfTool(args, options = {}) {
  return execFileSync("uds", ["zarf", "tools", ...args], { encoding: "utf8", ...options });
}

test("the rendered Falco exemption preserves Pepr matching in JavaScript and Go", () => {
  const chart = zarfTool([
    "helm", "template", "falco", "src/falco/chart", "-s", "templates/uds-exemption.yaml",
  ]);
  const selector = ".spec.exemptions[0].matcher.name";
  const pattern = zarfTool(["yq", "-er", selector, "-"], { input: chart }).trim();

  const names = [
    "other",
    "falco-agent",
    "falco-falcosidekick-pod",
    "team-falco-agent",
    "team-falco-falcosidekick-pod",
    "falco-falcosidekick-falco-agent",
  ];
  const excluded = "falcosidekick-";
  for (let i = 0; i < excluded.length; i++) {
    const prefix = "falco-" + excluded.slice(0, i);
    names.push(prefix, prefix + "x-pod");
  }

  // yq uses Go's regexp package, so the regular lint task exercises both engines.
  const goMatches = JSON.parse(
    zarfTool(["yq", "-p=json", "-o=json", "map(test(strenv(FALCO_MATCHER)))", "-"], {
      env: { ...process.env, FALCO_MATCHER: pattern },
      input: JSON.stringify(names),
    }),
  );
  const pepr = /falco-(?!falcosidekick-).*/;
  const candidate = new RegExp(pattern);
  names.forEach((name, i) => {
    assert.equal(candidate.test(name), pepr.test(name), `JavaScript: ${name}`);
    assert.equal(goMatches[i], pepr.test(name), `Go: ${name}`);
  });
});
