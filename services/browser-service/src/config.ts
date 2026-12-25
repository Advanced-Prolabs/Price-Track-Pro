import { z } from "zod";
import { ConfigError } from "./config-error.js";
import { parseDatabaseUrl } from "./database-config.js";

export { ConfigError };

/**
 * Runtime configuration. Everything is environment driven so the service can run
 * unchanged in Docker Compose, a single VM or a managed container platform.
 */

const csv = (value: string): string[] =>
  value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

const bool = (fallback: boolean) =>
  z
    .string()
    .optional()
    .transform((value) => {
      if (value === undefined || value === "") return fallback;
      return ["1", "true", "yes", "on"].includes(value.toLowerCase());
    });

const int = (fallback: number, min: number, max: number) =>
  z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value.trim() === "") return fallback;
      if (!/^-?\d+$/.test(value.trim())) {
        ctx.addIssue({ code: "custom", message: `expected an integer, received "${value}"` });
        return z.NEVER;
      }
      const parsed = Number.parseInt(value, 10);
      if (parsed < min || parsed > max) {
        ctx.addIssue({ code: "custom", message: `expected ${min}..${max}, received ${parsed}` });
        return z.NEVER;
      }
      return parsed;
    });

const float = (fallback: number, min: number, max: number) =>
  z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value.trim() === "") return fallback;
      const parsed = Number(value.trim());
      if (!Number.isFinite(parsed)) {
        ctx.addIssue({ code: "custom", message: `expected a number, received "${value}"` });
        return z.NEVER;
      }
      if (parsed < min || parsed > max) {
        ctx.addIssue({ code: "custom", message: `expected ${min}..${max}, received ${parsed}` });
        return z.NEVER;
      }
      return parsed;
    });

