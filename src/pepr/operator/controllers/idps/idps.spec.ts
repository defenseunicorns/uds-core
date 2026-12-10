/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

import { K8s, kind } from "pepr";
import { beforeEach, describe, expect, it, Mock, vi } from "vitest";

import { IdpsState, UDSPackage } from "../../crd";
import { PolicyReport } from "../../crd/policy-report-v1alpha2";
import { istioResources } from "../istio/istio-resources";
import { PACKAGE_WIDE_KEY, selectorKey } from "./state";
import { reconcilePolicyReport } from "./idps";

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

describe("Falco PolicyReport reconciliation", () => {
  let patchStatus: ReturnType<typeof vi.fn>;
  let podGet: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    pkg.spec!.idps!.enabled = true;
    pkg.spec!.network!.expose![0].selector = { app: "demo" };
    pkg.spec!.network!.expose![0].podLabels = undefined;
    pkg.status = { idps: { enabled: true, processedEvents: [], quarantines: [] } };
    patchStatus = vi.fn().mockResolvedValue(undefined);
    podGet = vi.fn().mockResolvedValue({ metadata: { labels: { app: "demo" } } });

    const packageClient = {
      Get: vi.fn().mockResolvedValue({ items: [pkg] }),
      InNamespace: vi.fn().mockReturnThis(),
      PatchStatus: patchStatus,
    };
    const podClient = {
      Get: podGet,
      InNamespace: vi.fn().mockReturnThis(),
    };
    (K8s as unknown as Mock).mockImplementation(resource =>
      resource === kind.Pod ? podClient : packageClient,
    );
    vi.mocked(istioResources).mockClear();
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

  it("handles Falco Alert events mapped to PolicyReport high severity", async () => {
    const highSeverityReport = structuredClone(report);
    highSeverityReport.results![0].severity = "high";

    await reconcilePolicyReport(highSeverityReport);

    expect(patchStatus).toHaveBeenCalledOnce();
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

  it("baselines accumulated results when status has not been initialized", async () => {
    pkg.status = undefined;

    await reconcilePolicyReport(report);

    expect(podGet).not.toHaveBeenCalled();
    expect(patchStatus.mock.calls[0][0].status.idps).toMatchObject({
      enabled: true,
      quarantines: [],
      processedEvents: [expect.any(String)],
    });
    expect(istioResources).not.toHaveBeenCalled();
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
});
