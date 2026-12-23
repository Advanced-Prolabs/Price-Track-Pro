import { defineConfig, devices } from "@playwright/test";
import { env } from "../../tests/db/helpers";
const web = { NEXT_PUBLIC_SUPABASE_URL: env.API_URL, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: env.PUBLISHABLE_KEY, SUPABASE_SECRET_KEY: env.SECRET_KEY, NEXT_PUBLIC_APP_URL: "http://127.0.0.1:3000", NEXT_PUBLIC_SMS_ENABLED: "true", NEXT_TELEMETRY_DISABLED: "1",
  STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_WEBHOOK_SECRET: "whsec_test", STRIPE_API_BASE: "http://127.0.0.1:8095" };
// Shows what the extension's background program asks for, so that a test can prove that something was never sent.
process.env.PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS = "1";
export default defineConfig({
  testDir: "./e2e", timeout: 120_000, expect: { timeout: 15_000 }, workers: 1, reporter: "list",
  use: { baseURL: "http://127.0.0.1:3000", screenshot: "only-on-failure", locale: "en-AU" },
  projects: [{ name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1360, height: 900 } } }],
  webServer: [
    { command: "bash ../../tests/e2e/start.sh", url: "http://127.0.0.1:8091", reuseExistingServer: !process.env.CI, stdout: "pipe", timeout: 60_000 },
    { command: "node --import tsx ../../tests/billing/serve.ts", url: "http://127.0.0.1:8095/health", reuseExistingServer: !process.env.CI, timeout: 30_000 },
    { command: "pnpm build && next start -H 127.0.0.1", url: "http://127.0.0.1:3000/api/health", reuseExistingServer: !process.env.CI, env: web, timeout: 180_000 },
  ],
});
