import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      { test: { name: "unit", include: ["test/unit/**/*.test.ts"] } },
      { test: { name: "integration", include: ["test/integration/**/*.test.ts"], fileParallelism: false, testTimeout: 60_000, hookTimeout: 120_000 } },
      { test: { name: "acceptance", include: ["test/acceptance/**/*.test.ts"], fileParallelism: false, testTimeout: 300_000, hookTimeout: 180_000 } },
    ],
  },
});
