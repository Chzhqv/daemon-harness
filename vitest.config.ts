import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "test/unit/**/*.test.ts"],
    exclude: ["test/acceptance/**", "node_modules/**", "dist/**"],
    testTimeout: 20000,
  },
});
