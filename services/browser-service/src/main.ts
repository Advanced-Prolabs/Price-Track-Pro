import { loadConfig, ConfigError, type AppConfig } from "./config.js";
import { createLogger, type Logger } from "./logger.js";
import { createPool, poolOptionsFromConfig } from "./db/pool.js";
import { runMigrations, resolveMigrationsDir } from "./db/migrate.js";
import { MonitorRepository } from "./db/repositories/monitors.js";
import { ExecutionRepository } from "./db/repositories/executions.js";
import { ObservationRepository } from "./db/repositories/observations.js";
import { EventRepository } from "./db/repositories/events.js";
import { DeliveryRepository } from "./db/repositories/deliveries.js";
import { AuditRepository } from "./db/repositories/audit.js";
import { ProfileRepository } from "./db/repositories/profiles.js";
import { MetricsRepository } from "./db/repositories/metrics.js";
import { InstanceRepository } from "./db/repositories/instances.js";
import { SessionRepository } from "./db/repositories/sessions.js";
import { BrowserEngine } from "./browser/navigator.js";
import { SessionManager } from "./sessions/manager.js";
import { ConcurrencyGate } from "./scheduler/gate.js";
import { Executor } from "./scheduler/executor.js";
import { Scheduler, SchedulerLoop } from "./scheduler/scheduler.js";
import { ExecutorLoop } from "./scheduler/executor-loop.js";
import { WebhookNotifier, NotifierLoop } from "./events/notifier.js";
import { configuredDestination, deliverableEventTypes } from "./events/destination.js";
import { RuntimeState } from "./runtime/state.js";
import { buildApp } from "./api/app.js";
import { newId } from "./domain/ids.js";

/**
 * Process entrypoint.
 *
 * Startup order matters and is deliberate:
 *   1. validate configuration (fail fast, no half-configured service)
 *   2. connect to PostgreSQL, run migrations if enabled
 *   3. recover any work left behind by a previous stop: stale scheduler leases,
 *      monitors with no schedule, abandoned executions, expired delivery leases
 *   4. start the HTTP API so health checks pass
 *   5. start the scheduler, executor and delivery loops
 *
 * Everything the loops act on is read from the database on every tick, so the
 * order of 5 relative to a restart is not load-bearing: a restart picks up the
 * same rows and continues.
 */

const SERVICE_ROLE = "all-in-one";

function workerIdFor(config: AppConfig): string {
  const host = process.env.HOSTNAME || "localhost";
  const random = newId("w").slice(-6);
  return `${host}-${config.port}-${random}`;
}

