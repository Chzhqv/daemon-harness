import { defineConfig } from "vitest/config";

/** The escape tests: the stray oracle's own test, and the probes of what a member's process can outlive. */
export default defineConfig({
  test: {
    include: ["test/escape/**/*.test.ts"],
    globalSetup: ["test/setup/no-notifications.ts", "test/setup/node-version.ts", "test/setup/stray-check.ts"],
    setupFiles: ["test/setup/leak-guard.ts"],
    fileParallelism: false,
    testTimeout: 60_000,
  },
});
