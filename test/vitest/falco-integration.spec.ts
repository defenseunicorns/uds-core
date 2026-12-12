/**
 * Copyright 2025-2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

import * as net from "net";
import { K8s, kind } from "kubernetes-fluent-client";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { IdpsState, UDSPackage } from "../../src/pepr/operator/crd";
import {
  PolicyReport,
  PolicyReportResult,
} from "../../src/pepr/operator/crd/policy-report-v1alpha2";
import { closeForward, getForward } from "./helpers/forward";
import { execAndWait, getAllLogsByLabelSelector, withTempPod } from "./helpers/k8s";
import { queryLoki } from "./helpers/loki";
import { pollUntilSuccess } from "./helpers/polling";

const IDPS_SUFFIX = Math.random().toString(36).substring(2, 10);
const IDPS_NAMESPACE = `idps-test-${IDPS_SUFFIX}`;
const IDPS_PACKAGE = "idps-test";
const IDPS_HOST = `idps-test-${IDPS_SUFFIX}`;
const IDPS_URL = `https://${IDPS_HOST}.uds.dev/status/200`;

async function createIdpsTestResources(): Promise<void> {
  await K8s(kind.Namespace).Apply({
    metadata: { name: IDPS_NAMESPACE },
  });
  await K8s(kind.ServiceAccount).Apply({
    metadata: { name: "httpbin", namespace: IDPS_NAMESPACE },
  });
  await K8s(kind.Service).Apply({
    metadata: { name: "httpbin", namespace: IDPS_NAMESPACE },
    spec: {
      ports: [{ name: "http", port: 8000, targetPort: 80 }],
      selector: { app: "idps-httpbin" },
    },
  });
  await K8s(UDSPackage).Apply({
    metadata: { name: IDPS_PACKAGE, namespace: IDPS_NAMESPACE },
    spec: {
      idps: { enabled: true },
      network: {
        expose: [
          {
            service: "httpbin",
            podLabels: { app: "idps-httpbin" },
            host: IDPS_HOST,
            port: 8000,
            targetPort: 80,
          },
        ],
      },
    },
  });
  await K8s(kind.Deployment).Apply({
    metadata: { name: "httpbin", namespace: IDPS_NAMESPACE },
    spec: {
      replicas: 1,
      selector: { matchLabels: { app: "idps-httpbin" } },
      template: {
        metadata: { labels: { app: "idps-httpbin" } },
        spec: {
          serviceAccountName: "httpbin",
          containers: [
            {
              name: "httpbin",
              image: "docker.io/kong/httpbin:0.2.3",
              imagePullPolicy: "IfNotPresent",
              ports: [{ containerPort: 80 }],
              resources: {
                limits: { cpu: "50m", memory: "64Mi" },
                requests: { cpu: "50m", memory: "64Mi" },
              },
              securityContext: {
                allowPrivilegeEscalation: false,
                privileged: false,
                runAsGroup: 10001,
                runAsNonRoot: true,
                runAsUser: 10001,
                capabilities: { drop: ["ALL"], add: ["NET_BIND_SERVICE"] },
              },
            },
          ],
        },
      },
    },
  });
}

async function idpsResponseStatus(): Promise<number> {
  return (await fetch(IDPS_URL)).status;
}

async function idpsPodName(): Promise<string> {
  const pods = await K8s(kind.Pod)
    .InNamespace(IDPS_NAMESPACE)
    .WithLabel("app", "idps-httpbin")
    .Get();
  return pods.items[0]?.metadata?.name ?? "";
}

async function idpsPodUid(): Promise<string> {
  const pods = await K8s(kind.Pod)
    .InNamespace(IDPS_NAMESPACE)
    .WithLabel("app", "idps-httpbin")
    .Get();
  return pods.items[0]?.metadata?.uid ?? "";
}

function resultForPod(report: PolicyReport, podName: string): PolicyReportResult | undefined {
  return report.results?.find(result =>
    result.resources?.some(
      resource => resource.kind?.toLowerCase() === "pod" && resource.name === podName,
    ),
  );
}

describe("Falco Integration e2e Tests", () => {
  let lokiRead: { server: net.Server; url: string };

  beforeAll(async () => {
    lokiRead = await getForward("loki-read", "loki", 3100);
    await createIdpsTestResources();
  });

  afterAll(async () => {
    await K8s(kind.Namespace)
      .Delete(IDPS_NAMESPACE)
      .catch(() => undefined);
    await closeForward(lokiRead.server);
  });

  test("Falco PolicyReport quarantines network access and recovery restarts the workload", async () => {
    const externalAllow: kind.NetworkPolicy = {
      metadata: { name: "external-allow", namespace: IDPS_NAMESPACE },
      spec: {
        podSelector: { matchLabels: { app: "idps-httpbin" } },
        policyTypes: ["Ingress", "Egress"],
        ingress: [{}],
        egress: [{}],
      },
    };

    await pollUntilSuccess(
      () => K8s(UDSPackage).InNamespace(IDPS_NAMESPACE).Get(IDPS_PACKAGE),
      pkg =>
        pkg.status?.idps?.enabled === true &&
        (pkg.status.conditions?.some(
          condition => condition.type === "Ready" && condition.status === "True",
        ) ??
          false),
      `IDPS test Package ${IDPS_NAMESPACE}/${IDPS_PACKAGE} Ready`,
      120000,
      5000,
    );
    await pollUntilSuccess(
      idpsResponseStatus,
      status => status === 200,
      `${IDPS_URL} returns 200 before quarantine`,
      120000,
      5000,
    );
    await K8s(kind.NetworkPolicy).Apply(externalAllow);

    const podName = await pollUntilSuccess(
      idpsPodName,
      name => name.length > 0,
      `Pod for ${IDPS_NAMESPACE}/${IDPS_PACKAGE}`,
      120000,
      5000,
    );

    const report = await pollUntilSuccess(
      async () => {
        // Executing a newly copied miner-named binary triggers critical Falco rules.
        await execAndWait(
          IDPS_NAMESPACE,
          podName,
          ["sh", "-c", "cp /bin/sh /tmp/xmrig && /tmp/xmrig -c true"],
          "httpbin",
        );
        return K8s(PolicyReport).InNamespace(IDPS_NAMESPACE).Get("falco-policy-report");
      },
      policyReport => resultForPod(policyReport, podName) !== undefined,
      `Falco PolicyReport result for Pod ${IDPS_NAMESPACE}/${podName}`,
      120000,
      5000,
    );
    const result = resultForPod(report, podName)!;
    expect(report.metadata?.name).toBe("falco-policy-report");
    expect(result.source?.toLowerCase()).toBe("falco");
    expect(result.severity?.toLowerCase()).toBe("critical");
    expect(result.result?.toLowerCase()).toBe("fail");
    expect(result.policy ?? result.rule).toEqual(expect.any(String));

    const quarantinedPackage = await pollUntilSuccess(
      () => K8s(UDSPackage).InNamespace(IDPS_NAMESPACE).Get(IDPS_PACKAGE),
      pkg =>
        pkg.status?.idps?.quarantines?.some(
          quarantine =>
            quarantine.state === IdpsState.Quarantined && quarantine.event.pod === podName,
        ) ?? false,
      `Package ${IDPS_NAMESPACE}/${IDPS_PACKAGE} quarantined for Pod ${podName}`,
      120000,
      5000,
    );
    expect(quarantinedPackage.status?.idps?.quarantines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          selector: { app: "idps-httpbin" },
          state: IdpsState.Quarantined,
          event: expect.objectContaining({ pod: podName, priority: "critical" }),
        }),
      ]),
    );
    await pollUntilSuccess(
      idpsResponseStatus,
      status => status === 503,
      `${IDPS_URL} returns 503 while quarantined`,
      120000,
      5000,
    );

    await pollUntilSuccess(
      () => K8s(kind.NetworkPolicy).InNamespace(IDPS_NAMESPACE).Get(),
      policies =>
        policies.items.length === 1 &&
        policies.items[0].metadata?.name?.startsWith(`deny-${IDPS_PACKAGE}-`) === true,
      `All ${IDPS_NAMESPACE} allow NetworkPolicies removed`,
      120000,
      5000,
    );
    await expect(K8s(kind.NetworkPolicy).Apply(externalAllow)).rejects.toThrow(
      /cannot add access while Package idps-test is quarantined/,
    );

    const oldPodUid = await idpsPodUid();
    await K8s(UDSPackage, {
      name: IDPS_PACKAGE,
      namespace: IDPS_NAMESPACE,
    }).Patch([
      {
        op: "add",
        path: "/metadata/annotations",
        value: { "uds.dev/idps-recover": "requested" },
      },
    ]);

    await pollUntilSuccess(
      idpsPodUid,
      uid => uid.length > 0 && uid !== oldPodUid,
      `Package ${IDPS_NAMESPACE}/${IDPS_PACKAGE} workload restarted`,
      120000,
      5000,
    );
    await pollUntilSuccess(
      () => K8s(UDSPackage).InNamespace(IDPS_NAMESPACE).Get(IDPS_PACKAGE),
      pkg =>
        pkg.status?.idps?.recovery === undefined &&
        (pkg.status?.idps?.quarantines?.some(
          quarantine =>
            quarantine.state === IdpsState.Acknowledged && quarantine.event.pod === podName,
        ) ??
          false),
      `Package ${IDPS_NAMESPACE}/${IDPS_PACKAGE} recovery persisted`,
      120000,
      5000,
    );
    await pollUntilSuccess(
      idpsResponseStatus,
      status => status === 200,
      `${IDPS_URL} returns 200 after acknowledgment`,
      120000,
      5000,
    );
  }, 300000);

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
        image: "alpine:latest",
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
        image: "alpine:latest",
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
          15000, // 15 seconds interval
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
        image: "alpine:latest",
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
          15000, // 15 seconds interval
        );

        expect(falcoSidekickEvent).toBeDefined();
      },
    );
  }, 150000); // 150s to cover pod creation + 120s poll
});
