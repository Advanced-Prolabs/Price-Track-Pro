import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
// Lets the database tests load the website's server modules, which Next.js normally resolves.
const web = { resolve: { alias: { "@": fileURLToPath(new URL("./apps/web/src", import.meta.url)), "server-only": fileURLToPath(new URL("./tests/billing/empty.ts", import.meta.url)) } } };
const project = (name: string, include: string[], extra = {}) => ({ test: { name, include, ...extra } });
// The analyst tests own their database (tests/analyst/global.ts) and run the website's real receiver route on top of it.
const analyst = { resolve: { alias: { ...web.resolve.alias, "@supabase/supabase-js": fileURLToPath(new URL("./tests/analyst/supabase-pg.ts", import.meta.url)) } } };
export default defineConfig({
  test: {
    projects: [
      project("engine", ["packages/engine/test/**/*.test.ts"]),
      project("extractor", ["apps/extractor/test/**/*.test.ts"], { testTimeout: 40_000, hookTimeout: 40_000 }),
      project("web", ["apps/web/test/**/*.test.ts"]),
      { ...project("db", ["tests/db/**/*.test.ts"], { globalSetup: ["tests/db/teardown.ts"], fileParallelism: false, testTimeout: 30_000, hookTimeout: 60_000 }), ...web },
      project("worker", ["apps/worker/test/**/*.test.ts"], { globalSetup: ["tests/db/teardown.ts"], fileParallelism: false, testTimeout: 60_000, hookTimeout: 60_000 }),
      { ...project("analyst", ["tests/analyst/**/*.test.ts"], { globalSetup: ["tests/analyst/global.ts"], fileParallelism: false, testTimeout: 90_000, hookTimeout: 90_000 }), ...analyst },
    ],
  },
});
