import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "test/unit/**/*.test.ts", "app/src/**/*.test.ts"],
    exclude: ["test/acceptance/**", "node_modules/**", "dist/**"],
    testTimeout: 20000,
    globalSetup: ["test/setup/no-notifications.ts", "test/setup/node-version.ts", "test/setup/build.ts", "test/setup/stray-check.ts"],
    setupFiles: ["test/setup/leak-guard.ts"],
  },
});
