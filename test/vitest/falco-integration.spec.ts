/**
 * Copyright 2025-2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

import * as net from "net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { closeForward, getForward } from "./helpers/forward";
import {
  DEFAULT_TEMP_POD_IMAGE,
  execAndWait,
  getAllLogsByLabelSelector,
  withTempPod,
} from "./helpers/k8s";
import { queryLoki } from "./helpers/loki";
import { pollUntilSuccess } from "./helpers/polling";

describe("Falco Integration e2e Tests", () => {
  let lokiRead: { server: net.Server; url: string };

  beforeAll(async () => {
    lokiRead = await getForward("loki-read", "loki", 3100);
  });

  afterAll(async () => {
    await closeForward(lokiRead.server);
  });

  /*
   * Test Falco detection of rule Search Private Keys or Passwords: see default rules: https://falco.org/docs/reference/rules/default-rules/
   * This test creates a temporary pod in kube-system and runs a command that simulates searching for private keys with a unique identifier
   * Then it checks that this event appears in Loki
   */
  test("Falco detects 'Search Private Keys or Passwords' event and logs appear in Loki", async () => {
    const randomString = Math.random().toString(36).substring(2, 10);

    await withTempPod(
      {
        name: `falco-test-${randomString}`,
        namespace: "kube-system", // Use kube-system to get around zarf mutations
        image: DEFAULT_TEMP_POD_IMAGE,
        command: ["sleep", "3600"],
      },
      async podName => {
        // Retrigger the event on each poll attempt so transient eBPF misses don't cause a timeout
        const falcoEvent = await pollUntilSuccess(
          async () => {
            await execAndWait(
              "kube-system",
              podName,
              ["find", `/tmp/test-${randomString}`, "-name", "id_rsa"],
              "main",
            );
            const queryResult = await queryLoki(
              lokiRead,
              `{rule="Search Private Keys or Passwords"} |= "test-${randomString}"`,
            );

            return queryResult.status === "success" && queryResult.data.result.length > 0
              ? queryResult
              : null;
          },
          result => result !== null,
          `Falco event with identifier "test-${randomString}" in Loki logs`,
          120000, // 2 minute timeout
          5000, // 5 seconds interval
        );

        expect(falcoEvent).toBeDefined();
        expect(falcoEvent!.status).toBe("success");
        expect(falcoEvent!.data.result.length).toBeGreaterThan(0);
      },
    );
  }, 150000); // 150s to cover pod creation + 120s poll

  test("Falco detects 'Write below etc' event and sends to Falco Sidekick", async () => {
    // Generate a random string to identify this test run
    const randomString = Math.random().toString(36).substring(2, 10);
    // Mount an emptyDir at /etc/testdir so UID 1000 (set by Pepr's RequireNonRootUser mutation)
    // can write there. /etc/passwd is root:root 644 and would silently fail as non-root,
    // never triggering open_write (which requires fd.num>=0).
    const etcTestDir = "/etc/testdir";
    const testFile = `falco-test-${randomString}`;

    // Use a temporary pod in kube-system to trigger the Falco event
    await withTempPod(
      {
        name: `falco-write-test-${randomString}`,
        namespace: "kube-system", // Use kube-system to get around zarf mutations
        image: DEFAULT_TEMP_POD_IMAGE,
        command: ["sleep", "3600"],
        volumes: [{ name: "etc-testdir", emptyDir: {} }],
        volumeMounts: [{ name: "etc-testdir", mountPath: etcTestDir }],
        podSecurityContext: { fsGroup: 1000 },
      },
      async podName => {
        // Retrigger the event on each poll attempt so transient eBPF misses don't cause a timeout
        const falcoSidekickEvent = await pollUntilSuccess(
          async () => {
            await execAndWait(
              "kube-system",
              podName,
              ["sh", "-c", `echo test >> ${etcTestDir}/${testFile}`],
              "main",
            );
            const falcoSidekickLogs = await getAllLogsByLabelSelector(
              "falco",
              "app.kubernetes.io/name=falcosidekick",
            );
            return falcoSidekickLogs.find(
              log =>
                log.includes('"rule":"Write below etc"') &&
                log.includes("File below /etc opened for writing") &&
                log.includes(`file=${etcTestDir}/${testFile}`),
            );
          },
          result => result !== undefined,
          `Falco event for write to ${etcTestDir}/${testFile} in falcosidekick logs`,
          120000, // 2 minute timeout
          5000, // 5 seconds max interval (fast-start exponential backoff)
        );

        expect(falcoSidekickEvent).toBeDefined();
      },
    );
  }, 150000); // 150s to cover pod creation + 120s poll

  test("Falco detects 'Read environment variables from /proc files' event and sends to Falco Sidekick", async () => {
    // Generate a random string to identify this test run
    const randomString = Math.random().toString(36).substring(2, 10);

    // Use a temporary pod in kube-system to trigger the Falco event
    await withTempPod(
      {
        name: `falco-proc-env-test-${randomString}`,
        namespace: "kube-system", // Use kube-system to get around zarf mutations
        image: DEFAULT_TEMP_POD_IMAGE,
        command: ["sleep", "3600"],
      },
      async podName => {
        // Retrigger the event on each poll attempt so transient eBPF misses don't cause a timeout
        const falcoSidekickEvent = await pollUntilSuccess(
          async () => {
            await execAndWait("kube-system", podName, ["sh", "-c", "cat /proc/1/environ"], "main");
            const falcoSidekickLogs = await getAllLogsByLabelSelector(
              "falco",
              "app.kubernetes.io/name=falcosidekick",
            );
            return falcoSidekickLogs.find(
              log =>
                log.includes('"rule":"Read environment variable from /proc files"') &&
                log.includes("Environment variables") &&
                log.includes("file=/proc/1/environ"),
            );
          },
          result => result !== undefined,
          "Falco event for reading /proc/1/environ in falcosidekick logs",
          120000, // 2 minute timeout
          5000, // 5 seconds max interval (fast-start exponential backoff)
        );

        expect(falcoSidekickEvent).toBeDefined();
      },
    );
  }, 150000); // 150s to cover pod creation + 120s poll
});
