import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/acceptance/**/*.test.ts"],
    pool: "forks",
    fileParallelism: false,
    maxWorkers: 1,
    testTimeout: 120000,
    hookTimeout: 60000,
  },
});
