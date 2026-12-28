/**
 * Copyright 2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */
import { expect, test, type Page } from "@playwright/test";
import { domain } from "./uds.config";

test.use({ storageState: { cookies: [], origins: [] }, trace: "off" });

async function signInToHost(
  page: Page,
  mode: string,
  beforeLogin?: (origin: string) => Promise<void>,
): Promise<string> {
  const origin = `https://browser-protected-${mode}.${domain}`;
  await page.goto(origin + "/headers");
  await expect(page).toHaveURL(
    url =>
      url.hostname === `sso.${domain}` &&
      url.searchParams.get("client_id") === `host-auth-browser-${mode}` &&
      url.searchParams.get("redirect_uri") === origin + "/authservice/callback",
  );
  await beforeLogin?.(origin);
  const callback = page.waitForRequest(req => {
    const url = new URL(req.url());
    return (
      url.origin === origin &&
      url.pathname === "/authservice/callback" &&
      url.searchParams.has("code") &&
      url.searchParams.has("state")
    );
  });
  await page.getByLabel("Username or email").fill(process.env.UDS_TEST_USERNAME ?? "doug");
  await page.getByLabel("Password").fill(process.env.UDS_TEST_PASSWORD ?? "unicorn123!@#UN");
  await page.getByRole("button", { name: "Sign In" }).click();
  await callback;
  await expect(page).toHaveURL(origin + "/headers");
  return origin;
}

for (const mode of ["ambient", "sidecar", "ambient-forward", "sidecar-forward"]) {
  test.describe(`host authentication in ${mode}`, () => {
    test("authenticates through the callback and honors the token forwarding setting", async ({
      page,
    }) => {
      const cookieName = `__Host-host-auth-browser-${mode}-authservice-session-id-cookie`;
      const assertAppHeaders = async (origin: string, path: string) => {
        const response = await page.request.get(origin + path, {
          headers: { Authorization: "Basic YXBwOnRlc3Q=" },
          maxRedirects: 0,
        });
        expect(response.status()).toBe(200);
        const headers = new Headers((await response.json()).headers);
        expect(headers.get("authorization")).toBe("Basic YXBwOnRlc3Q=");
        expect(
          (headers.get("cookie") ?? "").includes(cookieName + "="),
          "platform cookie reached app",
        ).toBe(false);
        expect(headers.get("cookie")).toContain("app-session=cookie=value==");
        for (const name of ["x-uds-machine-token", "x-uds-machine-presenter"])
          expect(headers.has(name)).toBe(false);
        const token = headers.get("x-uds-authservice-token");
        const forwarded = mode.endsWith("-forward") && path === "/headers";
        expect(Boolean(token), "platform token forwarding").toBe(forwarded);
        if (forwarded) {
          const claims = JSON.parse(
            Buffer.from(token!.replace(/^Bearer /, "").split(".")[1], "base64url").toString(),
          );
          expect([claims.aud].flat()).toContain(`host-auth-browser-${mode}`);
          expect(claims.azp).toBe(`host-auth-browser-${mode}`);
          expect(claims.exp > Date.now() / 1000).toBe(true);
          const other = `https://browser-protected-${mode.startsWith("ambient") ? "sidecar" : "ambient"}.${domain}`;
          const replay = await page.request.get(other + "/headers", {
            headers: { "x-uds-authservice-token": token! },
            maxRedirects: 0,
          });
          expect([302, 303]).toContain(replay.status());
        }
      };
      const origin = await signInToHost(page, mode, async origin => {
        expect(
          (await page.context().cookies(origin)).some(cookie => cookie.name === cookieName),
        ).toBe(true);
        await page
          .context()
          .addCookies([
            { name: "app-session", value: "cookie=value==", url: origin, secure: true },
          ]);
        await assertAppHeaders(origin, "/anything/native");
      });
      expect(
        (await page.context().cookies(origin)).some(cookie => cookie.name === cookieName),
      ).toBe(true);
      await assertAppHeaders(origin, "/headers");
      await assertAppHeaders(origin, "/anything/native");
      const logout = await page.request.get(origin + "/logout", { maxRedirects: 0 });
      expect([302, 303]).toContain(logout.status());
      expect(
        (await page.context().cookies(origin)).some(cookie => cookie.name === cookieName),
      ).toBe(false);
      expect([302, 303]).toContain(
        (await page.request.get(origin + "/headers", { maxRedirects: 0 })).status(),
      );
      await assertAppHeaders(origin, "/anything/native");
    });
  });
}
