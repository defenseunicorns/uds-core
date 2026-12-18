/**
 * Copyright 2025-2026 Defense Unicorns
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-Defense-Unicorns-Commercial
 */

import { configDefaults, defineConfig } from "vitest/config";

const skipFleetAdmin = process.env.SKIP_FLEET_ADMIN === "true";
const skipIntegration = process.env.SKIP_INTEGRATION === "true";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    globalSetup: ["./vitest.setup.js"],
    teardownTimeout: 30000,
    include: ["**/*.spec.ts"],
    exclude: [
      ...configDefaults.exclude,
      "trust-bundle/**",
      ...(skipIntegration ? ["**/*integration*"] : []),
      ...(skipFleetAdmin ? ["**/keycloak-fleet-admin.spec.ts"] : []),
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      exclude: ["**/node_modules/**"],
    },
  },
});
