import { describe, expect, it } from "vitest";
import { loadConfig, ConfigError } from "../../src/config.js";
import { loadDatabaseConfig, parseDatabaseUrl } from "../../src/database-config.js";

/**
 * Configuration independence.
 *
 * The migration and seed CLIs must work from `DATABASE_URL` alone. The API
 * server must keep requiring its security settings. These assertions exercise
 * the real loaders (no mocks), so a regression in the schema split fails here.
 */

const DATABASE_ENV: NodeJS.ProcessEnv = {
  LOG_LEVEL: "silent",
  DATABASE_URL: "postgres://bsvc:bsvc@127.0.0.1:5432/browser_service",
};

const API_ENV: NodeJS.ProcessEnv = {
  ...DATABASE_ENV,
  API_KEYS: "test-api-key-0123456789abcdef",
  WEBHOOK_SIGNING_SECRET: "test-webhook-secret-0123456789",
};

describe("database-only configuration", () => {
  it("loads with DATABASE_URL alone and no API or webhook secrets", () => {
    const config = loadDatabaseConfig(DATABASE_ENV);
    expect(config.database.url).toBe("postgres://bsvc:bsvc@127.0.0.1:5432/browser_service");
    expect(config.database.poolMax).toBe(2);
    expect(config.database.ssl).toBe(false);
    expect(config.logLevel).toBe("silent");
  });

  it("does not require API_KEYS", () => {
    const env = { ...DATABASE_ENV };
    delete env.API_KEYS;
    expect(() => loadDatabaseConfig(env)).not.toThrow();
  });

  it("does not require WEBHOOK_SIGNING_SECRET", () => {
    const env = { ...DATABASE_ENV };
    delete env.WEBHOOK_SIGNING_SECRET;
    expect(() => loadDatabaseConfig(env)).not.toThrow();
  });

  it("honours the pool and SSL overrides", () => {
    const config = loadDatabaseConfig({ ...DATABASE_ENV, DATABASE_POOL_MAX: "7", DATABASE_SSL: "true" });
    expect(config.database.poolMax).toBe(7);
    expect(config.database.ssl).toBe(true);
  });

  it("rejects a missing DATABASE_URL with a clear message", () => {
    expect(() => loadDatabaseConfig({ LOG_LEVEL: "silent" })).toThrow(ConfigError);
    expect(() => loadDatabaseConfig({ LOG_LEVEL: "silent" })).toThrow(/DATABASE_URL is required/);
  });

  it("rejects an out-of-range pool size", () => {
    expect(() => loadDatabaseConfig({ ...DATABASE_ENV, DATABASE_POOL_MAX: "0" })).toThrow(/DATABASE_POOL_MAX/);
    expect(() => loadDatabaseConfig({ ...DATABASE_ENV, DATABASE_POOL_MAX: "999" })).toThrow(/DATABASE_POOL_MAX/);
  });
});

describe("parseDatabaseUrl", () => {
  it.each([
    "not-a-url",
    "mysql://user:pass@localhost:3306/db",
    "redis://localhost:6379/0",
    "https://example.com/db",
  ])("rejects %s", (value) => {
    expect(() => parseDatabaseUrl(value)).toThrow(ConfigError);
  });

  it("rejects a URL without a host", () => {
    expect(() => parseDatabaseUrl("postgres:///browser_service")).toThrow(/must include a host/);
  });

  it("rejects a URL without a database name", () => {
    expect(() => parseDatabaseUrl("postgres://bsvc:bsvc@127.0.0.1:5432")).toThrow(/database name/);
  });

  it("rejects an empty value", () => {
    expect(() => parseDatabaseUrl("   ")).toThrow(/DATABASE_URL is required/);
  });

  it("accepts postgres:// and postgresql:// URLs with a port and query string", () => {
    expect(parseDatabaseUrl("postgres://u:p@h:5432/db")).toBe("postgres://u:p@h:5432/db");
    expect(parseDatabaseUrl("postgresql://u:p@h/db?sslmode=require")).toBe("postgresql://u:p@h/db?sslmode=require");
  });
});

describe("API runtime configuration remains strict", () => {
  it("rejects a missing API_KEYS", () => {
    const env = { ...API_ENV };
    delete env.API_KEYS;
    expect(() => loadConfig(env)).toThrow(ConfigError);
    expect(() => loadConfig(env)).toThrow(/API_KEYS/);
  });

  it("rejects a missing WEBHOOK_SIGNING_SECRET", () => {
    const env = { ...API_ENV };
    delete env.WEBHOOK_SIGNING_SECRET;
    expect(() => loadConfig(env)).toThrow(ConfigError);
    expect(() => loadConfig(env)).toThrow(/WEBHOOK_SIGNING_SECRET/);
  });

  it("rejects an API key shorter than 16 characters", () => {
    expect(() => loadConfig({ ...API_ENV, API_KEYS: "short-key" })).toThrow(/at least 16 characters/);
  });

  it("rejects a webhook secret shorter than 16 characters", () => {
    expect(() => loadConfig({ ...API_ENV, WEBHOOK_SIGNING_SECRET: "short" })).toThrow(/WEBHOOK_SIGNING_SECRET/);
  });

  it("rejects a malformed DATABASE_URL in the API configuration too", () => {
    expect(() => loadConfig({ ...API_ENV, DATABASE_URL: "not-a-url" })).toThrow(/DATABASE_URL/);
  });

  it("accepts a complete API configuration and keeps the existing defaults", () => {
    const config = loadConfig(API_ENV);
    expect(config.apiKeys).toEqual(["test-api-key-0123456789abcdef"]);
    expect(config.webhook.signingSecret).toBe("test-webhook-secret-0123456789");
    expect(config.scheduler.tickMs).toBe(5000);
    expect(config.execution.maxConcurrent).toBe(2);
    expect(config.network.allowPrivate).toBe(false);
    expect(config.network.allowLocalhost).toBe(false);
    expect(config.webhook.deliveryEnabled).toBe(true);
    expect(config.migrateOnStart).toBe(true);
  });
});
