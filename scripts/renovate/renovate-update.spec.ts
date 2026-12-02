// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import JSON5 from "json5";
import * as semver from "semver";
import * as yaml from "yaml";
import { expect, it } from "vitest";
import { discover } from "./discover-versions";
import { appendConstraints, parseFamilies } from "./shared-releases";

// Real Renovate extraction/lookup against a controlled registry, not publisher responses.
// The local platform proposes updates but cannot write branches or updated files.
it.runIf(process.env.RENOVATE_VALIDATE_CONFIG === "true")(
  "Renovate proposes an unsuffixed Helm tag for the selected distroless publisher release",
  async () => {
    const root = resolve(__dirname, "../..");
    const file = "src/prometheus-stack/values/upstream/kube-prometheus-stack.yaml";
    const repository = "quay.io/prometheus/node-exporter";
    const config = JSON.parse(await readFile(join(root, "renovate.json"), "utf8"));
    const extractionRule = config.packageRules.find(
      (rule: { extractVersion?: string; matchPackageNames?: string[] }) =>
        rule.extractVersion && rule.matchPackageNames?.includes(repository),
    );
    expect(extractionRule).toBeDefined();
    const family = parseFamilies(await readFile(join(root, "app-families.yaml"), "utf8")).find(
      family => family.name === "node-exporter",
    )!;
    const contents: Record<string, string> = {};
    for (const source of family.sourceFiles)
      contents[source] = await readFile(join(root, source), "utf8");
    const current = yaml.parse(contents[file])["prometheus-node-exporter"].image.tag as string;
    const next = `v${semver.inc(current, "patch")}`;
    const later = `v${semver.inc(next, "patch")}`;
    const tags = [current, next, later].map(tag => `${tag}-distroless`);
    const snapshot = await discover(
      [family],
      contents,
      { packageRules: [extractionRule] },
      {
        readPreset: async () => "{}",
        lookup: async dependency => {
          const versions =
            dependency.packageName === family.flavors.unicorn.images[0].repository
              ? [current, next]
              : [current, next, later];
          return versions.map(tag => ({
            tag: dependency.packageName === repository ? `${tag}-distroless` : tag,
            eligible: true,
          }));
        },
      },
      "a".repeat(40),
    );
    expect(snapshot.families[0].selectedRelease).toBe(semver.valid(next));

    const requests: string[] = [];
    const registry = createServer((request, response) => {
      requests.push(request.url!);
      response.setHeader("Content-Type", "application/json");
      if (request.url === "/v2/") response.end("{}");
      else if (request.url?.startsWith("/v2/prometheus/node-exporter/tags/list"))
        response.end(
          JSON.stringify({ name: "prometheus/node-exporter", tags: [...tags, "v9.9.9"] }),
        );
      else {
        response.writeHead(404);
        response.end("{}");
      }
    });
    await new Promise<void>(resolve => registry.listen(0, "0.0.0.0", resolve));
    const address = registry.address();
    if (!address || typeof address === "string") throw new Error("No fixture registry address");
    const directory = await mkdtemp(join(tmpdir(), "renovate-update-"));
    try {
      await mkdir(dirname(join(directory, file)), { recursive: true });
      await writeFile(join(directory, file), contents[file]);
      const generated = appendConstraints({ packageRules: [extractionRule] }, snapshot.families);
      const preset = JSON5.parse(
        await readFile(join(__dirname, "fixtures/uds-common-selection.json5"), "utf8"),
      );
      await writeFile(
        join(directory, "renovate.json"),
        JSON.stringify({
          enabledManagers: ["helm-values"],
          "helm-values": preset["helm-values"],
          packageRules: [
            { matchPackageNames: ["*"], enabled: false },
            ...generated.packageRules,
            {
              matchManagers: ["helm-values"],
              matchPackageNames: [repository],
              enabled: true,
              pinDigests: false,
              overridePackageName: `host.docker.internal:${address.port}/prometheus/node-exporter`,
            },
          ],
          hostRules: [{ matchHost: "host.docker.internal", insecureRegistry: true }],
        }),
      );
      const task = await readFile(join(root, "tasks/lint.yaml"), "utf8");
      const image = /RENOVATE_IMAGE=(\S+)/.exec(task)![1];
      const { stdout } = await promisify(execFile)(
        "docker",
        [
          "run",
          "--rm",
          "--user",
          `${process.getuid!()}:${process.getgid!()}`,
          "--env",
          "HOME=/tmp",
          "--add-host",
          "host.docker.internal:host-gateway",
          "--mount",
          `type=bind,source=${directory},target=/repo,readonly`,
          "--workdir",
          "/repo",
          "--env",
          "LOG_LEVEL=debug",
          "--env",
          "LOG_FORMAT=json",
          "--entrypoint",
          "renovate",
          image,
          "--platform=local",
          "--dry-run=lookup",
        ],
        { encoding: "utf8", timeout: 300_000, maxBuffer: 16 * 1024 * 1024 },
      );
      const logs = stdout
        .split("\n")
        .filter(line => line.startsWith("{"))
        .map(line => JSON.parse(line));
      const result = logs.find(log => log.msg === "packageFiles with updates");
      expect(result, stdout).toBeDefined();
      expect(result.config, stdout).toHaveProperty("helm-values");
      const dependency = result.config["helm-values"]
        .flatMap(
          (entry: { deps: { depName: string; currentValue: string; updates: object[] }[] }) =>
            entry.deps,
        )
        .find((dependency: { depName: string }) => dependency.depName === repository);
      expect(dependency, stdout).toMatchObject({
        currentValue: current,
        updates: [expect.objectContaining({ newValue: next })],
      });
      expect(requests.some(path => path.startsWith("/v2/prometheus/node-exporter/tags/list"))).toBe(
        true,
      );
      expect(await readFile(join(directory, file), "utf8")).toBe(contents[file]);
    } finally {
      registry.closeAllConnections();
      await new Promise<void>(resolve => registry.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  },
  420_000,
);
