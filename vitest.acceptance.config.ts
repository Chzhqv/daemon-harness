import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/acceptance/**/*.test.ts"],
    pool: "forks",
    fileParallelism: false,
    maxWorkers: 1,
    testTimeout: 120000,
    hookTimeout: 60000,
    globalSetup: ["test/setup/no-notifications.ts", "test/setup/node-version.ts", "test/setup/stray-check.ts"],
  },
});