const Schema = z.object({
  NODE_ENV: z.string().default("production"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  PORT: int(8080, 1, 65535),
  HOST: z.string().default("0.0.0.0"),

  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  DATABASE_POOL_MAX: int(10, 1, 200),
  DATABASE_SSL: bool(false),

  /** Comma separated list of accepted API keys. First entry is the primary key. */
  API_KEYS: z.string().min(1, "API_KEYS is required"),
  /** HMAC-SHA256 secret used to sign outbound webhook payloads. */
  WEBHOOK_SIGNING_SECRET: z.string().min(16, "WEBHOOK_SIGNING_SECRET must be at least 16 characters"),
  /** Optional secondary secret accepted during rotation. */
  WEBHOOK_SIGNING_SECRET_PREVIOUS: z.string().optional(),

  /** Scheduling. */
  SCHEDULER_TICK_MS: int(5000, 100, 600000),
  RUN_MIGRATIONS_ON_START: bool(true),
  FIRST_RUN_DELAY_SECONDS: int(15, 0, 3600),
  SCHEDULER_BATCH_SIZE: int(25, 1, 500),
  SCHEDULER_LEASE_SECONDS: int(120, 10, 3600),
  SCHEDULER_ENABLED: bool(true),
  /** Gap between enqueued monitors that became due together, so a batch is not a burst. */
  SCHEDULER_STAGGER_MS: int(1500, 0, 600000),
  MIN_FREQUENCY_SECONDS: int(60, 10, 86400),
  DEFAULT_MAX_FREQUENCY_SECONDS: int(604800, 60, 2592000),

  /** Execution concurrency and politeness. */
  MAX_CONCURRENT_EXECUTIONS: int(2, 1, 64),
  PER_DOMAIN_MAX_CONCURRENT: int(1, 1, 16),
  PER_DOMAIN_MIN_SPACING_MS: int(3000, 0, 600000),
  RETRY_MAX_ATTEMPTS: int(3, 1, 20),
  RETRY_BASE_DELAY_SECONDS: int(30, 1, 3600),
  RETRY_MAX_DELAY_SECONDS: int(3600, 10, 86400),
  /** Fraction (0..1) of the computed backoff added as positive jitter. 0 disables jitter. */
  RETRY_JITTER_RATIO: float(0.2, 0, 1),

  /** Browser engine. */
  BROWSER_HEADLESS: bool(true),
  BROWSER_NAVIGATION_TIMEOUT_MS: int(45000, 1000, 300000),
  BROWSER_WAIT_AFTER_LOAD_MS: int(1500, 0, 60000),
  BROWSER_MAX_CONTEXTS: int(2, 1, 16),
  BROWSER_SANDBOX: bool(true),
  BROWSER_PROXY_URL: z.string().optional(),
  BROWSER_STORAGE_DIR: z.string().default("./.browser-state"),
  /** Persistent per-retailer profile (cookies, localStorage, cache survive restart). */
  BROWSER_PERSISTENT_CONTEXT: bool(true),
  /** Key material for encrypting stored session snapshots. Falls back to the webhook secret. */
  BROWSER_SESSION_SECRET: z.string().optional(),
  /** How many persistent profiles may stay open (LRU-evicted beyond this). */
  BROWSER_PROFILE_MAX_COUNT: int(4, 1, 64),
  /** A profile directory untouched for longer than this is pruned. */
  BROWSER_PROFILE_RETENTION_SECONDS: int(604800, 3600, 7776000),
  /** A retailer session is considered expired after this long without a successful navigation. */
  BROWSER_SESSION_TTL_SECONDS: int(86400, 60, 2592000),
  /** Where failure screenshots and other diagnostic evidence are written. */
  BROWSER_DIAGNOSTICS_DIR: z.string().optional(),
  BROWSER_SCREENSHOT_ON_FAILURE: bool(true),
  /** Scroll the page so lazy-loaded price blocks render. */
  BROWSER_SCROLL_ENABLED: bool(true),
  /** Accept an ordinary cookie/consent banner when one is present. Never a challenge. */
  BROWSER_CONSENT_HANDLING: bool(true),
  /** How long to wait for a price element after load. */
  BROWSER_PRICE_WAIT_MS: int(6000, 0, 60000),

  /** Search engine fallback used only when the direct page cannot be read. */
  SEARCH_FALLBACK_ENABLED: bool(true),
  SEARCH_FALLBACK_MAX_ATTEMPTS: int(2, 0, 5),
  SEARCH_ENGINE_URL: z.string().default("https://www.google.com/search?q={query}"),
  GOOGLE_CSE_API_KEY: z.string().optional(),
  GOOGLE_CSE_ID: z.string().optional(),
  /** Median market price for identical product titles. Never written as an observed price. */
  MARKET_PRICE_REFERENCE_ENABLED: bool(false),

  /** Network policy. */
  DOMAIN_ALLOWLIST: z.string().optional().default(""),
  DOMAIN_DENYLIST: z.string().optional().default(""),
  ALLOW_PRIVATE_NETWORK_TARGETS: bool(false),
  ALLOW_LOCALHOST_TARGETS: bool(false),
  /** Test-only escape hatch used by the mocked retailer fixtures. */
  ALLOW_INSECURE_TARGETS: bool(false),
  MAX_REDIRECTS: int(5, 0, 20),
  /** Optional extra CIDR ranges that must be refused. */
  BLOCKED_CIDRS: z.string().optional().default(""),

  /** Webhook delivery. */
  WEBHOOK_DELIVERY_ENABLED: bool(true),
  WEBHOOK_TIMEOUT_MS: int(10000, 500, 120000),
  WEBHOOK_MAX_ATTEMPTS: int(6, 1, 50),
  WEBHOOK_BASE_DELAY_SECONDS: int(30, 1, 3600),
  WEBHOOK_MAX_DELAY_SECONDS: int(3600, 10, 86400),
  WEBHOOK_BATCH_SIZE: int(20, 1, 500),
  WEBHOOK_POLL_MS: int(2000, 200, 120000),
  WEBHOOK_DEAD_LETTER_AFTER_ATTEMPTS: int(6, 1, 50),
  /** Fraction (0..1) of the delivery backoff added as positive jitter. */
  WEBHOOK_JITTER_RATIO: float(0.2, 0, 1),
  /** How long a delivery worker holds a claimed attempt before it may be reclaimed. */
  WEBHOOK_LEASE_SECONDS: int(60, 5, 3600),

  /**
   * The main Price Track application's supplier receiver.
   *
   * Price Track exposes POST <url>/api/webhooks/prices/<supplierId>, signed with
   * the per-supplier key it issued. Delivery to that contract is only enabled
   * when the URL, the supplier id and the supplier key are all configured; the
   * key is the credential and is never logged.
   */
  PRICE_TRACK_API_URL: z.string().optional().default(""),
  PRICE_TRACK_SUPPLIER_ID: z.string().optional().default(""),
  PRICE_TRACK_SUPPLIER_SECRET: z.string().optional().default(""),

  /** API protection. */
  RATE_LIMIT_PER_MINUTE: int(120, 1, 100000),
  RATE_LIMIT_BURST: int(40, 1, 100000),
  /** Session creation and renewal are slower and heavier; they get their own bucket. */
  SESSION_RATE_LIMIT_PER_MINUTE: int(12, 1, 1000),
  SESSION_RATE_LIMIT_BURST: int(4, 1, 1000),
  /** How often the session lifecycle sweep runs (expiry, cleanup, retention). */
  SESSION_SWEEP_MS: int(300000, 60000, 3600000),
  AUDIT_LOG_ENABLED: bool(true),
  RETENTION_DAYS: int(180, 1, 3650),
});

export type RawConfig = z.input<typeof Schema>;

export interface AppConfig {
  nodeEnv: string;
  logLevel: string;
  port: number;
  host: string;
  database: { url: string; poolMax: number; ssl: boolean };
  apiKeys: string[];
  webhook: {
    signingSecret: string;
    previousSigningSecret?: string;
    deliveryEnabled: boolean;
    timeoutMs: number;
    maxAttempts: number;
    baseDelaySeconds: number;
    maxDelaySeconds: number;
    batchSize: number;
    pollMs: number;
    deadLetterAfterAttempts: number;
    jitterRatio: number;
    leaseSeconds: number;
  };
  /** The main Price Track application's supplier receiver contract. */
  priceTrack: {
    apiUrl: string;
    supplierId: string;
    supplierSecret: string;
    /** True only when the URL, supplier id and supplier key are all present. */
    enabled: boolean;
  };
  migrateOnStart: boolean;
  scheduler: {
    tickMs: number;
    firstRunDelaySeconds: number;
    batchSize: number;
    leaseSeconds: number;
    enabled: boolean;
    staggerMs: number;
    minFrequencySeconds: number;
    maxFrequencySeconds: number;
  };
  execution: {
    maxConcurrent: number;
    perDomainMaxConcurrent: number;
    perDomainMinSpacingMs: number;
    retryMaxAttempts: number;
    retryBaseDelaySeconds: number;
    retryMaxDelaySeconds: number;
    retryJitterRatio: number;
  };
  browser: {
    headless: boolean;
    navigationTimeoutMs: number;
    waitAfterLoadMs: number;
    maxContexts: number;
    sandbox: boolean;
    proxyUrl?: string;
    storageDir: string;
    /** Persistent per-retailer contexts and encrypted session snapshots. */
    persistent: boolean;
    sessionSecret: string;
    profileMaxCount: number;
    profileRetentionSeconds: number;
    sessionTtlSeconds: number;
    diagnosticsDir: string;
    screenshotOnFailure: boolean;
    scrollEnabled: boolean;
    consentHandling: boolean;
    priceWaitMs: number;
  };
  search: {
    fallbackEnabled: boolean;
    maxAttempts: number;
    engineUrl: string;
    cseApiKey?: string;
    cseId?: string;
    marketPriceReferenceEnabled: boolean;
  };
  network: {
    allowlist: string[];
    denylist: string[];
    allowPrivate: boolean;
    allowLocalhost: boolean;
    allowInsecure: boolean;
    maxRedirects: number;
    blockedCidrs: string[];
  };
  rateLimit: { perMinute: number; burst: number; sessionPerMinute: number; sessionBurst: number };
  /** How often the session lifecycle sweep runs. */
  sessionSweepMs: number;
  auditLogEnabled: boolean;
  retentionDays: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = Schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new ConfigError(`Invalid configuration: ${issues}`);
  }
  const v = parsed.data;

  const apiKeys = csv(v.API_KEYS);
  if (apiKeys.length === 0) throw new ConfigError("API_KEYS must contain at least one key");
  for (const key of apiKeys) {
    if (key.length < 16) {
      throw new ConfigError("Every API key must be at least 16 characters long");
    }
  }

  return {
    nodeEnv: v.NODE_ENV,
    logLevel: v.LOG_LEVEL,
    port: v.PORT,
    host: v.HOST,
    database: {
      url: parseDatabaseUrl(v.DATABASE_URL),
      poolMax: v.DATABASE_POOL_MAX,
      ssl: v.DATABASE_SSL,
    },
    apiKeys,
    webhook: {
      signingSecret: v.WEBHOOK_SIGNING_SECRET,
      previousSigningSecret: v.WEBHOOK_SIGNING_SECRET_PREVIOUS || undefined,
      deliveryEnabled: v.WEBHOOK_DELIVERY_ENABLED,
      timeoutMs: v.WEBHOOK_TIMEOUT_MS,
      maxAttempts: v.WEBHOOK_MAX_ATTEMPTS,
      baseDelaySeconds: v.WEBHOOK_BASE_DELAY_SECONDS,
      maxDelaySeconds: v.WEBHOOK_MAX_DELAY_SECONDS,
      batchSize: v.WEBHOOK_BATCH_SIZE,
      pollMs: v.WEBHOOK_POLL_MS,
      deadLetterAfterAttempts: v.WEBHOOK_DEAD_LETTER_AFTER_ATTEMPTS,
      jitterRatio: v.WEBHOOK_JITTER_RATIO,
      leaseSeconds: v.WEBHOOK_LEASE_SECONDS,
    },
    priceTrack: {
      apiUrl: v.PRICE_TRACK_API_URL.trim().replace(/\/+$/, ""),
      supplierId: v.PRICE_TRACK_SUPPLIER_ID.trim(),
      supplierSecret: v.PRICE_TRACK_SUPPLIER_SECRET.trim(),
      enabled:
        v.PRICE_TRACK_API_URL.trim().length > 0 &&
        v.PRICE_TRACK_SUPPLIER_ID.trim().length > 0 &&
        v.PRICE_TRACK_SUPPLIER_SECRET.trim().length > 0,
    },
    migrateOnStart: v.RUN_MIGRATIONS_ON_START,
    scheduler: {
      tickMs: v.SCHEDULER_TICK_MS,
      firstRunDelaySeconds: v.FIRST_RUN_DELAY_SECONDS,
      batchSize: v.SCHEDULER_BATCH_SIZE,
      leaseSeconds: v.SCHEDULER_LEASE_SECONDS,
      enabled: v.SCHEDULER_ENABLED,
      staggerMs: v.SCHEDULER_STAGGER_MS,
      minFrequencySeconds: v.MIN_FREQUENCY_SECONDS,
      maxFrequencySeconds: v.DEFAULT_MAX_FREQUENCY_SECONDS,
    },
    execution: {
      maxConcurrent: v.MAX_CONCURRENT_EXECUTIONS,
      perDomainMaxConcurrent: v.PER_DOMAIN_MAX_CONCURRENT,
      perDomainMinSpacingMs: v.PER_DOMAIN_MIN_SPACING_MS,
      retryMaxAttempts: v.RETRY_MAX_ATTEMPTS,
      retryBaseDelaySeconds: v.RETRY_BASE_DELAY_SECONDS,
      retryMaxDelaySeconds: v.RETRY_MAX_DELAY_SECONDS,
      retryJitterRatio: v.RETRY_JITTER_RATIO,
    },
    browser: {
      headless: v.BROWSER_HEADLESS,
      navigationTimeoutMs: v.BROWSER_NAVIGATION_TIMEOUT_MS,
      waitAfterLoadMs: v.BROWSER_WAIT_AFTER_LOAD_MS,
      maxContexts: v.BROWSER_MAX_CONTEXTS,
      sandbox: v.BROWSER_SANDBOX,
      proxyUrl: v.BROWSER_PROXY_URL || undefined,
      storageDir: v.BROWSER_STORAGE_DIR,
      persistent: v.BROWSER_PERSISTENT_CONTEXT,
      // Stored session material must stay decryptable across restarts, so the
      // key may not be random per process. Without a dedicated secret the
      // webhook signing secret (already a required, stable secret) is used.
      sessionSecret: v.BROWSER_SESSION_SECRET || v.WEBHOOK_SIGNING_SECRET,
      profileMaxCount: v.BROWSER_PROFILE_MAX_COUNT,
      profileRetentionSeconds: v.BROWSER_PROFILE_RETENTION_SECONDS,
      sessionTtlSeconds: v.BROWSER_SESSION_TTL_SECONDS,
      diagnosticsDir: v.BROWSER_DIAGNOSTICS_DIR || `${v.BROWSER_STORAGE_DIR.replace(/\/+$/, "")}/diagnostics`,
      screenshotOnFailure: v.BROWSER_SCREENSHOT_ON_FAILURE,
      scrollEnabled: v.BROWSER_SCROLL_ENABLED,
      consentHandling: v.BROWSER_CONSENT_HANDLING,
      priceWaitMs: v.BROWSER_PRICE_WAIT_MS,
    },
    search: {
      fallbackEnabled: v.SEARCH_FALLBACK_ENABLED,
      maxAttempts: v.SEARCH_FALLBACK_MAX_ATTEMPTS,
      engineUrl: v.SEARCH_ENGINE_URL,
      cseApiKey: v.GOOGLE_CSE_API_KEY || undefined,
      cseId: v.GOOGLE_CSE_ID || undefined,
      marketPriceReferenceEnabled: v.MARKET_PRICE_REFERENCE_ENABLED,
    },
    network: {
      allowlist: csv(v.DOMAIN_ALLOWLIST),
      denylist: csv(v.DOMAIN_DENYLIST),
      allowPrivate: v.ALLOW_PRIVATE_NETWORK_TARGETS,
      allowLocalhost: v.ALLOW_LOCALHOST_TARGETS,
      allowInsecure: v.ALLOW_INSECURE_TARGETS,
      maxRedirects: v.MAX_REDIRECTS,
      blockedCidrs: csv(v.BLOCKED_CIDRS),
    },
    rateLimit: {
      perMinute: v.RATE_LIMIT_PER_MINUTE,
      burst: v.RATE_LIMIT_BURST,
      sessionPerMinute: v.SESSION_RATE_LIMIT_PER_MINUTE,
      sessionBurst: v.SESSION_RATE_LIMIT_BURST,
    },
    sessionSweepMs: v.SESSION_SWEEP_MS,
    auditLogEnabled: v.AUDIT_LOG_ENABLED,
    retentionDays: v.RETENTION_DAYS,
  };
}
