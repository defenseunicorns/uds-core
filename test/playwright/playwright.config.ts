/**
 * Copyright 2024-2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

import { defineConfig, devices } from "@playwright/test";

export const playwrightDir = ".playwright";
export const authFile = `${playwrightDir}/auth/user.json`;

/**
 * Resolve Playwright worker concurrency:
 * - Honor explicit PLAYWRIGHT_WORKERS override when set to a positive integer
 * - Cap at 4 in CI to avoid saturating 4-8 core k3d runners with excessive Chromium instances
 * - Defer to Playwright's CPU-scaled default locally
 */
function resolveWorkers(): number | undefined {
  if (process.env.PLAYWRIGHT_WORKERS) {
    const parsed = Number.parseInt(process.env.PLAYWRIGHT_WORKERS, 10);
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return process.env.CI ? 4 : undefined;
}

/**
 * See https://playwright.dev/docs/test-configuration.
 */
export default defineConfig({
  fullyParallel: true,
  forbidOnly: !!process.env.CI, // fail CI if you accidentally leave `test.only` in source
  retries: 1,
  workers: resolveWorkers(),
  timeout: 45000, // 45 second timeout for tests
  reporter: [
    // Reporter to use. See https://playwright.dev/docs/test-reporters
    ["html", { outputFolder: `${playwrightDir}/reports`, open: "never" }],
  ],

  outputDir: `${playwrightDir}/output`,

  // ignore running private pki tests from top level to avoid failures
  testIgnore: ["**/private-pki/**"],

  use: {
    trace: "retain-on-failure", // save trace for failed tests. See https://playwright.dev/docs/trace-viewer#opening-the-trace
  },

  projects: [
    { name: "setup", testMatch: /.*\.setup\.ts/ }, // authentication

    ...["Desktop Chrome"].map(p => ({
      name: devices[p].defaultBrowserType,
      dependencies: ["setup"],
      use: {
        ...devices[p],
        storageState: authFile,
      },
    })),
  ],
});
