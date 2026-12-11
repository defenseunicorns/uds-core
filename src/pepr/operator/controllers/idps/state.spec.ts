/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

import { describe, expect, it } from "vitest";

import { Expose, IdpsState, IstioVirtualService, UDSPackage } from "../../crd";
import { PolicyReport } from "../../crd/policy-report-v1alpha2";
import {
  applyIdpsState,
  IDPS_EVENT_ID_ANNOTATION,
  IDPS_STATE_ANNOTATION,
  isFalcoPolicyReport,
  PACKAGE_WIDE_KEY,
  selectorKey,
} from "./state";

const expose: Expose = {
  host: "app",
  port: 8080,
  service: "app",
  selector: { app: "demo", tier: "frontend" },
};

function virtualService(): IstioVirtualService {
  return {
    metadata: { name: "app", namespace: "demo" },
    spec: {
      http: [{ route: [{ destination: { host: "app", port: { number: 8080 } } }] }],
      tls: [{ route: [{ destination: { host: "app", port: { number: 8080 } } }] }],
    },
  } as IstioVirtualService;
}

function pkg(key = selectorKey(expose.selector), state = IdpsState.Quarantined): UDSPackage {
  return {
    metadata: { name: "demo", namespace: "demo" },
    spec: { idps: { enabled: true } },
    status: {
      idps: {
        quarantines: [
          {
            event: {
              id: "event-id",
              pod: "app-123",
              policy: "Terminal shell in container",
              priority: "critical",
              timestamp: new Date("2026-01-01T00:00:00Z"),
            },
            key,
            selector: expose.selector,
            state,
          },
        ],
      },
    },
  } as UDSPackage;
}

describe("IDPS VirtualService state", () => {
  it("accepts only the Falcosidekick PolicyReport", () => {
    expect(isFalcoPolicyReport({ metadata: { name: "falco-policy-report" } } as PolicyReport)).toBe(
      true,
    );
    expect(
      isFalcoPolicyReport({
        metadata: { name: "other" },
        results: [{ source: "falco" }],
      } as PolicyReport),
    ).toBe(false);
  });

  it("creates a stable key regardless of selector order", () => {
    expect(selectorKey({ tier: "frontend", app: "demo" })).toBe(
      selectorKey({ app: "demo", tier: "frontend" }),
    );
  });

  it("replaces HTTP and passthrough routes while quarantined", () => {
    const vs = virtualService();

    applyIdpsState(vs, expose, pkg());

    expect(vs.spec?.http).toEqual([{ directResponse: { status: 503 } }]);
    expect(vs.spec?.tls).toBeUndefined();
    expect(vs.metadata?.annotations?.[IDPS_STATE_ANNOTATION]).toBe("quarantined");
    expect(vs.metadata?.annotations?.[IDPS_EVENT_ID_ANNOTATION]).toBe("event-id");
  });

  it("applies a package-wide quarantine to every expose entry", () => {
    const vs = virtualService();

    applyIdpsState(vs, { ...expose, selector: { app: "other" } }, pkg(PACKAGE_WIDE_KEY));

    expect(vs.spec?.http).toEqual([{ directResponse: { status: 503 } }]);
  });

  it("applies a selector quarantine to an expose using deprecated podLabels", () => {
    const vs = virtualService();
    const legacyExpose = { ...expose, podLabels: expose.selector, selector: undefined };

    applyIdpsState(vs, legacyExpose, pkg());

    expect(vs.spec?.http).toEqual([{ directResponse: { status: 503 } }]);
  });

  it("restores generated routes after acknowledgment", () => {
    const vs = virtualService();

    applyIdpsState(vs, expose, pkg(selectorKey(expose.selector), IdpsState.Acknowledged));

    expect(vs.spec?.http?.[0].route).toBeDefined();
    expect(vs.spec?.tls?.[0].route).toBeDefined();
    expect(vs.metadata?.annotations?.[IDPS_STATE_ANNOTATION]).toBe("acknowledged");
  });

  it("lets a new selector quarantine override an acknowledged package-wide quarantine", () => {
    const vs = virtualService();
    const packageState = pkg(PACKAGE_WIDE_KEY, IdpsState.Acknowledged);
    packageState.status!.idps!.quarantines!.push({
      event: {
        id: "new-event",
        pod: "app-456",
        policy: "Unexpected outbound connection",
        priority: "critical",
        timestamp: new Date("2026-01-02T00:00:00Z"),
      },
      key: selectorKey(expose.selector),
      selector: expose.selector,
      state: IdpsState.Quarantined,
    });

    applyIdpsState(vs, expose, packageState);

    expect(vs.spec?.http).toEqual([{ directResponse: { status: 503 } }]);
    expect(vs.metadata?.annotations?.[IDPS_EVENT_ID_ANNOTATION]).toBe("new-event");
    expect(vs.metadata?.annotations?.[IDPS_STATE_ANNOTATION]).toBe("quarantined");
  });

  it("preserves active quarantine after the package opts out", () => {
    const vs = virtualService();
    const disabled = pkg();
    disabled.spec!.idps!.enabled = false;

    applyIdpsState(vs, expose, disabled);

    expect(vs.spec?.http).toEqual([{ directResponse: { status: 503 } }]);
    expect(vs.metadata?.annotations?.[IDPS_STATE_ANNOTATION]).toBe("quarantined");
  });

  it("keeps ingress quarantined while recovery is in progress", () => {
    const vs = virtualService();

    applyIdpsState(vs, expose, pkg(selectorKey(expose.selector), IdpsState.Recovering));

    expect(vs.spec?.http).toEqual([{ directResponse: { status: 503 } }]);
    expect(vs.metadata?.annotations?.[IDPS_STATE_ANNOTATION]).toBe("recovering");
  });
});
