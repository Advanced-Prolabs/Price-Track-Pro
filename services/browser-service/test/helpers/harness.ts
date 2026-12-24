import type pg from "pg";
import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../../src/config.js";
import { silentLogger } from "../../src/logger.js";
import { createTestPool } from "./db.js";
import { testConfig, TEST_API_KEY } from "./preferences.js";
import { MonitorRepository } from "../../src/db/repositories/monitors.js";
import { ExecutionRepository } from "../../src/db/repositories/executions.js";
import { ObservationRepository } from "../../src/db/repositories/observations.js";
import { EventRepository } from "../../src/db/repositories/events.js";
import { DeliveryRepository } from "../../src/db/repositories/deliveries.js";
import { AuditRepository } from "../../src/db/repositories/audit.js";
import { ProfileRepository } from "../../src/db/repositories/profiles.js";
import { MetricsRepository } from "../../src/db/repositories/metrics.js";
import { InstanceRepository } from "../../src/db/repositories/instances.js";
import { SessionRepository } from "../../src/db/repositories/sessions.js";
import { BrowserEngine } from "../../src/browser/navigator.js";
import { SessionManager } from "../../src/sessions/manager.js";
import { ConcurrencyGate } from "../../src/scheduler/gate.js";
import { Executor } from "../../src/scheduler/executor.js";
import { Scheduler } from "../../src/scheduler/scheduler.js";
import { WebhookNotifier } from "../../src/events/notifier.js";
import { RuntimeState } from "../../src/runtime/state.js";
import { buildApp } from "../../src/api/app.js";

/**
 * Integration harness.
 *
 * Wires the real repositories, the real Chromium engine, the real scheduler,
 * executor and notifier, and the real Fastify app against a real PostgreSQL
 * database. Nothing is mocked: a test that passes here is exercising the same
 * code paths the container runs.
 *
 * Tests drive the pipeline by calling `scheduler.tick()`, `executor.tick()` and
 * `notifier.tick()` directly, matching the order the background loops use. That
 * keeps them deterministic — there is no waiting on a timer to fire — while
 * still exercising the claim, lease and persistence logic exactly as production
 * does.
 */

export interface Harness {
  config: AppConfig;
  pool: pg.Pool;
  app: FastifyInstance;
  browser: BrowserEngine;
  gate: ConcurrencyGate;
  scheduler: Scheduler;
  executor: Executor;
  notifier: WebhookNotifier;
  monitors: MonitorRepository;
  executions: ExecutionRepository;
  observations: ObservationRepository;
  events: EventRepository;
  deliveries: DeliveryRepository;
  profiles: ProfileRepository;
  sessions: SessionRepository;
  sessionManager: SessionManager;
  runtime: RuntimeState;
  workerId: string;
  /** A second executor using a different worker id, for concurrency tests. */
  secondExecutor(workerId: string): Executor;
  /** A second scheduler using a different worker id, for concurrency tests. */
  secondScheduler(workerId: string): Scheduler;
  /** Authorization headers for the API. */
  authHeaders: Record<string, string>;
  close(): Promise<void>;
}

export interface HarnessOptions {
  /** Environment overrides merged on top of the test defaults. */
  env?: Record<string, string>;
  /** Worker id; default `test-worker`. */
  workerId?: string;
}

export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const config = testConfig({ env: options.env });
  const pool = await createTestPool();
  const workerId = options.workerId ?? "test-worker";

  const monitors = new MonitorRepository(pool);
  const executions = new ExecutionRepository(pool);
  const observations = new ObservationRepository(pool);
  const events = new EventRepository(pool);
  const deliveries = new DeliveryRepository(pool);
  const audit = new AuditRepository(pool);
  const profiles = new ProfileRepository(pool);
  const metrics = new MetricsRepository(pool);
  const instances = new InstanceRepository(pool);
  const sessions = new SessionRepository(pool);
  const runtime = new RuntimeState();

  const browser = new BrowserEngine(
    {
      headless: config.browser.headless,
      navigationTimeoutMs: config.browser.navigationTimeoutMs,
      waitAfterLoadMs: config.browser.waitAfterLoadMs,
      maxContexts: config.browser.maxContexts,
      sandbox: config.browser.sandbox,
      proxyUrl: config.browser.proxyUrl,
      storageDir: config.browser.storageDir,
      sessionSecret: config.browser.sessionSecret,
      persistent: config.browser.persistent,
      profileMaxCount: config.browser.profileMaxCount,
      diagnosticsDir: config.browser.diagnosticsDir,
      screenshotOnFailure: config.browser.screenshotOnFailure,
      scrollEnabled: config.browser.scrollEnabled,
      consentHandling: config.browser.consentHandling,
      priceWaitMs: config.browser.priceWaitMs,
    },
    config.network,
  );

  const gate = new ConcurrencyGate(
    config.execution.maxConcurrent,
    config.execution.perDomainMaxConcurrent,
    config.execution.perDomainMinSpacingMs,
  );

  const sessionManager = new SessionManager({
    config,
    logger: silentLogger,
    sessions,
    browser,
  });

  const executor = new Executor({
    pool,
    config,
    logger: silentLogger,
    workerId,
    browser,
    gate,
    monitors,
    executions,
    observations,
    events,
    deliveries,
    profiles,
    sessionManager,
  });

  const scheduler = new Scheduler({ config, logger: silentLogger, workerId, monitors, executions });

  const notifier = new WebhookNotifier({
    config,
    logger: silentLogger,
    workerId,
    deliveries,
    events,
  });

  const app = buildApp({
    config,
    logger: silentLogger,
    pool,
    monitors,
    executions,
    observations,
    events,
    deliveries,
    audit,
    metrics,
    instances,
    notifier,
    runtime,
    sessions,
    sessionManager,
  });
  await app.ready();

  const secondExecutor = (id: string): Executor =>
    new Executor({
      pool,
      config,
      logger: silentLogger,
      workerId: id,
      browser,
      gate,
      monitors,
      executions,
      observations,
      events,
      deliveries,
      profiles,
      sessionManager,
    });

  const secondScheduler = (id: string): Scheduler =>
    new Scheduler({ config, logger: silentLogger, workerId: id, monitors, executions });

  return {
    config,
    pool,
    app,
    browser,
    gate,
    scheduler,
    executor,
    notifier,
    monitors,
    executions,
    observations,
    events,
    deliveries,
    profiles,
    sessions,
    sessionManager,
    runtime,
    workerId,
    secondExecutor,
    secondScheduler,
    authHeaders: { "x-api-key": TEST_API_KEY },
    async close() {
      await app.close().catch(() => {});
      await browser.close().catch(() => {});
    },
  };
}
