/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

import { K8s, kind, type PeprValidateRequest } from "pepr";
import { beforeEach, describe, expect, it, Mock, vi } from "vitest";

import { Direction, IdpsState, UDSPackage } from "../../crd";
import { PolicyReport } from "../../crd/policy-report-v1alpha2";
import { istioResources } from "../istio/istio-resources";
import { networkPolicies } from "../network/policies";
import {
  IDPS_RECOVER_ANNOTATION,
  IDPS_RECOVER_REQUESTED,
  PACKAGE_WIDE_KEY,
  selectorKey,
} from "./state";
import {
  indexIdpsRecovery,
  reconcileIdpsRecovery,
  reconcilePendingIdpsEnforcement,
  reconcilePodIdpsRecovery,
  reconcilePolicyReport,
  validateIdpsNetworkPolicy,
} from "./idps";

vi.mock("pepr", () => ({
  K8s: vi.fn(),
  kind: { Pod: Symbol("Pod") },
  Log: {
    child: vi.fn(() => ({
      debug: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
    })),
  },
}));

vi.mock("../istio/istio-resources", () => ({
  istioResources: vi.fn().mockResolvedValue([]),
}));

vi.mock("../network/policies", () => ({
  networkPolicies: vi.fn().mockResolvedValue([]),
}));

vi.mock("../../reconcilers", () => ({
  writeEvent: vi.fn().mockResolvedValue(undefined),
}));

const pkg: UDSPackage = {
  apiVersion: "uds.dev/v1alpha1",
  kind: "Package",
  metadata: { name: "demo", namespace: "demo" },
  spec: {
    idps: { enabled: true },
    network: {
      expose: [
        {
          host: "app",
          port: 8080,
          service: "app",
          selector: { app: "demo" },
        },
      ],
    },
  },
} as UDSPackage;

const report = {
  metadata: { name: "falco-policy-report", namespace: "demo" },
  results: [
    {
      policy: "Terminal shell in container",
      resources: [{ kind: "Pod", name: "app-123", namespace: "demo" }],
      result: "fail",
      severity: "critical",
      source: "falco",
      timestamp: { seconds: 1767225600 },
    },
  ],
} as PolicyReport;

function networkPolicyRequest(policy: kind.NetworkPolicy) {
  return {
    Raw: policy,
    Request: { namespace: "demo" },
    Approve: vi.fn(() => ({ allowed: true })),
    Deny: vi.fn(statusMessage => ({ allowed: false, statusMessage })),
  } as unknown as PeprValidateRequest<kind.NetworkPolicy>;
}

