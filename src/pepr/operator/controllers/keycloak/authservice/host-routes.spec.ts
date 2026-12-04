/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { K8s } from "pepr";
import { beforeEach, expect, it, vi } from "vitest";
import { IstioVirtualService } from "../../../crd";
import { waitForHostRouteRetirement } from "./host-routes";

vi.mock("pepr", async importOriginal => ({
  ...(await importOriginal<typeof import("pepr")>()),
  K8s: vi.fn(),
}));
const get = vi.fn();
const route: IstioVirtualService = {
  metadata: { name: "app", namespace: "app" },
  spec: { hosts: ["app.uds.dev"], http: [{ name: "uds-host-auth-owner-1-0" }] },
};
beforeEach(() => {
  vi.clearAllMocks();
  get.mockResolvedValue({ items: [] });
  vi.mocked(K8s).mockReturnValue({
    InNamespace: vi.fn().mockReturnThis(),
    Get: get,
  } as unknown as ReturnType<typeof K8s>);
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
