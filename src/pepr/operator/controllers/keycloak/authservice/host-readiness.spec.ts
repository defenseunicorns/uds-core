/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { K8s } from "pepr";
import { beforeEach, expect, it, vi } from "vitest";
import { IstioVirtualService } from "../../../crd";
import { publishHostRoute, waitForHostRouteRetirement } from "./host-readiness";

vi.mock("pepr", async importOriginal => ({
  ...(await importOriginal<typeof import("pepr")>()),
  K8s: vi.fn(),
}));
const apply = vi.fn();
const get = vi.fn();
const route: IstioVirtualService = {
  metadata: { name: "app", namespace: "app" },
  spec: { hosts: ["app.uds.dev"], http: [{ name: "uds-host-auth-owner-1-0" }] },
};
beforeEach(() => {
  vi.clearAllMocks();
  apply.mockResolvedValue(undefined);
  get.mockResolvedValue({ items: [] });
  vi.mocked(K8s).mockReturnValue({
    Apply: apply,
    InNamespace: vi.fn().mockReturnThis(),
    Get: get,
  } as unknown as ReturnType<typeof K8s>);
});
it("publishes the route without requiring application or gateway pods", async () => {
  await publishHostRoute(route);
  expect(apply).toHaveBeenCalledWith(route, { force: true });
  expect(get).not.toHaveBeenCalled();
  expect(K8s).toHaveBeenCalledTimes(1);
  expect(K8s).toHaveBeenCalledWith(IstioVirtualService);
});
it("propagates API failures rather than reporting completed reconciliation", async () => {
  apply.mockRejectedValueOnce(new Error("API unavailable"));
  await expect(publishHostRoute(route)).rejects.toThrow("API unavailable");
});
it("does not retire protection while an owned protected route remains in the API", async () => {
  get.mockResolvedValueOnce({ items: [route] });
  await expect(waitForHostRouteRetirement([route], "owner")).rejects.toThrow(
    "withdrawn from the API",
  );
});
it("accepts API withdrawal without checking gateway or application availability", async () => {
  get.mockResolvedValueOnce({ items: [{ ...route, spec: { hosts: ["other.uds.dev"] } }] });
  await expect(waitForHostRouteRetirement([route], "owner")).resolves.toBeUndefined();
});
