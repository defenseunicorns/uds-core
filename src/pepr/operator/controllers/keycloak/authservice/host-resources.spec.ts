/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { K8s } from "pepr";
import { beforeEach, expect, it, vi } from "vitest";
import { Direction, IstioVirtualService } from "../../../crd";
import { hostPackage } from "../../../fixtures/host-authentication";
import { deleteResourceIfUnchanged } from "../../utils";
import {
  applyHostPolicies,
  cleanupHostAuthentication,
  purgeHostPolicies,
  resolveHostSelectors,
} from "./host-resources";

vi.mock("pepr", async importOriginal => ({
  ...(await importOriginal<typeof import("pepr")>()),
  K8s: vi.fn(),
}));
vi.mock("../../utils", async importOriginal => ({
  ...(await importOriginal<typeof import("../../utils")>()),
  deleteResourceIfUnchanged: vi.fn(),
  retryWithDelay: vi.fn((fn: () => Promise<unknown>) => fn()),
}));

const query = {
  InNamespace: vi.fn().mockReturnThis(),
  WithLabel: vi.fn().mockReturnThis(),
  Get: vi.fn(),
  Apply: vi.fn(),
};
beforeEach(() => {
  vi.clearAllMocks();
  query.Get.mockReset().mockResolvedValue({ metadata: { uid: "namespace-uid" }, items: [] });
  query.Apply.mockReset().mockResolvedValue(undefined);
  vi.mocked(K8s).mockReturnValue(query as unknown as ReturnType<typeof K8s>);
  vi.mocked(deleteResourceIfUnchanged).mockResolvedValue(true);
});
it("rejects incompatible internal grants during selector resolution", async () => {
  const pkg = hostPackage();
  query.Get.mockResolvedValue({
    items: [
      { metadata: { name: "web" }, spec: { selector: { app: "web" }, ports: [{ port: 80 }] } },
    ],
  });
  pkg.spec!.network!.allow = [
    { direction: Direction.Ingress, selector: { app: "web", version: "v1" } },
  ];
  await expect(resolveHostSelectors(pkg)).rejects.toThrow(
    /network.allow\[0\].selector.*Service web/,
  );
});

it.each([false, true])(
  "applies manifests in enforcement order and stops on failure (%s)",
  async fail => {
    const apply = query.Apply;
    if (fail)
      apply.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("apply failed"));
    const pkg = hostPackage();
    if (fail) await expect(applyHostPolicies(pkg)).rejects.toThrow("apply failed");
    else await applyHostPolicies(pkg);
    const expected = [
      ["Telemetry", "logging"],
      ["TrafficExtension", "channel"],
      ["AuthorizationPolicy", "browser"],
      ["AuthorizationPolicy", "workload"],
      ["RequestAuthentication", "workload"],
      ["EnvoyFilter", "forward"],
    ];
    expect(
      apply.mock.calls.map(([resource]) => [
        resource.kind,
        resource.metadata.name.split("-").at(-1),
      ]),
    ).toEqual(fail ? expected.slice(0, 2) : expected);
    for (const [, options] of apply.mock.calls) expect(options).toEqual({ force: true });
  },
);

it.each([true, false])(
  "retires routes before policies and retries API withdrawal (present=%s)",
  async present => {
    const route = {
      metadata: { name: "route", namespace: "app", uid: "route-uid", resourceVersion: "1" },
      spec: { hosts: ["app.uds.dev"], http: [{ name: "uds-host-auth-pkg-1-0" }] },
    };
    const listRoutes = vi.fn().mockResolvedValue({ items: [route] });
    vi.mocked(K8s).mockImplementation(
      model =>
        ({
          ...query,
          Get: model === IstioVirtualService ? listRoutes : query.Get,
        }) as unknown as ReturnType<typeof K8s>,
    );
    const pkg = hostPackage();
    await expect(cleanupHostAuthentication(pkg)).rejects.toThrow(/VirtualServices/);
    expect(deleteResourceIfUnchanged).toHaveBeenCalledWith(route);
    expect(query.Get).not.toHaveBeenCalled();

    listRoutes
      .mockResolvedValueOnce({ items: [route] })
      .mockResolvedValueOnce({ items: [] })
      .mockResolvedValueOnce({
        items: [
          { ...route, spec: { ...route.spec, hosts: [present ? "app.uds.dev" : "other.uds.dev"] } },
        ],
      });
    const cleanup = cleanupHostAuthentication(pkg);
    if (present) {
      await expect(cleanup).rejects.toThrow("withdrawn from the API");
      expect(query.Get).not.toHaveBeenCalled();
    } else await expect(cleanup).resolves.toBeUndefined();

    listRoutes.mockResolvedValue({ items: [] });
    await cleanupHostAuthentication(pkg);
    expect(query.Get).toHaveBeenCalled();
  },
);

it("waits for stale policies while preserving future and foreign resources", async () => {
  const stale = {
    metadata: { name: "host-auth-pkg-1-0-browser", labels: { "uds/generation": "1" } },
  };
  const future = {
    metadata: { name: "host-auth-pkg-3-0-browser", labels: { "uds/generation": "3" } },
  };
  const foreign = {
    metadata: { name: "host-auth-other-1-0-browser", labels: { "uds/generation": "1" } },
  };
  const pkg = hostPackage();
  pkg.metadata!.generation = 2;
  query.Get.mockResolvedValue({ items: [stale, future, foreign] });
  await expect(purgeHostPolicies(pkg)).rejects.toThrow(/obsolete host policies/);
  expect(deleteResourceIfUnchanged).toHaveBeenCalledExactlyOnceWith(stale);

  query.Get.mockResolvedValue({ items: [future, foreign] });
  await purgeHostPolicies(pkg);
  query.Get.mockResolvedValue({ items: [foreign] });
  await purgeHostPolicies(pkg, true);
  expect(deleteResourceIfUnchanged).toHaveBeenCalledExactlyOnceWith(stale);
  expect(query.WithLabel).toHaveBeenCalledWith("uds/package", "app");
  expect(query.WithLabel).toHaveBeenCalledWith("uds/for", "host-auth");
});
