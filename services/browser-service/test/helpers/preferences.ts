import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { AppConfig } from "../../src/config.js";
import { loadConfig } from "../../src/config.js";
import type { NetworkPolicy } from "../../src/security/url-policy.js";

/**
 * Shared test configuration.
 *
 * Everything is derived from TEST_DATABASE_URL (falling back to the local
 * development DSN). Tests never use production defaults and never talk to the
 * public internet: the network policy is set to allow only localhost/private
 * targets because every browser test runs against an in-process fixture server.
 */

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://bsvc:bsvc@127.0.0.1:5432/browser_service";

export const TEST_API_KEY = "test-api-key-0123456789abcdef";
export const TEST_WEBHOOK_SECRET = "test-webhook-secret-0123456789";

/**
 * Persistent browser profiles are written to disk. Tests must never share a
 * profile directory with another run (a leftover cookie jar would change what
 * a later test sees), so every test process gets its own temporary root.
 */
export const TEST_BROWSER_STORAGE_DIR =
  process.env.TEST_BROWSER_STORAGE_DIR ?? path.join(os.tmpdir(), `pt-browser-state-${process.pid}`);

export interface TestEnvOptions {
  /** Override individual env vars on top of the defaults. */
  env?: Record<string, string>;
}

/**
 * Builds a config object via the real loadConfig() so tests exercise the same
 * validation the service uses at boot.
 */
export function testConfig(options: TestEnvOptions = {}): AppConfig {
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    // The config schema accepts 1..65535. Tests that do not bind a socket use
    // app.inject(); the acceptance suite overrides this with a free port.
    PORT: "8081",
    HOST: "127.0.0.1",
    DATABASE_URL: TEST_DATABASE_URL,
    DATABASE_POOL_MAX: "6",
    API_KEYS: TEST_API_KEY,
    WEBHOOK_SIGNING_SECRET: TEST_WEBHOOK_SECRET,
    WEBHOOK_DELIVERY_ENABLED: "false",
    SCHEDULER_TICK_MS: "5000",
    // Tests drive ticks directly; staggering is opt-in per test that asserts it.
    SCHEDULER_STAGGER_MS: "0",
    SCHEDULER_ENABLED: "true",
    FIRST_RUN_DELAY_SECONDS: "0",
    MIN_FREQUENCY_SECONDS: "60",
    DEFAULT_MAX_FREQUENCY_SECONDS: "604800",
    MAX_CONCURRENT_EXECUTIONS: "2",
    PER_DOMAIN_MAX_CONCURRENT: "1",
    PER_DOMAIN_MIN_SPACING_MS: "0",
    RETRY_MAX_ATTEMPTS: "3",
    RETRY_BASE_DELAY_SECONDS: "1",
    RETRY_MAX_DELAY_SECONDS: "60",
    BROWSER_HEADLESS: "true",
    BROWSER_NAVIGATION_TIMEOUT_MS: "20000",
    BROWSER_WAIT_AFTER_LOAD_MS: "200",
    BROWSER_MAX_CONTEXTS: "2",
    BROWSER_SANDBOX: "false",
    // Persistent profiles and encrypted session snapshots live in a private
    // per-process directory so one run cannot see another run's cookie jar.
    BROWSER_STORAGE_DIR: TEST_BROWSER_STORAGE_DIR,
    BROWSER_SESSION_SECRET: TEST_WEBHOOK_SECRET,
    BROWSER_SCREENSHOT_ON_FAILURE: "false",
    BROWSER_SCROLL_ENABLED: "false",
    BROWSER_CONSENT_HANDLING: "false",
    BROWSER_PRICE_WAIT_MS: "4000",
    SEARCH_FALLBACK_ENABLED: "false",
    SEARCH_FALLBACK_MAX_ATTEMPTS: "1",
   // Local fixture servers only.
    DOMAIN_ALLOWLIST: "",
    DOMAIN_DENYLIST: "",
    ALLOW_PRIVATE_NETWORK_TARGETS: "true",
    ALLOW_LOCALHOST_TARGETS: "true",
    ALLOW_INSECURE_TARGETS: "true",
    MAX_REDIRECTS: "5",
    BLOCKED_CIDRS: "",
    RATE_LIMIT_PER_MINUTE: "6000",
    RATE_LIMIT_BURST: "1000",
    // Session creation/renewal has its own bucket. Tests create several
    // sessions per file, so the default is generous; the rate-limit tests
    // override these with a small value.
    SESSION_RATE_LIMIT_PER_MINUTE: "600",
    SESSION_RATE_LIMIT_BURST: "200",
    SESSION_SWEEP_MS: "3600000",
    AUDIT_LOG_ENABLED: "true",
    RUN_MIGRATIONS_ON_START: "true",
    ...options.env,
  };
  return loadConfig(env);
}

/** A network policy that permits the in-process fixture server. */
export function testNetworkPolicy(overrides: Partial<NetworkPolicy> = {}): NetworkPolicy {
  return {
    allowlist: [],
    denylist: [],
    allowPrivate: true,
    allowLocalhost: true,
    allowInsecure: true,
    maxRedirects: 5,
    blockedCidrs: [],
    ...overrides,
  };
}

/** Stable fingerprint of an API key, matching src/api/auth.ts. */
export function apiKeyFingerprint(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex").slice(0, 16);
}