describe("IDPS reconciliation", () => {
  let patchStatus: ReturnType<typeof vi.fn>;
  let podGet: ReturnType<typeof vi.fn>;
  let podDelete: ReturnType<typeof vi.fn>;
  let packagePatch: ReturnType<typeof vi.fn>;
  let packageGet: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    pkg.spec!.idps!.enabled = true;
    pkg.spec!.network!.expose![0].selector = { app: "demo" };
    pkg.spec!.network!.expose![0].podLabels = undefined;
    pkg.spec!.network!.allow = [];
    pkg.metadata!.annotations = {};
    pkg.status = { idps: { enabled: true, processedEvents: [], quarantines: [] } };
    indexIdpsRecovery(pkg);
    patchStatus = vi.fn().mockResolvedValue(undefined);
    podGet = vi
      .fn()
      .mockImplementation(name =>
        name
          ? Promise.resolve({ metadata: { labels: { app: "demo" } } })
          : Promise.resolve({ items: [] }),
      );
    podDelete = vi.fn().mockResolvedValue(undefined);
    packagePatch = vi.fn().mockResolvedValue(undefined);
    packageGet = vi.fn(name => Promise.resolve(name ? pkg : { items: [pkg] }));

    const packageClient = {
      Get: packageGet,
      InNamespace: vi.fn().mockReturnThis(),
      Patch: packagePatch,
      PatchStatus: patchStatus,
    };
    const podClient = {
      Get: podGet,
      InNamespace: vi.fn().mockReturnThis(),
      Delete: podDelete,
    };
    (K8s as unknown as Mock).mockImplementation(resource =>
      resource === kind.Pod ? podClient : packageClient,
    );
    vi.mocked(istioResources).mockClear();
    vi.mocked(networkPolicies).mockClear();
  });

  it("quarantines exposes whose selectors match the affected Pod", async () => {
    await reconcilePolicyReport(report);

    const statusPatch = patchStatus.mock.calls[0][0];
    expect(statusPatch.status.idps.quarantines).toMatchObject([
      {
        key: selectorKey({ app: "demo" }),
        selector: { app: "demo" },
        state: IdpsState.Quarantined,
        event: {
          pod: "app-123",
          policy: "Terminal shell in container",
          priority: "critical",
        },
      },
    ]);
    expect(istioResources).toHaveBeenCalledWith(pkg, "demo");
  });

  it("denies NetworkPolicies that add access while quarantined", async () => {
    pkg.status!.idps!.quarantines = [
      {
        event: {
          id: "event-id",
          policy: "test-policy",
          priority: "critical",
          timestamp: new Date("2026-01-01T00:00:00Z"),
        },
        key: PACKAGE_WIDE_KEY,
        state: IdpsState.Quarantined,
      },
    ];
    const request = networkPolicyRequest({
      metadata: { name: "external-allow", namespace: "demo" },
      spec: { podSelector: {}, ingress: [{}] },
    });

    await expect(validateIdpsNetworkPolicy(request)).resolves.toEqual({
      allowed: false,
      statusMessage:
        "NetworkPolicy demo/external-allow cannot add access while Package demo is quarantined",
    });
  });

  it("allows deny-only NetworkPolicies without querying Packages", async () => {
    const request = networkPolicyRequest({
      metadata: { name: "additional-deny", namespace: "demo" },
      spec: { podSelector: {}, ingress: [], egress: [] },
    });

    await expect(validateIdpsNetworkPolicy(request)).resolves.toEqual({ allowed: true });
    expect(packageGet).not.toHaveBeenCalled();
  });

  it("allows NetworkPolicies while recovery is active", async () => {
    pkg.status!.idps!.quarantines = [
      {
        event: {
          id: "event-id",
          policy: "test-policy",
          priority: "critical",
          timestamp: new Date("2026-01-01T00:00:00Z"),
        },
        key: PACKAGE_WIDE_KEY,
        state: IdpsState.Recovering,
      },
    ];
    const request = networkPolicyRequest({
      metadata: { name: "restored-allow", namespace: "demo" },
      spec: { podSelector: {}, egress: [{}] },
    });

    await expect(validateIdpsNetworkPolicy(request)).resolves.toEqual({ allowed: true });
  });

  it("quarantines exposes using the deprecated podLabels selector", async () => {
    const expose = pkg.spec!.network!.expose![0];
    expose.podLabels = expose.selector;
    expose.selector = undefined;

    await reconcilePolicyReport(report);

    expect(patchStatus.mock.calls[0][0].status.idps.quarantines).toMatchObject([
      {
        key: selectorKey({ app: "demo" }),
        selector: { app: "demo" },
        state: IdpsState.Quarantined,
      },
    ]);
  });

  it("fails closed across package ingress when the affected Pod is gone", async () => {
    podGet.mockRejectedValueOnce({ status: 404 });

    await reconcilePolicyReport(report);

    const statusPatch = patchStatus.mock.calls[0][0];
    expect(statusPatch.status.idps.quarantines[0]).toMatchObject({
      key: PACKAGE_WIDE_KEY,
      state: IdpsState.Quarantined,
    });
  });

  it("fails closed across the package when the affected Pod has no expose match", async () => {
    pkg.spec!.network!.allow = [
      {
        direction: Direction.Egress,
        selector: { app: "background" },
      },
    ];
    podGet.mockResolvedValueOnce({
      metadata: {
        labels: { app: "background", "app.kubernetes.io/version": "1.0.0" },
      },
    });

    await reconcilePolicyReport(report);

    expect(patchStatus.mock.calls[0][0].status.idps.quarantines).toMatchObject([
      {
        key: PACKAGE_WIDE_KEY,
        selector: { app: "background" },
        state: IdpsState.Quarantined,
      },
    ]);
    expect(networkPolicies).toHaveBeenCalledWith(pkg, "demo", "ambient");
    expect(istioResources).toHaveBeenCalledWith(pkg, "demo");
  });

  it("handles Falco Alert events mapped to PolicyReport high severity", async () => {
    const highSeverityReport = structuredClone(report);
    highSeverityReport.results![0].severity = "high";

    await reconcilePolicyReport(highSeverityReport);

    expect(patchStatus).toHaveBeenCalledTimes(2);
  });

  it("does not replay results already present in the report snapshot", async () => {
    await reconcilePolicyReport(report);
    patchStatus.mockClear();
    podGet.mockClear();
    vi.mocked(istioResources).mockClear();

    await reconcilePolicyReport(report);

    expect(patchStatus).not.toHaveBeenCalled();
    expect(podGet).not.toHaveBeenCalled();
    expect(istioResources).not.toHaveBeenCalled();
  });

  it("quarantines a finding that arrives before status initialization", async () => {
    pkg.status = undefined;

    await reconcilePolicyReport(report);

    expect(podGet).toHaveBeenCalledOnce();
    expect(patchStatus.mock.calls[1][0].status.idps).toMatchObject({
      enabled: true,
      quarantines: [{ state: IdpsState.Quarantined }],
      processedEvents: [expect.any(String)],
    });
    expect(istioResources).toHaveBeenCalledWith(pkg, "demo");
  });

  it("retries enforcement before marking a finding processed", async () => {
    vi.mocked(istioResources).mockRejectedValueOnce(new Error("transient Istio failure"));

    await reconcilePolicyReport(report);

    expect(pkg.status?.idps).toMatchObject({
      pendingEvents: [expect.any(String)],
      processedEvents: [],
      quarantines: [{ state: IdpsState.Quarantined }],
    });

    await reconcilePendingIdpsEnforcement(pkg);

    expect(networkPolicies).toHaveBeenCalledTimes(2);
    expect(istioResources).toHaveBeenCalledTimes(2);
    expect(pkg.status?.idps?.pendingEvents).toEqual([]);
    expect(pkg.status?.idps?.processedEvents).toEqual([expect.any(String)]);
  });

  it("records events while disabled and only quarantines a later event after re-enabling", async () => {
    pkg.spec!.idps!.enabled = false;

    await reconcilePolicyReport(report);

    expect(podGet).not.toHaveBeenCalled();
    expect(pkg.status?.idps).toMatchObject({
      enabled: false,
      processedEvents: [expect.any(String)],
      quarantines: [],
    });

    pkg.spec!.idps!.enabled = true;
    pkg.status!.idps!.enabled = true;
    const updatedReport = structuredClone(report);
    updatedReport.results!.push({
      ...updatedReport.results![0],
      resources: [{ kind: "Pod", name: "app-456", namespace: "demo" }],
      timestamp: { seconds: 1767225660 },
    });
    patchStatus.mockClear();

    await reconcilePolicyReport(updatedReport);

    expect(podGet).toHaveBeenCalledOnce();
    expect(patchStatus.mock.calls[0][0].status.idps.quarantines).toMatchObject([
      { event: { pod: "app-456" }, state: IdpsState.Quarantined },
    ]);
  });

  it("restarts affected Pods before acknowledging recovery", async () => {
    pkg.metadata!.annotations = { [IDPS_RECOVER_ANNOTATION]: IDPS_RECOVER_REQUESTED };
    pkg.status!.idps!.quarantines = [
      {
        event: {
          id: "event-id",
          pod: "app-123",
          policy: "Terminal shell in container",
          priority: "critical",
          timestamp: new Date("2026-01-01T00:00:00Z"),
        },
        key: selectorKey({ app: "demo" }),
        selector: { app: "demo" },
        state: IdpsState.Quarantined,
      },
    ];
    podGet.mockResolvedValueOnce({
      items: [
        {
          metadata: {
            labels: { app: "demo", "app.kubernetes.io/version": "1.0.0" },
            name: "app-123",
            namespace: "demo",
            ownerReferences: [
              {
                apiVersion: "apps/v1",
                controller: true,
                kind: "ReplicaSet",
                name: "app",
                uid: "replicaset-uid",
              },
            ],
            uid: "old-uid",
          },
          status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }] },
        },
      ],
    });

    await reconcileIdpsRecovery(pkg);

    expect(pkg.status?.idps?.quarantines).toMatchObject([{ state: IdpsState.Recovering }]);
    expect(pkg.status?.idps?.recovery?.pods).toMatchObject([
      {
        labels: { app: "demo" },
        name: "app-123",
        replacementRequired: true,
        uid: "old-uid",
      },
    ]);
    expect(pkg.status?.idps?.retryAt).toEqual(expect.any(Date));
    expect(packagePatch).toHaveBeenCalledWith([
      { op: "remove", path: "/metadata/annotations/uds.dev~1idps-recover" },
    ]);
    expect(podDelete).toHaveBeenCalledOnce();
  });

  it("does not wait for standalone or completed Job replacements", async () => {
    pkg.metadata!.annotations = { [IDPS_RECOVER_ANNOTATION]: IDPS_RECOVER_REQUESTED };
    pkg.status!.idps!.quarantines = [
      {
        event: {
          id: "event-id",
          pod: "standalone",
          policy: "Terminal shell in container",
          priority: "critical",
          timestamp: new Date("2026-01-01T00:00:00Z"),
        },
        key: selectorKey({ app: "demo" }),
        selector: { app: "demo" },
        state: IdpsState.Quarantined,
      },
    ];
    podGet.mockResolvedValueOnce({
      items: [
        {
          metadata: { labels: { app: "demo" }, name: "standalone", uid: "standalone-uid" },
          status: { phase: "Running" },
        },
        {
          metadata: {
            labels: { app: "demo" },
            name: "completed-job",
            ownerReferences: [
              {
                apiVersion: "batch/v1",
                controller: true,
                kind: "Job",
                name: "completed-job",
                uid: "job-uid",
              },
            ],
            uid: "completed-job-uid",
          },
          status: { phase: "Succeeded" },
        },
      ],
    });

    await reconcileIdpsRecovery(pkg);

    expect(pkg.status?.idps?.recovery?.pods).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "standalone", replacementRequired: false }),
        expect.objectContaining({ name: "completed-job", replacementRequired: false }),
      ]),
    );
    expect(podDelete).toHaveBeenCalledTimes(2);

    pkg.status!.idps!.retryAt = new Date(0);
    podGet.mockResolvedValue({ items: [] });
    await reconcileIdpsRecovery(pkg);
    await reconcileIdpsRecovery(pkg);

    expect(pkg.status?.idps?.quarantines).toMatchObject([
      { state: IdpsState.Acknowledged, acknowledgedAt: expect.any(Date) },
    ]);
    expect(pkg.status?.idps?.recovery).toBeUndefined();
  });

  it("matches recreated Job Pods by controller identity", async () => {
    pkg.metadata!.annotations = { [IDPS_RECOVER_ANNOTATION]: IDPS_RECOVER_REQUESTED };
    pkg.status!.idps!.quarantines = [
      {
        event: {
          id: "event-id",
          pod: "job-old-abcde",
          policy: "Terminal shell in container",
          priority: "critical",
          timestamp: new Date("2026-01-01T00:00:00Z"),
        },
        key: PACKAGE_WIDE_KEY,
        state: IdpsState.Quarantined,
      },
    ];
    const replacement = (uid: string) => ({
      metadata: {
        labels: {
          "batch.kubernetes.io/controller-uid": uid,
          "batch.kubernetes.io/job-name": "job",
        },
        name: "job-new-fghij",
        ownerReferences: [
          {
            apiVersion: "batch/v1",
            controller: true,
            kind: "Job",
            name: "job",
            uid,
          },
        ],
        uid: "new-uid",
      },
      status: { conditions: [{ type: "Ready", status: "True" }] },
    });

    podGet.mockResolvedValueOnce({
      items: [
        {
          ...replacement("job-uid"),
          metadata: {
            ...replacement("job-uid").metadata,
            name: "job-old-abcde",
            uid: "old-uid",
          },
          status: { phase: "Running" },
        },
      ],
    });
    await reconcileIdpsRecovery(pkg);

    expect(pkg.status?.idps?.recovery?.pods).toEqual([
      {
        controllerUid: "job-uid",
        labels: {},
        name: "job-old-abcde",
        replacementRequired: true,
        uid: "old-uid",
      },
    ]);

    pkg.status!.idps!.retryAt = new Date(0);
    podGet.mockResolvedValueOnce({ items: [] });
    await reconcileIdpsRecovery(pkg);

    podGet.mockResolvedValueOnce({ items: [replacement("other-job-uid")] });
    await reconcileIdpsRecovery(pkg);

    expect(pkg.status?.idps?.quarantines).toMatchObject([{ state: IdpsState.Recovering }]);

    podGet.mockResolvedValueOnce({ items: [replacement("job-uid")] });
    await reconcileIdpsRecovery(pkg);

    expect(pkg.status?.idps?.quarantines).toMatchObject([
      { state: IdpsState.Acknowledged, acknowledgedAt: expect.any(Date) },
    ]);
    expect(pkg.status?.idps?.recovery).toBeUndefined();
  });

  it("restores network access after replacement Pods are ready", async () => {
    pkg.status!.idps = {
      enabled: true,
      processedEvents: [],
      quarantines: [
        {
          event: {
            id: "event-id",
            pod: "app-old",
            policy: "Terminal shell in container",
            priority: "critical",
            timestamp: new Date("2026-01-01T00:00:00Z"),
          },
          key: selectorKey({ app: "demo" }),
          selector: { app: "demo" },
          state: IdpsState.Recovering,
        },
      ],
      recovery: {
        networkRestoredAt: new Date("2026-01-01T00:02:00Z"),
        observedPodUids: ["old-uid"],
        requestedAt: new Date("2026-01-01T00:01:00Z"),
        pods: [{ labels: { app: "demo" }, name: "app-old", uid: "old-uid" }],
      },
    };
    podGet.mockResolvedValueOnce({
      items: [
        {
          metadata: { labels: { app: "demo" }, name: "app-new", uid: "new-uid" },
          status: { conditions: [{ type: "Ready", status: "True" }] },
        },
      ],
    });

    await reconcileIdpsRecovery(pkg);

    expect(pkg.status?.idps?.quarantines).toMatchObject([
      { state: IdpsState.Acknowledged, acknowledgedAt: expect.any(Date) },
    ]);
    expect(pkg.status?.idps?.recovery).toBeUndefined();
    expect(podDelete).not.toHaveBeenCalled();
    expect(networkPolicies).not.toHaveBeenCalled();
    expect(
      vi.mocked(istioResources).mock.calls.at(-1)?.[0].status?.idps?.quarantines,
    ).toMatchObject([{ state: IdpsState.Acknowledged }]);
  });

  it("restores networking for replacement startup while HTTP remains quarantined", async () => {
    pkg.status!.idps = {
      enabled: true,
      processedEvents: [],
      quarantines: [
        {
          event: {
            id: "event-id",
            pod: "app-old",
            policy: "Terminal shell in container",
            priority: "critical",
            timestamp: new Date("2026-01-01T00:00:00Z"),
          },
          key: selectorKey({ app: "demo" }),
          selector: { app: "demo" },
          state: IdpsState.Recovering,
        },
      ],
      recovery: {
        observedPodUids: ["old-uid"],
        requestedAt: new Date("2026-01-01T00:01:00Z"),
        pods: [{ labels: { app: "demo" }, name: "app-old", uid: "old-uid" }],
      },
    };
    podGet.mockResolvedValueOnce({
      items: [
        {
          metadata: { labels: { app: "demo" }, name: "app-new", uid: "new-uid" },
          status: { conditions: [{ type: "Ready", status: "False" }] },
        },
      ],
    });

    await reconcileIdpsRecovery(pkg);

    expect(pkg.status?.idps?.quarantines).toMatchObject([{ state: IdpsState.Recovering }]);
    expect(pkg.status?.idps?.recovery?.networkRestoredAt).toEqual(expect.any(Date));
    expect(istioResources).toHaveBeenCalledWith(pkg, "demo");
    expect(vi.mocked(networkPolicies).mock.calls[0][0].status?.idps?.quarantines).toMatchObject([
      { state: IdpsState.Acknowledged },
    ]);
  });

  it("recovers when the affected Pod is already gone", async () => {
    pkg.metadata!.annotations = { [IDPS_RECOVER_ANNOTATION]: IDPS_RECOVER_REQUESTED };
    pkg.status!.idps!.quarantines = [
      {
        event: {
          id: "event-id",
          pod: "missing-pod",
          policy: "Terminal shell in container",
          priority: "critical",
          timestamp: new Date("2026-01-01T00:00:00Z"),
        },
        key: PACKAGE_WIDE_KEY,
        state: IdpsState.Quarantined,
      },
    ];
    podGet.mockResolvedValue({ items: [] });

    await reconcileIdpsRecovery(pkg);

    expect(pkg.status?.idps?.quarantines).toMatchObject([{ state: IdpsState.Recovering }]);
    expect(pkg.status?.idps?.recovery).toMatchObject({
      networkRestoredAt: expect.any(Date),
      pods: [],
    });
    expect(podDelete).not.toHaveBeenCalled();
    expect(istioResources).toHaveBeenCalledWith(pkg, "demo");
    expect(vi.mocked(networkPolicies).mock.calls[0][0].status?.idps?.quarantines).toMatchObject([
      { state: IdpsState.Acknowledged },
    ]);

    await reconcileIdpsRecovery(pkg);

    expect(pkg.status?.idps?.quarantines).toMatchObject([
      { state: IdpsState.Acknowledged, acknowledgedAt: expect.any(Date) },
    ]);
    expect(pkg.status?.idps?.recovery).toBeUndefined();
  });

  it("does not query Packages for ready Pods outside active recovery", async () => {
    packageGet.mockClear();

    await reconcilePodIdpsRecovery({
      metadata: { name: "unrelated", namespace: "demo", uid: "unrelated-uid" },
      status: { conditions: [{ type: "Ready", status: "True" }] },
    });

    expect(packageGet).not.toHaveBeenCalled();
  });

  it("uses a targeted Package lookup for ready Pods during active recovery", async () => {
    pkg.status!.idps!.recovery = {
      networkRestoredAt: new Date("2026-01-01T00:02:00Z"),
      observedPodUids: ["old-uid"],
      requestedAt: new Date("2026-01-01T00:01:00Z"),
      pods: [{ labels: { app: "demo" }, name: "app-old", uid: "old-uid" }],
    };
    pkg.status!.idps!.quarantines = [
      {
        event: {
          id: "event-id",
          pod: "app-old",
          policy: "Terminal shell in container",
          priority: "critical",
          timestamp: new Date("2026-01-01T00:00:00Z"),
        },
        key: selectorKey({ app: "demo" }),
        selector: { app: "demo" },
        state: IdpsState.Recovering,
      },
    ];
    indexIdpsRecovery(pkg);
    packageGet.mockClear();
    podGet.mockResolvedValueOnce({
      items: [
        {
          metadata: {
            labels: { app: "demo", "app.kubernetes.io/version": "2.0.0" },
            name: "app-new",
            uid: "new-uid",
          },
          status: { conditions: [{ type: "Ready", status: "True" }] },
        },
      ],
    });

    await reconcilePodIdpsRecovery({
      metadata: { name: "app-new", namespace: "demo", uid: "new-uid" },
      status: { conditions: [{ type: "Ready", status: "True" }] },
    });

    expect(packageGet).toHaveBeenCalledOnce();
    expect(packageGet).toHaveBeenCalledWith("demo");
    expect(pkg.status?.idps?.quarantines).toMatchObject([{ state: IdpsState.Acknowledged }]);
  });

  it("waits for a new non-exposed workload Pod instead of counting an existing peer", async () => {
    pkg.status!.idps = {
      enabled: true,
      processedEvents: [],
      quarantines: [
        {
          event: {
            id: "event-id",
            pod: "worker-old",
            policy: "Terminal shell in container",
            priority: "critical",
            timestamp: new Date("2026-01-01T00:00:00Z"),
          },
          key: PACKAGE_WIDE_KEY,
          state: IdpsState.Recovering,
        },
      ],
      recovery: {
        networkRestoredAt: new Date("2026-01-01T00:02:00Z"),
        observedPodUids: ["old-uid", "peer-uid"],
        requestedAt: new Date("2026-01-01T00:01:00Z"),
        pods: [{ labels: { app: "worker" }, name: "worker-old", uid: "old-uid" }],
      },
    };
    const peer = {
      metadata: { labels: { app: "worker" }, name: "worker-peer", uid: "peer-uid" },
      status: { conditions: [{ type: "Ready", status: "True" }] },
    };
    podGet.mockResolvedValueOnce({ items: [peer] });

    await reconcileIdpsRecovery(pkg);

    expect(pkg.status?.idps?.quarantines).toMatchObject([{ state: IdpsState.Recovering }]);
    expect(pkg.status?.idps?.recovery).toBeDefined();

    podGet.mockResolvedValueOnce({
      items: [
        peer,
        {
          metadata: { labels: { app: "worker" }, name: "worker-new", uid: "new-uid" },
          status: { conditions: [{ type: "Ready", status: "True" }] },
        },
      ],
    });
    await reconcileIdpsRecovery(pkg);

    expect(pkg.status?.idps?.quarantines).toMatchObject([
      { state: IdpsState.Acknowledged, acknowledgedAt: expect.any(Date) },
    ]);
  });

  it("keeps recovery active until network access is restored", async () => {
    pkg.status!.idps = {
      enabled: true,
      processedEvents: [],
      quarantines: [
        {
          event: {
            id: "event-id",
            pod: "app-old",
            policy: "Terminal shell in container",
            priority: "critical",
            timestamp: new Date("2026-01-01T00:00:00Z"),
          },
          key: selectorKey({ app: "demo" }),
          selector: { app: "demo" },
          state: IdpsState.Recovering,
        },
      ],
      recovery: {
        networkRestoredAt: new Date("2026-01-01T00:02:00Z"),
        observedPodUids: ["old-uid"],
        requestedAt: new Date("2026-01-01T00:01:00Z"),
        pods: [{ labels: { app: "demo" }, name: "app-old", uid: "old-uid" }],
      },
    };
    podGet.mockResolvedValue({
      items: [
        {
          metadata: { labels: { app: "demo" }, name: "app-new", uid: "new-uid" },
          status: { conditions: [{ type: "Ready", status: "True" }] },
        },
      ],
    });
    vi.mocked(istioResources)
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error("transient Istio restore failure"));

    await expect(reconcileIdpsRecovery(pkg)).rejects.toThrow("transient Istio restore failure");

    expect(pkg.status?.idps?.quarantines).toMatchObject([{ state: IdpsState.Recovering }]);
    expect(pkg.status?.idps?.quarantines?.[0].acknowledgedAt).toBeUndefined();
    expect(pkg.status?.idps?.recovery).toBeDefined();
    expect(patchStatus).not.toHaveBeenCalled();

    await reconcileIdpsRecovery(pkg);

    expect(pkg.status?.idps?.quarantines).toMatchObject([
      { state: IdpsState.Acknowledged, acknowledgedAt: expect.any(Date) },
    ]);
    expect(pkg.status?.idps?.recovery).toBeUndefined();
  });
});
