/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { kind, PeprValidateRequest } from "pepr";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Direction, IstioVirtualService, Phase, UDSPackage } from "..";
import { hostPackage } from "../../fixtures/host-authentication";
import {
  validateHostService,
  validateHostServices,
  validateProtectedService,
} from "./host-service";

const { read } = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("pepr", async importOriginal => ({
  ...(await importOriginal<typeof import("pepr")>()),
  K8s: (type: unknown) => {
    const query = {
      Get: () => read(type),
      InNamespace: () => query,
      WithLabel: () => query,
    };
    return query;
  },
}));

const blue = { app: "web", release: "blue" };
const green = { app: "web", release: "green" };
const svc = (name: string, selector: Record<string, string>): kind.Service => ({
  metadata: { name, namespace: "app" },
  spec: { selector, ports: [{ port: 80 }] },
});

function request(current: kind.Service, old?: kind.Service, deleting = false) {
  return {
    Raw: current,
    OldResource: old,
    Request: { operation: deleting ? "DELETE" : old ? "UPDATE" : "CREATE" },
    Approve: () => "allow",
    Deny: (error: string) => error,
  } as unknown as PeprValidateRequest<kind.Service>;
}

describe("host-protected Services", () => {
  let pkg: UDSPackage;
  let terminating: boolean;
  beforeEach(() => {
    terminating = false;
    pkg = hostPackage();
    pkg.spec!.network!.expose!.push({ service: "api", host: "api", selector: { app: "api" } });
    pkg.status = {
      observedGeneration: 1,
      authserviceClients: [{ clientId: "browser", selector: blue }],
    };
    read.mockReset().mockImplementation(type => {
      if (type === UDSPackage) return { items: [pkg] };
      if (type === kind.Service) return { items: [svc("web", blue), svc("api", { app: "api" })] };
      if (type === kind.Namespace)
        return { metadata: { deletionTimestamp: terminating ? new Date() : undefined } };
      if (type === IstioVirtualService)
        return {
          items: [
            {
              spec: {
                http: [{ route: [{ destination: { host: "web.app.svc.cluster.local" } }] }],
              },
            },
          ],
        };
      throw new Error("Unexpected API request");
    });
  });

  it("keeps metadata-only updates off the API", async () => {
    const current = svc("web", blue);
    current.metadata!.labels = { team: "docs" };
    expect(await validateHostService(request(current, svc("web", blue)))).toBe("allow");
    expect(read).not.toHaveBeenCalled();
  });

  it("protects the full live Service selector on updates and recreation", async () => {
    expect(await validateHostService(request(svc("web", green), svc("web", blue)))).toMatch(
      /selector/,
    );
    expect(await validateHostService(request(svc("web", green)))).toMatch(/selector/);
    expect(await validateHostService(request(svc("web", blue)))).toBe("allow");
  });

  it("allows initial provisioning, then freezes the selected pods", async () => {
    delete pkg.status;
    expect(await validateHostService(request(svc("web", green)))).toBe("allow");
    expect(await validateHostService(request(svc("web", blue), svc("web", green)))).toMatch(
      /selector/,
    );
  });

  it("allows a missing protected Service at admission and reports it during reconciliation", async () => {
    read.mockReturnValueOnce({ items: [] });
    await expect(validateHostServices(pkg, "admission")).resolves.toBeUndefined();
    read.mockReturnValueOnce({ items: [] });
    await expect(validateHostServices(pkg, "reconcile")).resolves.toBe(
      "Host authentication requires Service web to exist",
    );
  });

  it("rejects an incompatible Service created after its Package", async () => {
    delete pkg.status;
    pkg.spec!.network!.allow = [
      { direction: Direction.Ingress, selector: { ...blue, tier: "frontend" } },
    ];
    expect(await validateHostService(request(svc("web", blue)))).toBe(
      "Ambient host authentication requires network.allow[0].selector to cover the full selector of Service web",
    );
  });

  it("rejects a referenced alias that begins selecting protected pods", async () => {
    expect(await validateHostService(request(svc("api", { app: "web" })))).toMatch(/isolate/);
    expect(
      await validateHostService(request(svc("api", blue), svc("api", { app: "api" }))),
    ).toMatch(/isolate/);
    expect(await validateHostService(request(svc("api", { app: "other" })))).toBe("allow");
  });

  it("rejects overlapping alias creation before the protected Service exists", async () => {
    read.mockReturnValueOnce({ items: [pkg] }).mockReturnValueOnce({ items: [] });
    expect(await validateHostService(request(svc("api", green)))).toMatch(/isolate/);
  });

  it("blocks deletion until withdrawal, except during namespace teardown", async () => {
    const deletion = request(svc("web", blue), svc("web", blue), true);
    expect(await validateHostService(deletion)).toMatch(/before deleting/);
    terminating = true;
    expect(await validateHostService(deletion)).toBe("allow");
  });

  it("allows deleting the Istio control-plane Service without an API lookup", async () => {
    const istiod = svc("istiod", { app: "istiod" });
    istiod.metadata!.namespace = "istio-system";
    expect(await validateHostService(request(istiod, istiod, true))).toBe("allow");
    expect(read).not.toHaveBeenCalled();

    istiod.metadata!.namespace = "app";
    await validateHostService(request(istiod, istiod, true));
    expect(read).toHaveBeenCalledWith(UDSPackage);
  });

  it.each(["admission", "reconcile"] as const)(
    "rejects host auth targeting the Istio control-plane Service during %s",
    async mode => {
      pkg.metadata!.namespace = "istio-system";
      pkg.spec!.network!.expose![0].service = "istiod";
      await expect(validateHostServices(pkg, mode)).resolves.toMatch(/istio-system\/istiod/);
      expect(read).not.toHaveBeenCalled();
    },
  );

  it("retains the old Service identity until the previous protected route is withdrawn", async () => {
    pkg.metadata!.generation = 2;
    pkg.spec!.sso = [];
    expect(await validateHostService(request(svc("web", green), svc("web", blue)))).toMatch(
      /withdraw/,
    );
    pkg.status = { observedGeneration: 2, phase: Phase.Failed };
    expect(await validateHostService(request(svc("web", green), svc("web", blue)))).toMatch(
      /withdraw/,
    );
    read.mockReturnValueOnce({ items: [pkg] }).mockReturnValueOnce({ items: [] });
    expect(await validateHostService(request(svc("web", green), svc("web", blue)))).toBe("allow");
  });

  it("returns explicit failures for protected Service validation", () => {
    const exposure = pkg.spec!.network!.expose![0];
    const service = svc("web", blue);

    expect(validateProtectedService(pkg, exposure)).toMatchObject({
      ok: false,
      code: "service-not-found",
    });

    service.spec!.type = "ExternalName";
    expect(validateProtectedService(pkg, exposure, service)).toMatchObject({
      ok: false,
      code: "external-name-service",
    });

    service.spec!.type = "ClusterIP";
    service.spec!.selector = {};
    expect(validateProtectedService(pkg, exposure, service)).toMatchObject({
      ok: false,
      code: "selector-missing",
    });

    service.spec!.selector = { app: "another" };
    expect(validateProtectedService(pkg, exposure, service)).toMatchObject({
      ok: false,
      code: "selector-mismatch",
      message: expect.stringContaining(
        'Service web selector {"app":"another"} must include Package exposure selector {"app":"web"}',
      ),
    });

    service.spec!.selector = blue;
    service.spec!.ports = [{ port: 80, protocol: "UDP" }];
    expect(validateProtectedService(pkg, exposure, service)).toMatchObject({
      ok: false,
      code: "tcp-port-missing",
    });

    service.spec!.ports = [{ port: 80, targetPort: 8080 }];
    expect(validateProtectedService(pkg, exposure, service)).toMatchObject({
      ok: false,
      code: "target-port-mismatch",
      message: expect.stringContaining(
        "Service web port 80 has targetPort 8080, but the Package exposure expects targetPort 80",
      ),
    });
    expect(validateProtectedService(pkg, { ...exposure, targetPort: 8080 }, service)).toEqual({
      ok: true,
      selector: blue,
    });

    const previous = svc("web", blue);
    previous.spec!.ports = [{ port: 80, targetPort: "http" }];
    service.spec!.ports = [{ port: 80, targetPort: "admin" }];
    expect(validateProtectedService(pkg, exposure, service, previous)).toMatchObject({
      ok: false,
      code: "named-target-port-changed",
      message: expect.stringContaining("targetPort from http to admin"),
    });

    pkg.spec!.network!.allow = [
      { direction: Direction.Ingress, selector: { ...blue, tier: "frontend" } },
    ];
    service.spec!.ports = [{ port: 80 }];
    expect(validateProtectedService(pkg, exposure, service)).toMatchObject({
      ok: false,
      code: "ambient-ingress-selector-conflict",
    });
  });

  it("allows named target ports and denies rebinding a protected port to a different name", async () => {
    const service = svc("web", blue);
    service.spec!.ports = [{ port: 80, targetPort: "http" }];
    expect(await validateHostService(request(service))).toBe("allow");
    const changed = structuredClone(service);
    changed.spec!.ports![0].targetPort = "admin";
    expect(await validateHostService(request(changed, service))).toMatch(/Withdraw.*targetPort/);
  });
});
