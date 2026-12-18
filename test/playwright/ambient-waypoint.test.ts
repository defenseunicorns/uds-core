/**
 * Copyright 2024-2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

import { expect, test } from "@playwright/test";
import { domain } from "./uds.config";

const url_client_1 = `https://ambient-protected.${domain}`;
const url_client_2 = `https://ambient2-protected.${domain}`;

test.describe.serial("Ambient Waypoint Authentication", () => {
  const clients = [
    { name: "Client 1", url: url_client_1 },
    { name: "Client 2", url: url_client_2 },
  ];

  for (const client of clients) {
    test(`validate ${client.name} ambient waypoint authentication flow with saved session`, async ({
      page,
    }) => {
      // Navigate to the protected URL - should be automatically authenticated
      await test.step(`should load ${client.name} protected URL with saved session`, async () => {
        await page.goto(client.url, { waitUntil: "domcontentloaded" });

        // Verify we settle on the protected page rather than an SSO login redirect
        await expect(page, `Expected ${client.url} without SSO login redirect`).toHaveURL(
          client.url,
          { timeout: 15000 },
        );

        // Wait for the title element to be visible
        const titleElement = page.locator("h2.title");
        await expect(titleElement).toBeVisible({ timeout: 10000 });
        await expect(titleElement).toContainText("httpbin.org", { timeout: 5000 });
      });
    });
  }
});

test.describe.serial("Unauthenticated Access", () => {
  const clients = [
    { name: "Client 1", url: url_client_1 },
    { name: "Client 2", url: url_client_2 },
  ];

  for (const client of clients) {
    test(`should redirect unauthenticated users to login for ${client.name}`, async ({
      browser,
    }) => {
      // Create a new browser context without any stored authentication
      const context = await browser.newContext({
        storageState: undefined, // Ensures no saved auth state
        permissions: [], // Clear any permissions that might bypass auth
      });

      // Create a new page in this context
      const page = await context.newPage();

      try {
        // Navigate to the protected URL - this should trigger the authentication flow
        await page.goto(client.url, { waitUntil: "domcontentloaded" });

        // Wait for redirect to the SSO login page with OAuth2/OIDC parameters
        await expect(page).toHaveURL(
          url =>
            url.hostname === `sso.${domain}` &&
            url.pathname === "/realms/uds/protocol/openid-connect/auth" &&
            url.searchParams.has("client_id") &&
            url.searchParams.get("response_type") === "code",
          { timeout: 15000 },
        );

        // Verify SSO login form elements are present
        await expect(page.locator('input[name="username"]')).toBeVisible();
        await expect(page.locator('input[name="password"]')).toBeVisible();
      } finally {
        // Clean up
        await context.close();
      }
    });
  }
});
