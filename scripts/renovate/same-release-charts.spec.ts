// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as yaml from "yaml";
import { discover, main } from "./discover-versions";
import {
  createPublisherSources,
  safeFailureDetails,
  type VersionSources,
} from "./publisher-sources";
import {
  appendConstraints,
  inventoryPins,
  parseFamilies,
  type Dependency,
} from "./shared-releases";

const root = resolve(__dirname, "../..");
const file = "src/app/zarf.yaml";
const helm = {
  datasource: "helm" as const,
  packageName: "controller",
  registryUrl: "https://charts.example.com",
  tagPattern: "^(?<version>\\d+\\.\\d+\\.\\d+)$",
};
const oci = {
  datasource: "docker" as const,
  packageName: "example.com/charts/controller",
  tagPattern: helm.tagPattern,
};
const family = {
  name: "app",
  sourceFiles: [file],
  appDependency: {
    datasource: "docker" as const,
    packageName: "example.com/app",
    tagPattern: "^v(?<version>\\d+\\.\\d+\\.\\d+)$",
  },
  flavors: {
    registry1: {
      images: [
        { repository: "registry.example.com/app", tagPattern: "^v(?<version>\\d+\\.\\d+\\.\\d+)$" },
      ],
    },
  },
  sameReleaseCharts: [helm, oci],
};
const contents = (version = "1.0.0") =>
  yaml.stringify({
    components: [
      {
        images: ["example.com/app:v1.0.0", "registry.example.com/app:v1.0.0"],
        charts: [
          { name: "controller", url: helm.registryUrl, version },
          { name: "oci-alias", url: `oci://${oci.packageName}`, version },
          { name: "independent", url: "https://charts.example.com", version: "99.0.0" },
          { name: "local", localPath: "chart", version: "88.0.0" },
        ],
      },
    ],
  });

const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

