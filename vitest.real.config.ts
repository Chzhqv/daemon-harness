import { defineConfig } from "vitest/config";

/** Runs the real `claude` CLI: it costs money, so only with DAEMON_REAL_CLAUDE=1 (see test/real/). */
export default defineConfig({
  test: {
    include: ["test/real/**/*.test.ts"],
    globalSetup: ["test/setup/no-notifications.ts", "test/setup/node-version.ts", "test/setup/real-enabled.ts", "test/setup/stray-check.ts"],
    setupFiles: ["test/setup/leak-guard.ts"],
    fileParallelism: false,
    testTimeout: 240_000,
    hookTimeout: 60_000,
  },
});
