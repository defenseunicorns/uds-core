// Copyright 2026 Defense Unicorns
// SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial

import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as yaml from "yaml";
import { main } from "./discover-versions";
import { createPublisherSources, safeFailureDetails } from "./publisher-sources";

const docker = {
  datasource: "docker" as const,
  packageName: "example.com/stalled",
  tagPattern: "^v(?<version>\\d+\\.\\d+\\.\\d+)$",
};
const directories: string[] = [];
const children: number[] = [];
const servers: Server[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const pid of children.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

// The executables really spawn; only their publisher behavior is controlled.
async function installBlockingCommand(command: "gh" | "crane") {
  const directory = await mkdtemp(join(tmpdir(), "publisher-deadline-"));
  directories.push(directory);
  const pidFile = join(directory, "child.pid");
  const script = join(directory, "publisher.cjs");
  await writeFile(
    script,
    `
    if (process.argv.includes("example.com/healthy")) { console.log("v1.1.0"); process.exit(0); }
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
    require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    process.stderr.write("sensitive-test-marker");
  `,
  );
  await writeFile(
    join(directory, command),
    `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
    { mode: 0o700 },
  );
  vi.stubEnv("PATH", `${directory}${delimiter}${process.env.PATH}`);
  return pidFile;
}

async function waitForChild(pidFile: string) {
  await expect.poll(() => readFile(pidFile, "utf8"), { timeout: 5_000 }).toMatch(/^\d+$/);
  const pid = Number(await readFile(pidFile, "utf8"));
  children.push(pid);
  return pid;
}

async function expectChildStopped(pid: number) {
  await expect
    .poll(
      () => {
        try {
          process.kill(pid, 0);
          return false;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          return true;
        }
      },
      { timeout: 5_000 },
    )
    .toBe(true);
  children.splice(children.indexOf(pid), 1);
}

describe("publisher I/O deadlines", { timeout: 20_000 }, () => {
  it.each(["docker", "github-tags", "preset"] as const)(
    "cancels a real stalled %s subprocess and sanitizes the timeout",
    async kind => {
      const controller = new AbortController();
      const deadline = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
      const pidFile = await installBlockingCommand(kind === "docker" ? "crane" : "gh");
      const sources = createPublisherSources();
      const pending = (
        kind === "preset"
          ? sources.readPreset("github>example/presets//renovate.json5")
          : sources.lookup(kind === "docker" ? docker : { ...docker, datasource: "github-tags" })
      ).catch(error => error);
      const pid = await waitForChild(pidFile);
      expect(deadline).toHaveBeenCalledWith(120_000);
      controller.abort();
      const error = await pending;
      expect(error).toBeInstanceOf(Error);
      expect(safeFailureDetails(error)).toBe("timeout=120000ms");
      expect(String(error)).not.toContain("sensitive-test-marker");
      await expectChildStopped(pid);
    },
  );

  it("shares the GitHub deadline across tag and release requests", async () => {
    const controller = new AbortController();
    const deadline = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    const signals: AbortSignal[] = [];
    const sources = createPublisherSources(async (_command, args, signal) => {
      signals.push(signal);
      if (args.includes("graphql"))
        return JSON.stringify([
          {
            data: {
              repository: {
                refs: {
                  nodes: [{ name: "v1.0.0", target: {} }],
                  pageInfo: { hasNextPage: false },
                },
              },
            },
          },
        ]);
      return new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new Error("sensitive-test-marker")), {
          once: true,
        }),
      );
    });
    const pending = sources.lookup({ ...docker, datasource: "github-tags" }).catch(error => error);
    await expect.poll(() => signals.length).toBe(2);
    expect(signals[0]).toBe(signals[1]);
    expect(deadline).toHaveBeenCalledTimes(1);
    controller.abort();
    expect(safeFailureDetails(await pending)).toBe("timeout=120000ms");
  });

  it.each(["headers", "body"])(
    "aborts real stalled Helm %s reads and caches safe timeout diagnostics",
    async phase => {
      const controller = new AbortController();
      vi.spyOn(AbortSignal, "timeout")
        .mockReturnValueOnce(controller.signal)
        .mockImplementation(() => new AbortController().signal);
      let requests = 0;
      let closed = false;
      const server = createServer((_request, response) => {
        requests++;
        response.on("close", () => {
          closed = true;
        });
        if (phase === "body") {
          response.writeHead(200, { "Content-Type": "application/yaml" });
          response.write("apiVersion: v1\nentries:\n");
        }
      });
      servers.push(server);
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test HTTP address");
      // Direct source invocation permits a local HTTP fixture; manifests require public HTTPS.
      const helm = {
        datasource: "helm" as const,
        packageName: "controller",
        registryUrl: `http://127.0.0.1:${address.port}`,
        tagPattern: docker.tagPattern,
      };
      const sources = createPublisherSources();
      const pending = sources.lookup(helm).catch(error => error);
      await expect.poll(() => requests).toBe(1);
      controller.abort();
      expect(safeFailureDetails(await pending)).toBe("timeout=120000ms");
      await expect.poll(() => closed).toBe(true);
      const cached = await sources.lookup({ ...helm, packageName: "base" }).catch(error => error);
      expect(safeFailureDetails(cached)).toBe("timeout=120000ms");
      expect(requests).toBe(1);
    },
  );

  it("finishes a report after a timeout, inspects later families, and leaves config unchanged", async () => {
    const controllers: AbortController[] = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const controller = new AbortController();
      controllers.push(controller);
      return controller.signal;
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const pidFile = await installBlockingCommand("crane");
    const directory = await mkdtemp(join(tmpdir(), "discovery-timeout-"));
    directories.push(directory);
    execFileSync(
      "git",
      ["clone", "--quiet", "--shared", "--no-checkout", resolve(__dirname, "../.."), directory],
      { timeout: 5_000 },
    );
    await mkdir(join(directory, "src/app"), { recursive: true });
    await writeFile(
      join(directory, "src/app/zarf.yaml"),
      yaml.stringify({
        components: [{ images: ["example.com/stalled:v1.0.0", "example.com/healthy:v1.0.0"] }],
      }),
    );
    await writeFile(
      join(directory, "app-families.yaml"),
      yaml.stringify({
        families: ["stalled", "healthy"].map(name => ({
          name,
          sourceFiles: ["src/app/zarf.yaml"],
          appDependency: { ...docker, packageName: `example.com/${name}` },
          flavors: {},
        })),
      }),
    );
    const config = '{"packageRules":[]}';
    await writeFile(join(directory, "renovate.json"), config);
    const report = join(directory, "report.json");
    const pending = main(
      ["--report", report, "--write-config"],
      createPublisherSources(),
      directory,
    ).catch(error => error);
    const pid = await waitForChild(pidFile);
    expect(controllers).toHaveLength(1);
    controllers[0].abort();
    expect(await pending).toBe(2);
    const reportText = await readFile(report, "utf8");
    expect(
      JSON.parse(reportText).families.map((family: { status: string }) => family.status),
    ).toEqual(["lookup-failed", "update-available"]);
    expect(reportText).toContain("timeout=120000ms");
    expect(reportText).not.toContain("sensitive-test-marker");
    expect(await readFile(join(directory, "renovate.json"), "utf8")).toBe(config);
    const logs = vi.mocked(console.error).mock.calls.flat().join("\n");
    expect(logs).toContain("timeout=120000ms");
    expect(logs).toContain("healthy: update-available selected=1.1.0");
    expect(logs).not.toContain("sensitive-test-marker");
    await expectChildStopped(pid);
  });
});
