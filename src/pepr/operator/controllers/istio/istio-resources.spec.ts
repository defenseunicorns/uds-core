/**
 * Copyright 2024-2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

import { K8s } from "pepr";
import type { Mock } from "vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IstioServiceEntry, IstioVirtualService, UDSPackage } from "../../crd";
import { ExposeProtocol, Mode } from "../../crd/generated/package-v1alpha1";
import * as utils from "../utils";
import { getPackageId, getSharedAnnotationKey, istioResources } from "./istio-resources";
import * as seMod from "./service-entry";
import * as vsMod from "./virtual-service";
import {
  publishHostRoute,
  waitForHostRouteRetirement,
} from "../keycloak/authservice/host-readiness";
import { hostAuthRouteName } from "../keycloak/authservice/host-manifests";
import { UDSConfig } from "../config/config";

vi.mock("../keycloak/authservice/host-readiness", () => ({
  publishHostRoute: vi.fn(async route => K8s(IstioVirtualService).Apply(route, { force: true })),
  waitForHostRouteRetirement: vi.fn(),
}));
vi.mock("pepr", () => {
  return {
    K8s: vi.fn(() => ({
      Apply: vi.fn(async () => undefined),
    })),
    Log: {
      child: vi.fn(() => ({
        info: vi.fn(),
        debug: vi.fn(),
        error: vi.fn(),
        warn: vi.fn(),
        level: "info",
      })),
    },
    kind: {
      VirtualService: "VirtualService",
      ServiceEntry: "ServiceEntry",
      IstioSidecar: "Sidecar",
      IstioAuthorizationPolicy: "AuthorizationPolicy",
    },
  };
});

describe("istio-resources (ingress)", () => {
  const originalDomain = UDSConfig.domain;
  const protectedExpose = { host: "a", service: "web", port: 80, selector: { app: "web" } };
  const pkgBase: UDSPackage = {
    apiVersion: "uds.dev/v1alpha1",
    kind: "Package",
    metadata: { name: "pkg", namespace: "ns", generation: 7, uid: "pkg-uid" },
    spec: {
      network: {
        expose: [protectedExpose, { host: "b" }],
        allow: [],
        serviceMesh: { mode: Mode.Sidecar },
      },
      sso: [],
      monitor: [],
    },
  } as unknown as UDSPackage;

  let applyVS: ReturnType<typeof vi.fn>;
  let applySE: ReturnType<typeof vi.fn>;
  const listProtectedRoutes = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    UDSConfig.domain = "uds.dev";
    // Create stable spies once per test
    applyVS = vi.fn(async () => undefined);
    applySE = vi.fn(async () => undefined);
    listProtectedRoutes.mockReset().mockResolvedValue({ items: [] });

    // Reset K8s mock Apply per kind
    const k8sMock = K8s as unknown as Mock;
    type K8sApply = { Apply: (obj: unknown) => Promise<void> };
    k8sMock.mockImplementation((k: unknown): K8sApply => {
      if (k === IstioVirtualService) {
        return {
          Apply: applyVS,
          InNamespace: vi.fn().mockReturnThis(),
          WithLabel: vi.fn().mockReturnThis(),
          Get: listProtectedRoutes,
        } as K8sApply;
      }
      if (k === IstioServiceEntry) {
        return { Apply: applySE } as K8sApply;
      }
      return { Apply: vi.fn(async () => undefined) } as K8sApply;
    });

    // Stub purgeOrphans
    vi.spyOn(utils, "purgeOrphans").mockResolvedValue();

    // Stub generators with predictable payloads
    vi.spyOn(vsMod, "generateIngressVirtualService").mockImplementation(
      (expose, ns, pkgName, gen, ownerReferences): IstioVirtualService => {
        return {
          apiVersion: "networking.istio.io/v1",
          kind: "VirtualService",
          metadata: {
            name: `vs-${expose.host}`,
            namespace: ns,
            labels: { "uds/package": pkgName, "uds/generation": gen },
            ownerReferences,
          },
          spec: {
            hosts: [`${expose.host}.uds.dev`],
            gateways: ["istio-tenant-gateway/tenant-gateway"],
            http: [{}],
          },
        } as unknown as IstioVirtualService;
      },
    );

    let seIdx = 0;
    vi.spyOn(seMod, "generateIngressServiceEntry").mockImplementation(
      (_expose, ns, pkgName, gen): IstioServiceEntry => {
        const name = `se-${++seIdx}`;
        return {
          apiVersion: "networking.istio.io/v1",
          kind: "ServiceEntry",
          metadata: {
            name,
            namespace: ns,
            labels: { "uds/package": pkgName, "uds/generation": gen },
          },
          spec: {},
        } as unknown as IstioServiceEntry;
      },
    );
  });

  afterEach(() => {
    UDSConfig.domain = originalDomain;
    vi.restoreAllMocks();
  });

  // Verifies VS/SE are applied per expose and unique hosts are returned; also checks purge calls
  it("applies a VirtualService and ServiceEntry per expose and returns unique hosts", async () => {
    const hosts = await istioResources(pkgBase, pkgBase.metadata!.namespace!);

    expect(applyVS).toHaveBeenCalledTimes(2);
    expect(applySE).toHaveBeenCalledTimes(2);
    expect(hosts.sort()).toEqual(["a.uds.dev", "b.uds.dev"]);

    // purgeOrphans should be invoked for VS, SE, Sidecar, and AuthorizationPolicy
    const gen = String(pkgBase.metadata!.generation!);
    expect(utils.purgeOrphans).toHaveBeenCalledWith(
      gen,
      "ns",
      "pkg",
      IstioVirtualService,
      expect.anything(),
    );
    expect(utils.purgeOrphans).toHaveBeenCalledWith(
      gen,
      "ns",
      "pkg",
      IstioServiceEntry,
      expect.anything(),
    );
    expect(utils.purgeOrphans).toHaveBeenCalledTimes(3);
  });

  it("skips UDP expose entries", async () => {
    const pkg = {
      ...pkgBase,
      spec: {
        network: {
          expose: [
            { host: "a" },
            {
              protocol: ExposeProtocol.UDP,
              service: "game-server",
              selector: { app: "game" },
              port: 7777,
            },
          ],
        },
      },
    } as unknown as UDSPackage;

    const hosts = await istioResources(pkg, pkg.metadata!.namespace!);

    expect(applyVS).toHaveBeenCalledTimes(1);
    expect(applySE).toHaveBeenCalledTimes(1);
    expect(hosts).toEqual(["a.uds.dev"]);
  });

  it.each([
    ["a delete conflict", { name: "old", labels: { "uds/generation": "6" } }],
    [
      "termination",
      { name: "old", labels: { "uds/generation": "6" }, deletionTimestamp: new Date() },
    ],
  ])(
    "retains protection after %s until the obsolete route disappears",
    async (_reason, metadata) => {
      const pkg = { ...pkgBase, spec: { network: { expose: [] } } };
      listProtectedRoutes
        .mockResolvedValueOnce({ items: [] })
        .mockResolvedValueOnce({ items: [{ metadata }] });
      await expect(istioResources(pkg, "ns")).rejects.toThrow(
        "Waiting for protected VirtualServices",
      );
      expect(utils.purgeOrphans).toHaveBeenCalledTimes(1);
      await expect(istioResources(pkg, "ns")).resolves.toEqual([]);
    },
  );

  it("accepts only active protected routes for the current generation", async () => {
    const pkg = {
      ...pkgBase,
      spec: {
        ...pkgBase.spec,
        sso: [{ name: "Browser", clientId: "browser", authservice: { host: { exposeHost: "a" } } }],
      },
    };
    const metadata = { name: "vs-a", labels: { "uds/generation": "7" } };
    listProtectedRoutes
      .mockResolvedValueOnce({ items: [] })
      .mockResolvedValueOnce({ items: [{ metadata }] });
    expect(await istioResources(pkg, "ns")).toEqual(["a.uds.dev", "b.uds.dev"]);
    listProtectedRoutes.mockResolvedValueOnce({ items: [] }).mockResolvedValueOnce({
      items: [{ metadata: { ...metadata, deletionTimestamp: new Date() } }],
    });
    await expect(istioResources(pkg, "ns")).rejects.toThrow(
      "Waiting for protected VirtualServices",
    );
  });

  it.each(["description", "service", "port"] as const)(
    "reuses the owned host route after a %s change",
    async field => {
      const pkg = structuredClone(pkgBase);
      pkg.spec!.network!.expose = [{ ...protectedExpose, description: "original" }];
      if (field === "port") pkg.spec!.network!.expose[0].port = 8080;
      else pkg.spec!.network!.expose[0][field] = "changed";
      pkg.spec!.sso = [
        {
          name: "Browser",
          clientId: "browser",
          authservice: { host: { exposeHost: "a", excludedRoutes: [] } },
        },
      ];
      const old: IstioVirtualService = {
        metadata: {
          name: `old-${field}`,
          namespace: "ns",
          ownerReferences: utils.getOwnerRef(pkg),
          labels: { "uds/for": "host-auth", "uds/generation": "6" },
        },
        spec: {
          hosts: ["a.uds.dev"],
          gateways: ["istio-tenant-gateway/tenant-gateway"],
          http: [{ name: hostAuthRouteName(pkg, protectedExpose, pkg.spec!.sso[0]) }],
        },
      };
      const previousName = old.spec!.http![0].name;
      listProtectedRoutes.mockImplementation(async () => ({ items: [old] }));
      applyVS.mockImplementation(async payload => {
        Object.assign(old, structuredClone(payload));
      });
      await istioResources(pkg, "ns");
      expect(old.metadata!.name).toBe(`old-${field}`);
      expect(old.spec!.http![0].name === previousName).toBe(field === "description");
    },
  );

  it("reuses the route across opt-in and renamed opt-out", async () => {
    const pkg = structuredClone(pkgBase);
    pkg.spec!.network!.expose = [{ ...protectedExpose }];
    pkg.spec!.sso = [
      { name: "Browser", clientId: "browser", authservice: { host: { exposeHost: "a" } } },
    ];
    const route: IstioVirtualService = {
      metadata: {
        name: "original-public-route",
        namespace: "ns",
        ownerReferences: utils.getOwnerRef(pkg),
        labels: { "uds/generation": "6" },
      },
      spec: { hosts: ["a.uds.dev"], gateways: ["istio-tenant-gateway/tenant-gateway"], http: [{}] },
    };
    listProtectedRoutes.mockImplementation(async () => ({ items: [route] }));
    applyVS.mockImplementation(async payload => {
      Object.assign(route, structuredClone(payload));
    });
    await istioResources(pkg, "ns");
    expect(route.metadata!.name).toBe("original-public-route");
    expect(route.metadata!.labels!["uds/for"]).toBe("host-auth");
    pkg.metadata!.generation = 8;
    pkg.spec!.sso = [];
    pkg.spec!.network!.expose![0].description = "renamed";
    await istioResources(pkg, "ns");
    expect(route.metadata!.name).toBe("original-public-route");
    expect(route.spec!.http![0].name).toContain("uds-host-retired-");
  });

  it("retires duplicate owned catch-alls before publishing one route", async () => {
    const pkg = structuredClone(pkgBase);
    pkg.spec!.network!.expose = [{ ...protectedExpose }];
    pkg.spec!.sso = [
      { name: "Browser", clientId: "browser", authservice: { host: { exposeHost: "a" } } },
    ];
    let routes: IstioVirtualService[] = ["old-a", "old-b"].map(name => ({
      metadata: {
        name,
        namespace: "ns",
        ownerReferences: utils.getOwnerRef(pkg),
        labels: { "uds/for": "host-auth", "uds/generation": "6" },
      },
      spec: {
        hosts: ["a.uds.dev"],
        gateways: ["istio-tenant-gateway/tenant-gateway"],
        http: [{ name: "uds-host-auth-pkg-uid-6-0" }],
      },
    }));
    listProtectedRoutes.mockImplementation(async () => ({ items: [...routes] }));
    vi.spyOn(utils, "deleteResourceIfUnchanged").mockImplementation(async resource => {
      routes = routes.filter(route => route.metadata!.name !== resource.metadata!.name);
      return true;
    });
    vi.mocked(waitForHostRouteRetirement).mockImplementationOnce(async () => {
      expect(routes).toHaveLength(0);
    });
    applyVS.mockImplementation(async payload => {
      routes.push(structuredClone(payload));
    });
    await istioResources(pkg, "ns");
    expect(routes).toHaveLength(1);
    expect(routes[0].metadata!.name).toBe("old-a");
    expect(publishHostRoute).toHaveBeenCalled();
  });
  it("resumes a quarantined route after an interrupted publication", async () => {
    const pkg = structuredClone(pkgBase);
    pkg.spec!.network!.expose = [{ ...protectedExpose }];
    pkg.spec!.sso = [
      { name: "Browser", clientId: "browser", authservice: { host: { exposeHost: "a" } } },
    ];
    const routes = new Map<string, IstioVirtualService>();
    listProtectedRoutes.mockImplementation(async () => ({ items: [...routes.values()] }));
    applyVS.mockImplementation(async route => {
      routes.set(route.metadata.name, structuredClone(route));
    });
    vi.mocked(publishHostRoute).mockImplementationOnce(async route => {
      const quarantine = structuredClone(route);
      quarantine.spec!.http![0].name += "-blocked";
      await K8s(IstioVirtualService).Apply(quarantine, { force: true });
      throw new Error("operator interrupted");
    });
    await expect(istioResources(pkg, "ns")).rejects.toThrow("operator interrupted");
    const name = [...routes.keys()][0];
    const blocked = routes.get(name)!.spec!.http![0].name!;
    await istioResources(pkg, "ns");
    expect([...routes.keys()]).toEqual([name]);
    expect(routes.get(name)!.spec!.http![0].name + "-blocked").toBe(blocked);
  });

  it("does not publish a replacement while duplicate deletion is incomplete", async () => {
    const pkg = structuredClone(pkgBase);
    pkg.spec!.network!.expose = [{ host: "a", service: "web", port: 80 }];
    pkg.spec!.sso = [
      { name: "Browser", clientId: "browser", authservice: { host: { exposeHost: "a" } } },
    ];
    const routes: IstioVirtualService[] = ["old-a", "old-b"].map(name => ({
      metadata: { name, namespace: "ns", ownerReferences: utils.getOwnerRef(pkg) },
      spec: { hosts: ["a.uds.dev"], gateways: ["istio-tenant-gateway/tenant-gateway"], http: [{}] },
    }));
    listProtectedRoutes.mockImplementation(async () => ({ items: routes }));
    vi.spyOn(utils, "deleteResourceIfUnchanged").mockResolvedValue(false);
    await expect(istioResources(pkg, "ns")).rejects.toThrow("duplicate protected routes");
    expect(publishHostRoute).not.toHaveBeenCalled();
    expect(utils.purgeOrphans).not.toHaveBeenCalled();
  });
});

describe("helpers", () => {
  // Verifies helper composes name-namespace string
  it("getPackageId composes name-namespace", () => {
    const pkg = { metadata: { name: "n", namespace: "s" } } as UDSPackage;
    expect(getPackageId(pkg)).toBe("n-s");
  });

  // Verifies helper prefixes uds.dev/user- for shared annotation keys
  it("getSharedAnnotationKey prefixes uds.dev/user-", () => {
    expect(getSharedAnnotationKey("abc")).toBe("uds.dev/user-abc");
  });
});
