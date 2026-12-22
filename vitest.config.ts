import { defineConfig } from "vitest/config";
const project = (name: string, include: string[], extra = {}) => ({ test: { name, include, ...extra } });
export default defineConfig({
  test: {
    projects: [
      project("engine", ["packages/engine/test/**/*.test.ts"]),
      project("extractor", ["apps/extractor/test/**/*.test.ts"], { testTimeout: 40_000, hookTimeout: 40_000 }),
      project("web", ["apps/web/test/**/*.test.ts"]),
      project("db", ["tests/db/**/*.test.ts"], { fileParallelism: false, testTimeout: 30_000, hookTimeout: 60_000 }),
      project("worker", ["apps/worker/test/**/*.test.ts"], { fileParallelism: false, testTimeout: 60_000, hookTimeout: 60_000 }),
    ],
  },
});