async function bootstrap(): Promise<void> {
  let config: AppConfig;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      // The logger needs config, so configuration failures go to stderr directly.
      process.stderr.write(JSON.stringify({ level: "fatal", msg: "invalid configuration", error: error.message }) + "\n");
      process.exit(1);
    }
    throw error;
  }

  const workerId = workerIdFor(config);
  const logger: Logger = createLogger(config.logLevel, { workerId, role: SERVICE_ROLE });
  const runtime = new RuntimeState();

  const pool = createPool(poolOptionsFromConfig(config));

  // ---- 2. schema ---------------------------------------------------------------
  if (config.migrateOnStart) {
    try {
      const result = await runMigrations(pool, resolveMigrationsDir());
      logger.info({ applied: result.applied, skipped: result.skipped }, "database migrations complete");
    } catch (error) {
      logger.fatal(
        { err: error instanceof Error ? error.message : String(error) },
        "database migrations failed; refusing to start",
      );
      await pool.end().catch(() => {});
      process.exit(1);
    }
  }

  // ---- repositories ------------------------------------------------------------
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

  // ---- 3. recovery sweep -------------------------------------------------------
  const startedAt = new Date();
  try {
    const staleLeases = await monitors.releaseStaleLeases(workerId, startedAt);
    const backfilled = await monitors.backfillMissingSchedules();
    const recovered = await executions.recoverAbandoned(startedAt, workerId);
    const deliveryLeases = await deliveries.releaseExpiredLeases(startedAt, workerId);
    // A recovered attempt goes where the operator configured, never where a
    // caller asked: the repository has no configuration, so the destination
    // decision is made here from the same resolver everything else uses.
    const deliveryBackfill = await deliveries.backfillMissingAttempts(startedAt, {
      configured: configuredDestination(config),
      eventTypes: deliverableEventTypes(config),
    });
    logger.info(
      { staleLeases, backfilled, recovered, deliveryLeases, deliveryBackfill },
      "startup recovery sweep complete",
    );
  } catch (error) {
    // Recovery is best-effort: the leases are also time-bounded, so the next
    // tick will pick the work up even if this sweep could not run.
    logger.error({ err: error instanceof Error ? error.message : String(error) }, "startup recovery sweep failed");
  }

  // ---- engines -----------------------------------------------------------------
  const browser = new BrowserEngine(
    {
      headless: config.browser.headless,
      navigationTimeoutMs: config.browser.navigationTimeoutMs,
      waitAfterLoadMs: config.browser.waitAfterLoadMs,
      maxContexts: config.browser.maxContexts,
      sandbox: config.browser.sandbox,
      proxyUrl: config.browser.proxyUrl,
      // Persistent shopper browser: per-retailer profile directories holding
      // cookies, localStorage and cache, plus encrypted session snapshots.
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

  // Retailer sessions: one persistent profile per owner and retailer. The
  // manager coordinates the profile directories with the encrypted snapshot
  // store the browser engine already owns.
  const sessionManager = new SessionManager({
    config,
    logger,
    sessions,
    browser,
  });

  const executor = new Executor({
    pool,
    config,
    logger,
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

  const scheduler = new Scheduler({ config, logger, workerId, monitors, executions });
  const notifier = new WebhookNotifier({ config, logger, workerId, deliveries, events });

  const schedulerLoop = new SchedulerLoop(scheduler, config.scheduler.tickMs, logger);
  const executorLoop = new ExecutorLoop(executor, config.scheduler.tickMs, logger, runtime);
  const notifierLoop = new NotifierLoop(notifier, config.webhook.pollMs, logger);

  // ---- 4. HTTP API -------------------------------------------------------------
  const app = buildApp({
    config,
    logger,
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

  await app.listen({ port: config.port, host: config.host });
  logger.info({ port: config.port, host: config.host, nodeEnv: config.nodeEnv }, "HTTP API listening");

  // ---- heartbeat ---------------------------------------------------------------
  const heartbeatMeta = {
    version: "1.0.0",
    node: process.version,
    workerId,
    schedulerEnabled: config.scheduler.enabled,
    webhookDeliveryEnabled: config.webhook.deliveryEnabled,
  };
  await instances.heartbeat(workerId, SERVICE_ROLE, heartbeatMeta).catch(() => {});
  const heartbeatTimer = setInterval(() => {
    void instances.heartbeat(workerId, SERVICE_ROLE, heartbeatMeta).catch(() => {});
  }, 30_000);
  heartbeatTimer.unref?.();

  // ---- 5. background loops -----------------------------------------------------
  if (config.scheduler.enabled) schedulerLoop.start();
  executorLoop.start();
  if (config.webhook.deliveryEnabled) notifierLoop.start();

  // Session lifecycle sweep: expiry, queued cleanup, retention pruning. Runs
  // off the request path, so an idle service still expires and tidies up.
  const sessionSweepTimer = setInterval(() => {
    void sessionManager
      .sweep()
      .then((result) => {
        if (result.expired > 0 || result.cleaned > 0 || result.retired > 0) {
          logger.info(result, "browser session sweep complete");
        }
      })
      .catch((error: unknown) => {
        logger.warn({ err: error instanceof Error ? error.message : String(error) }, "browser session sweep failed");
      });
  }, config.sessionSweepMs);
  sessionSweepTimer.unref?.();

  logger.info(
    {
      schedulerEnabled: config.scheduler.enabled,
      webhookDeliveryEnabled: config.webhook.deliveryEnabled,
      tickMs: config.scheduler.tickMs,
      webhookPollMs: config.webhook.pollMs,
      maxConcurrent: config.execution.maxConcurrent,
      minFrequencySeconds: config.scheduler.minFrequencySeconds,
    },
    "browser service started",
  );

  // ---- graceful shutdown -------------------------------------------------------
  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "shutdown requested");

    schedulerLoop.stop();
    notifierLoop.stop();
    clearInterval(sessionSweepTimer);
    // Let any in-flight execution finish and write its result (bounded).
    await executorLoop.stop(15_000).catch(() => {});

    try {
      await app.close();
    } catch {
      /* the server may already be closed */
    }
    await browser.close().catch(() => {});
    await pool.end().catch(() => {});
    logger.info({ signal }, "shutdown complete");
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("unhandledRejection", (reason) => {
    logger.error({ err: reason instanceof Error ? reason.message : String(reason) }, "unhandled rejection");
  });
  process.on("uncaughtException", (error) => {
    logger.fatal({ err: error.message, stack: error.stack }, "uncaught exception; exiting");
    process.exit(1);
  });
}

bootstrap().catch((error: unknown) => {
  process.stderr.write(
    JSON.stringify({
      level: "fatal",
      msg: "browser service failed to start",
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    }) + "\n",
  );
  process.exit(1);
});