describe("same-release chart pins", () => {
  it("inventories HTTP and OCI chart versions by repository identity, not release alias or appVersion", () => {
    expect(inventoryPins(helm, file, contents())).toEqual([{ file, currentValue: "1.0.0" }]);
    expect(inventoryPins(oci, file, contents())).toEqual([{ file, currentValue: "1.0.0" }]);
    expect(
      inventoryPins({ ...helm, registryUrl: "https://other.example.com" }, file, contents()),
    ).toEqual([]);
  });

  it("does not confuse local, Git, or OCI chart aliases with HTTP Helm pins", () => {
    const data = yaml.parse(contents());
    data.components[0].charts[1].name = helm.packageName;
    data.components[0].charts.push(
      { name: helm.packageName, localPath: "chart", version: "1.0.0" },
      { name: helm.packageName, url: "https://example.com/controller.git", version: "1.0.0" },
    );
    expect(inventoryPins(helm, file, yaml.stringify(data))).toEqual([
      { file, currentValue: "1.0.0" },
    ]);
  });

  it("rejects same-name same-value Helm pins from different repositories in one file", () => {
    const data = yaml.parse(contents());
    data.components[0].charts.push({
      name: helm.packageName,
      url: "https://other.example.com",
      version: "1.0.0",
    });
    expect(() => inventoryPins(helm, file, yaml.stringify(data))).toThrow(/ambiguous/i);
  });

  it.each([
    {
      scenario: "an image publisher lags",
      lag: "registry.example.com/app",
      status: "current",
      selected: "1.0.0",
    },
    {
      scenario: "an HTTP Helm publisher lags",
      lag: helm.packageName,
      status: "current",
      selected: "1.0.0",
    },
    {
      scenario: "an OCI chart publisher lags",
      lag: oci.packageName,
      status: "current",
      selected: "1.0.0",
    },
    {
      scenario: "all required publishers are ready",
      lag: undefined,
      status: "update-available",
      selected: "1.1.0",
    },
  ])(
    "keeps same-release charts and images aligned when $scenario",
    async ({ lag, status, selected }) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const snapshot = await discover(
        [family],
        { [file]: contents() },
        {},
        {
          readPreset: async () => "{}",
          lookup: async dependency =>
            (dependency.packageName === lag ? ["1.0.0"] : ["1.0.0", "1.1.0"]).map(version => ({
              tag: dependency.packageName.endsWith("/app") ? `v${version}` : version,
              eligible: true,
            })),
        },
        "a".repeat(40),
      );
      expect(snapshot.families[0]).toMatchObject({ status, selectedRelease: selected });
      expect(
        snapshot.families[0].dependencies.filter(
          dependency => dependency.flavor === "same-release-chart",
        ),
      ).toHaveLength(2);
      const rules = appendConstraints({}, snapshot.families).packageRules;
      const pattern = selected.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
      expect(rules).toContainEqual(
        expect.objectContaining({
          matchDatasources: ["helm"],
          matchPackageNames: [helm.packageName],
          allowedVersions: `/^${pattern}$/`,
        }),
      );
      expect(rules).toContainEqual(
        expect.objectContaining({
          matchDatasources: ["docker"],
          matchPackageNames: [oci.packageName],
          allowedVersions: `/^${pattern}$/`,
        }),
      );
      expect(rules).toHaveLength(4);
    },
  );

  it("blocks downgrading a chart and honors Helm-specific restrictions", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const sources: VersionSources = {
      readPreset: async () => "{}",
      lookup: async dependency =>
        ["1.0.0", "1.1.0"].map(version => ({
          tag: dependency.packageName.endsWith("/app") ? `v${version}` : version,
          eligible: true,
        })),
    };
    const downgrade = await discover(
      [family],
      { [file]: contents("1.2.0") },
      {},
      sources,
      "a".repeat(40),
    );
    expect(downgrade.families[0].status).toBe("downgrade-blocked");
    expect(
      downgrade.families[0].targets
        .filter(
          target =>
            target.packageName === helm.packageName || target.packageName === oci.packageName,
        )
        .map(target => target.tag),
    ).toEqual(["1.2.0", "1.2.0"]);
    const held = await discover(
      [family],
      { [file]: contents() },
      { packageRules: [{ matchDatasources: ["helm"], allowedVersions: "<1.1" }] },
      sources,
      "a".repeat(40),
    );
    expect(held.families[0].selectedRelease).toBe("1.0.0");
  });

  it.each([false, true])(
    "isolates chart lookups and targets across repositories (shared upgrade: %s)",
    async sharedUpgrade => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const otherFile = "src/app/common/zarf.yaml";
      const other = {
        ...helm,
        registryUrl: "https://other.example.com",
        tagPattern: "^v(?<version>\\d+\\.\\d+\\.\\d+)$",
      };
      const lookup = vi.fn(async (dependency: Dependency) => {
        const otherRepository = dependency.registryUrl === other.registryUrl;
        const versions = otherRepository && !sharedUpgrade ? ["1.0.0"] : ["1.0.0", "1.1.0"];
        return versions.map(version => ({
          tag: dependency.packageName.endsWith("/app") || otherRepository ? `v${version}` : version,
          eligible: true,
        }));
      });
      const snapshot = await discover(
        [{ ...family, sourceFiles: [file, otherFile], sameReleaseCharts: [helm, other] }],
        {
          [file]: contents(),
          [otherFile]: yaml.stringify({
            components: [
              { charts: [{ name: other.packageName, url: other.registryUrl, version: "v1.0.0" }] },
            ],
          }),
        },
        {},
        { readPreset: async () => "{}", lookup },
        "a".repeat(40),
      );
      expect(snapshot.families[0].selectedRelease).toBe(sharedUpgrade ? "1.1.0" : "1.0.0");
      expect(
        snapshot.families[0].targets.find(target => target.registryUrl === other.registryUrl)?.tag,
      ).toBe(sharedUpgrade ? "v1.1.0" : "v1.0.0");
      expect(
        lookup.mock.calls.filter(([dependency]) => dependency.datasource === "helm"),
      ).toHaveLength(2);
    },
  );

  it("writes chart lookup diagnostics without changing config", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const directory = await mkdtemp(join(tmpdir(), "shared-charts-"));
    directories.push(directory);
    execFileSync("git", ["clone", "--quiet", "--shared", "--no-checkout", root, directory], {
      timeout: 5_000,
    });
    await mkdir(join(directory, "src/app"), { recursive: true });
    await writeFile(join(directory, file), contents());
    await writeFile(join(directory, "app-families.yaml"), yaml.stringify({ families: [family] }));
    const original = '{"packageRules":[]}';
    await writeFile(join(directory, "renovate.json"), original);
    const report = join(directory, "report.json");
    const code = await main(
      ["--report", report, "--write-config"],
      {
        readPreset: async () => "{}",
        lookup: async dependency => {
          if (dependency.datasource === "helm") throw new Error("publisher unavailable");
          return [
            { tag: dependency.packageName.endsWith("/app") ? "v1.0.0" : "1.0.0", eligible: true },
          ];
        },
      },
      directory,
    );
    expect(code).toBe(2);
    expect(JSON.parse(await readFile(report, "utf8")).families[0].status).toBe("lookup-failed");
    expect(await readFile(join(directory, "renovate.json"), "utf8")).toBe(original);
  });

  it("declares only the explicitly same-release repository charts", async () => {
    const families = parseFamilies(await readFile(join(root, "app-families.yaml"), "utf8"));
    expect(
      families
        .find(family => family.name === "istio")
        ?.sameReleaseCharts?.map(chart => chart.packageName),
    ).toEqual(["base", "istiod", "cni", "ztunnel", "gateway"]);
    expect(
      families
        .find(family => family.name === "envoy-gateway")
        ?.sameReleaseCharts?.map(chart => chart.packageName),
    ).toEqual(["docker.io/envoyproxy/gateway-helm"]);
    expect(families.find(family => family.name === "vector")?.sameReleaseCharts).toBeUndefined();
  });

  it("rejects the ambiguous family charts key instead of silently dropping constraints", () => {
    const { sameReleaseCharts, ...withoutLinkedCharts } = family;
    expect(() =>
      parseFamilies(
        yaml.stringify({ families: [{ ...withoutLinkedCharts, charts: sameReleaseCharts }] }),
      ),
    ).toThrow(/sameReleaseCharts/);
  });

  it("validates chart publisher identities and requires repository URLs for HTTP Helm charts", () => {
    expect(parseFamilies(yaml.stringify({ families: [family] }))).toEqual([family]);
    expect(() =>
      parseFamilies(
        yaml.stringify({
          families: [{ ...family, sameReleaseCharts: [{ ...helm, registryUrl: undefined }] }],
        }),
      ),
    ).toThrow(/registry|repository/i);
    expect(() =>
      parseFamilies(
        yaml.stringify({
          families: [
            {
              ...family,
              sameReleaseCharts: [
                { ...helm, registryUrl: "https://user:secret@charts.example.com" },
              ],
            },
          ],
        }),
      ),
    ).toThrow(/registry|repository/i);
  });
});

describe("public Helm index adapter", () => {
  it("reads raw chart versions and dates, caches indexes per repository, and ignores appVersion", async () => {
    const request = vi.fn(
      async (url: string) =>
        new Response(
          yaml.stringify({
            apiVersion: "v1",
            entries: {
              controller: [
                {
                  version: url.includes("other") ? "2.0.0" : "1.1.0",
                  appVersion: "99.0.0",
                  created: "2020-01-01T00:00:00Z",
                },
              ],
              base: [{ version: "1.0.0", created: "2020-02-01T00:00:00Z" }],
            },
          }),
        ),
    );
    vi.stubGlobal("fetch", request);
    const sources = createPublisherSources();
    expect(await sources.lookup(helm)).toEqual([
      { tag: "1.1.0", eligible: true, releaseTimestamp: "2020-01-01T00:00:00Z" },
    ]);
    expect(await sources.lookup({ ...helm, packageName: "base" })).toEqual([
      { tag: "1.0.0", eligible: true, releaseTimestamp: "2020-02-01T00:00:00Z" },
    ]);
    expect(await sources.lookup({ ...helm, registryUrl: "https://other.example.com" })).toEqual([
      { tag: "2.0.0", eligible: true, releaseTimestamp: "2020-01-01T00:00:00Z" },
    ]);
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      "https://charts.example.com/index.yaml",
      "https://other.example.com/index.yaml",
    ]);
  });

  it.each([
    "not: [valid",
    yaml.stringify({ apiVersion: "v1", entries: { controller: [{ created: "2020-01-01" }] } }),
    yaml.stringify({
      apiVersion: "v1",
      entries: { controller: [{ version: "1.0.0", created: "invalid-date" }] },
    }),
  ])("rejects incomplete or invalid index data", async body => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body)),
    );
    await expect(createPublisherSources().lookup(helm)).rejects.toThrow(/publisher lookup failed/i);
  });

  it("caches failed index reads without exposing response bodies", async () => {
    const request = vi.fn(async () => new Response("SECRET_RESPONSE", { status: 403 }));
    vi.stubGlobal("fetch", request);
    const sources = createPublisherSources();
    for (const packageName of ["controller", "base"]) {
      try {
        await sources.lookup({ ...helm, packageName });
        expect.unreachable("Expected index lookup to fail");
      } catch (error) {
        expect(String(error)).not.toContain("SECRET_RESPONSE");
        expect(safeFailureDetails(error)).toBe("http=403");
      }
    }
    expect(request).toHaveBeenCalledTimes(1);
  });
});
