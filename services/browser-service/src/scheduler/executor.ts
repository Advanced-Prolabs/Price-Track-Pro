import type pg from "pg";
import type { AppConfig } from "../config.js";
import type { Logger } from "../logger.js";
import type { BrowserEngine, NavigationSnapshot } from "../browser/navigator.js";
import type { ConcurrencyGate } from "./gate.js";
import { MonitorRepository } from "../db/repositories/monitors.js";
import { ExecutionRepository } from "../db/repositories/executions.js";
import { ObservationRepository } from "../db/repositories/observations.js";
import { EventRepository } from "../db/repositories/events.js";
import { DeliveryRepository } from "../db/repositories/deliveries.js";
import { ProfileRepository } from "../db/repositories/profiles.js";
import type { SessionManager } from "../sessions/manager.js";
import type {
  ErrorCode,
  ExecutionOutcome,
  ExecutionRecord,
  MonitorRecord,
} from "../domain/types.js";
import { isErrorCode, isTransient } from "../domain/types.js";
import { computeRetryDelayMs, shouldRetry } from "../domain/backoff.js";
import { newEventId } from "../domain/ids.js";
import { extractPrice } from "../extraction/index.js";
import { resolveAdapter } from "../retailers/adapter.js";
import { allAdapters } from "../retailers/adapters/index.js";
import { siteKeyOf } from "../security/url-policy.js";
import { searchFallback } from "../browser/search-fallback.js";
import { planExecutionEvents, type PlannedEvent, type ObservationSnapshot } from "../events/payload.js";
import { planDelivery } from "../events/destination.js";
import type { Queryable } from "../db/pool.js";
import { withTransaction } from "../db/pool.js";
import type { PageKind } from "../browser/detect.js";

/**
 * The execution engine.
 *
 * Claims queued executions, opens the page in Chromium, classifies what came
 * back, extracts a price, and writes the result — execution row, price
 * observation, outbound event and first delivery attempt — in one transaction.
 * That single transaction is what makes "a result is never lost and never
 * duplicated" true: either all of it commits or none of it does.
 */

export interface ExecutorDeps {
  pool: pg.Pool;
  config: AppConfig;
  logger: Logger;
  workerId: string;
  browser: BrowserEngine;
  gate: ConcurrencyGate;
  monitors: MonitorRepository;
  executions: ExecutionRepository;
  observations: ObservationRepository;
  events: EventRepository;
  deliveries: DeliveryRepository;
  profiles: ProfileRepository;
  /** Retailer session lifecycle: validation, health and post-execution updates. */
  sessionManager: SessionManager;
  now?: () => Date;
}

/** Error codes that mean a human must act before this monitor can run again. */
const INTERVENTION_CODES: ReadonlySet<string> = new Set([
  "CAPTCHA_REQUIRED",
  "AUTHENTICATION_REQUIRED",
  "ACCESS_RESTRICTED",
  "SESSION_EXPIRED",
  "SESSION_PROFILE_MISSING",
]);

function needsIntervention(code: string | undefined): boolean {
  return code !== undefined && INTERVENTION_CODES.has(code);
}

const KIND_TO_ERROR: Record<PageKind, ErrorCode> = {
  product: "PRICE_NOT_FOUND",
  captcha: "CAPTCHA_REQUIRED",
  auth_required: "AUTHENTICATION_REQUIRED",
  access_denied: "ACCESS_RESTRICTED",
  not_found: "NOT_FOUND",
  rate_limited: "RATE_LIMITED",
  empty: "PAGE_EMPTY",
  server_error: "HTTP_ERROR",
};

/** Destination-policy codes that are also execution error codes. */
const POLICY_ERROR_CODES: Record<string, ErrorCode> = {
  BLOCKED_DESTINATION: "BLOCKED_DESTINATION",
  BLOCKED_REDIRECT: "BLOCKED_REDIRECT",
  DNS_FAILURE: "DNS_FAILURE",
  INVALID_URL: "INVALID_URL",
  DOMAIN_NOT_ALLOWED: "DOMAIN_NOT_ALLOWED",
};

function policyErrorCode(code: string | undefined): ErrorCode | null {
  if (!code) return null;
  return POLICY_ERROR_CODES[code] ?? null;
}

export interface ExecutorTickResult {
  claimed: number;
  succeeded: number;
  ambiguous: number;
  failed: number;
  cancelled: number;
}

export class Executor {
  private readonly leaseSeconds: number;

  constructor(private readonly deps: ExecutorDeps) {
    // A lease must outlive the longest navigation we allow, plus time to write.
    this.leaseSeconds = Math.max(120, Math.ceil(deps.config.browser.navigationTimeoutMs / 1000) * 2 + 120);
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  /** One pass: claim due executions and run them with bounded concurrency. */
  async tick(): Promise<ExecutorTickResult> {
    const result: ExecutorTickResult = { claimed: 0, succeeded: 0, ambiguous: 0, failed: 0, cancelled: 0 };
    const batchSize = Math.max(1, this.deps.config.execution.maxConcurrent);
    const claimed = await this.deps.executions.claimDue(batchSize, this.deps.workerId, this.leaseSeconds, this.now());
    result.claimed = claimed.length;
    if (claimed.length === 0) return result;

    // The gate enforces global and per-site limits; running the promises in
    // parallel lets the gate do its job instead of serialising everything.
    const outcomes = await Promise.all(
      claimed.map((execution) =>
        this.runOne(execution).catch((error: unknown) => {
          this.deps.logger.error(
            { executionId: execution.id, monitorId: execution.monitorId, err: error instanceof Error ? error.message : String(error) },
            "execution crashed outside the normal path",
          );
          return "failed" as const;
        }),
      ),
    );
    for (const outcome of outcomes) {
      if (outcome === "success") result.succeeded += 1;
      else if (outcome === "ambiguous") result.ambiguous += 1;
      else if (outcome === "cancelled") result.cancelled += 1;
      else result.failed += 1;
    }
    return result;
  }

  private async runOne(execution: ExecutionRecord): Promise<"success" | "ambiguous" | "failed" | "cancelled"> {
    const monitor = await this.deps.monitors.findById(execution.monitorId, { includeDeleted: true });
    if (!monitor || monitor.deletedAt !== null || monitor.status === "deleted") {
      await this.cancel(execution, monitor, "MONITOR_DELETED", "The monitor was deleted before this execution ran");
      return "cancelled";
    }
    if (monitor.status === "paused" || !monitor.enabled) {
      await this.cancel(execution, monitor, "MONITOR_PAUSED", "The monitor is paused; the execution was not run");
      return "cancelled";
    }

    // A bound session is validated before any browser work. If it cannot be
    // used (expired, missing profile, waiting on a human) the execution fails
    // with that code, the monitor is flagged for intervention when appropriate,
    // and no retry is enqueued — retrying cannot fix a challenge or a login wall.
    let profileId: string | undefined;
    if (monitor.sessionId) {
      const validation = await this.deps.sessionManager.validateSession(monitor.sessionId, monitor.ownerId ?? "");
      if (!validation.usable) {
        const code: ErrorCode =
          validation.errorCode && isErrorCode(validation.errorCode) ? (validation.errorCode as ErrorCode) : "SESSION_EXPIRED";
        const message = validation.reason ?? "The bound browser session is not usable";
        const at = this.now();
        await this.deps.executions.setSessionId(execution.id, monitor.sessionId);
        await this.persistFailure(
          execution,
          monitor,
          { status: "failed", errorCode: code, errorMessage: message, diagnostics: { sessionId: monitor.sessionId, sessionHealth: validation.session?.health ?? null } },
          at,
          at,
          needsIntervention(code) ? { errorCode: code, reason: message } : null,
        );
        await this.deps.monitors.recordOutcome(monitor.id, {
          lastStatus: "failed",
          lastErrorCode: code,
          consecutiveFailures: monitor.consecutiveFailures + 1,
          lastRunAt: at,
        });
        if (needsIntervention(code)) {
          await this.deps.monitors.markInterventionRequired(monitor.id, message);
        }
        return "failed";
      }
      profileId = validation.session?.profileId;
      await this.deps.executions.setSessionId(execution.id, monitor.sessionId);
    }

    const startedAt = execution.startedAt ?? this.now();
    const outcome = await this.deps.gate.run(siteKeyOf(monitor.domain), () => this.perform(monitor, profileId));
    const finishedAt = this.now();

    if (outcome.status === "success") {
      await this.persistSuccess(execution, monitor, outcome, startedAt, finishedAt);
      await this.deps.monitors.recordOutcome(monitor.id, {
        lastStatus: outcome.status,
        lastErrorCode: null,
        consecutiveFailures: 0,
        lastRunAt: finishedAt,
      });
      return "success";
    }

    if (outcome.status === "ambiguous") {
      await this.persistAmbiguous(execution, monitor, outcome, startedAt, finishedAt);
      await this.scheduleRetry(execution, monitor, outcome);
      await this.deps.monitors.recordOutcome(monitor.id, {
        lastStatus: outcome.status,
        lastErrorCode: outcome.errorCode ?? "PRICE_AMBIGUOUS",
        consecutiveFailures: monitor.consecutiveFailures + 1,
        lastRunAt: finishedAt,
      });
      return "ambiguous";
    }

    await this.persistFailure(
      execution,
      monitor,
      outcome,
      startedAt,
      finishedAt,
      needsIntervention(outcome.errorCode)
        ? {
            errorCode: outcome.errorCode ?? "INTERNAL_ERROR",
            reason: outcome.errorMessage ?? "Human interaction is required before this monitor can run again",
          }
        : null,
    );

    // A CAPTCHA, a login wall, a refusal or an expired session needs a human.
    // The monitor is held for intervention and the schedule is cleared, so the
    // scheduler cannot keep spending capacity on it. No retry is enqueued:
    // retrying cannot clear a challenge or a login.
    if (needsIntervention(outcome.errorCode)) {
      await this.deps.monitors.markInterventionRequired(
        monitor.id,
        outcome.errorMessage ?? "Human interaction is required before this monitor can run again",
      );
    } else {
      await this.scheduleRetry(execution, monitor, outcome);
    }

    await this.deps.monitors.recordOutcome(monitor.id, {
      lastStatus: outcome.status,
      lastErrorCode: outcome.errorCode ?? "INTERNAL_ERROR",
      consecutiveFailures: monitor.consecutiveFailures + 1,
      lastRunAt: finishedAt,
    });
    return "failed";
  }

  /** Runs the browser and the extraction. Never throws; failures become outcomes. */
  private async perform(monitor: MonitorRecord, profileId?: string): Promise<ExecutionOutcome> {
    const diagnostics: Record<string, unknown> = { strategy: "direct" };
    try {
      const profile = await this.deps.profiles.findByDomain(monitor.domain);
      const rules = await this.deps.profiles.rulesForDomain(monitor.domain);
      const resolved = resolveAdapter(monitor.domain, allAdapters(), {
        domain: monitor.domain,
        config: monitor.extraction,
        profile: profile
          ? { adapterKey: profile.adapterKey, settings: profile.settings, defaultCurrency: profile.defaultCurrency }
          : null,
        rules: rules.map((rule) => ({
          priceSelectors: rule.priceSelectors,
          availabilitySelectors: rule.availabilitySelectors,
          excludeSelectors: rule.excludeSelectors,
          currencyHint: rule.currencyHint,
        })),
      });
      diagnostics.adapter = resolved.key;

      const waitForSelectors = resolved.priceSelectors.slice(0, 6);
      let snapshot: NavigationSnapshot;
      try {
        snapshot = await this.deps.browser.navigate(monitor.url, { waitForSelectors, profileId });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code: ErrorCode = /timeout/i.test(message) ? "NAVIGATION_TIMEOUT" : /net::|DNS|ENOTFOUND|ECONNREFUSED/i.test(message) ? "NETWORK_ERROR" : "BROWSER_UNAVAILABLE";
        return { status: "failed", errorCode: code, errorMessage: message.slice(0, 500), diagnostics };
      }

      // Session health and last-successful-navigation are recorded from the
      // snapshot that actually came back, through the one SessionManager.
      if (monitor.sessionId) {
        try {
          const session = await this.deps.sessionManager.recordExecution(monitor.sessionId, snapshot);
          diagnostics.session = {
            sessionId: monitor.sessionId,
            profileId: session ? session.profileId : null,
            health: session ? session.health : null,
          };
        } catch (error) {
          diagnostics.sessionError = error instanceof Error ? error.message : String(error);
        }
      }

      diagnostics.httpStatus = snapshot.httpStatus;
      diagnostics.classification = snapshot.classification.kind;
      diagnostics.timings = snapshot.timings;
      if (snapshot.redirects.length > 0) diagnostics.redirects = snapshot.redirects.slice(0, 10);
      if (snapshot.blockedRequests.length > 0) diagnostics.blockedRequests = snapshot.blockedRequests.slice(0, 10);

      let page = snapshot;
      let usedFallback = false;

      // A page that cannot be read directly is retried through a search engine,
      // which may surface the same retailer's page through a different route.
      if (page.classification.kind !== "product") {
        const fallback = await searchFallback(
          this.deps.browser,
          this.deps.config.network,
          { productName: monitor.productName, domain: monitor.domain },
          {
            enabled: this.deps.config.search.fallbackEnabled,
            maxAttempts: this.deps.config.search.maxAttempts,
            engineUrl: this.deps.config.search.engineUrl,
            cseApiKey: this.deps.config.search.cseApiKey,
            cseId: this.deps.config.search.cseId,
          },
        );
        diagnostics.searchFallback = {
          used: fallback.used,
          engine: fallback.engine,
          query: fallback.query,
          reason: fallback.reason,
          chosenUrl: fallback.chosenUrl,
          hitCount: fallback.hits.length,
        };
        if (fallback.used && fallback.snapshot) {
          usedFallback = true;
          page = fallback.snapshot;
          diagnostics.strategy = `search_fallback:${fallback.engine}`;
          diagnostics.fallbackClassification = page.classification.kind;
          diagnostics.fallbackUrl = page.finalUrl;
          diagnostics.httpStatus = page.httpStatus;
        }
      }

      if (page.classification.kind !== "product") {
        // The destination policy refuses a navigation with an explicit code
        // (blocked address, blocked redirect, unresolvable host, disallowed
        // domain). That code is more precise than the generic page-kind
        // mapping, so it wins when present.
        const policyCode = policyErrorCode(page.blockedCode);
        const code = policyCode ?? KIND_TO_ERROR[page.classification.kind];
        return {
          status: "failed",
          errorCode: code,
          errorMessage: `${page.classification.reason} (HTTP ${page.httpStatus ?? "n/a"})`,
          httpStatus: page.httpStatus,
          sourceUrl: page.finalUrl,
          strategy: usedFallback ? (diagnostics.strategy as string) : "direct",
          retryAfterMs: page.retryAfterMs ?? null,
          diagnostics,
        };
      }

      const extraction = extractPrice({
        html: page.html,
        finalUrl: page.finalUrl,
        monitorCurrency: monitor.currency,
        config: monitor.extraction,
        adapter: {
          key: resolved.key,
          priceSelectors: resolved.priceSelectors,
          availabilitySelectors: resolved.availabilitySelectors,
          excludeSelectors: resolved.excludeSelectors,
          currency: resolved.currency,
        },
        httpStatus: page.httpStatus,
        productNameHint: monitor.productName,
      });

      diagnostics.extraction = extraction.ok ? { sources: extraction.extractionMethod } : (extraction.diagnostics ?? {});
      if (!extraction.ok) {
        return {
          status: extraction.errorCode === "PRICE_AMBIGUOUS" ? "ambiguous" : "failed",
          errorCode: extraction.errorCode,
          errorMessage: extraction.message,
          httpStatus: page.httpStatus,
          sourceUrl: page.finalUrl,
          currency: monitor.currency,
          strategy: usedFallback ? (diagnostics.strategy as string) : "direct",
          diagnostics,
          candidates: extraction.candidates,
        };
      }

      return {
        status: "success",
        price: extraction.price,
        currency: extraction.currency,
        availability: extraction.availability,
        confidence: extraction.confidence,
        extractionMethod: extraction.extractionMethod,
        priceType: extraction.priceType,
        sourceUrl: extraction.sourceUrl,
        productTitle: extraction.productTitle,
        rrp: extraction.rrp,
        httpStatus: page.httpStatus,
        strategy: usedFallback ? (diagnostics.strategy as string) : "direct",
        diagnostics,
        candidates: extraction.candidates,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { status: "failed", errorCode: "INTERNAL_ERROR", errorMessage: message.slice(0, 500), diagnostics };
    }
  }

  /**
   * Commits the execution result, its observation, its events and their first
   * delivery attempts together. Nothing is written if any part fails.
   */
  private async persistSuccess(
    execution: ExecutionRecord,
    monitor: MonitorRecord,
    outcome: ExecutionOutcome,
    startedAt: Date,
    finishedAt: Date,
    intervention?: { errorCode: string; reason: string } | null,
  ): Promise<void> {
    await withTransaction(this.deps.pool, async (client) => {
      const executions = new ExecutionRepository(client);
      const observations = new ObservationRepository(client);

      const saved = await executions.markSuccess(
        execution.id,
        {
          price: outcome.price!,
          currency: outcome.currency!,
          availability: outcome.availability ?? null,
          confidence: outcome.confidence ?? 0,
          extractionMethod: outcome.extractionMethod ?? "unknown",
          sourceUrl: outcome.sourceUrl!,
          strategy: outcome.strategy ?? null,
          httpStatus: outcome.httpStatus ?? null,
          diagnostics: outcome.diagnostics,
        },
        startedAt,
        finishedAt,
      );

      // The observation before this one, read before the new row is written, so
      // the comparison is always against the immediately preceding reading.
      const previous = await observations.previousForMonitor(monitor.id, execution.id);

      const { observation } = await observations.record({
        monitorId: monitor.id,
        executionId: execution.id,
        productId: monitor.productId,
        price: outcome.price!,
        currency: outcome.currency!,
        priceType: outcome.priceType ?? "current",
        rrp: outcome.rrp ?? null,
        availability: outcome.availability ?? null,
        confidence: outcome.confidence ?? 0,
        extractionMethod: outcome.extractionMethod ?? "unknown",
        sourceUrl: outcome.sourceUrl!,
        observedAt: finishedAt,
        productTitle: outcome.productTitle ?? null,
        candidates: outcome.candidates ?? [],
        raw: outcome.diagnostics,
      });
      await executions.setObservationId(saved.id, observation.id);

      const current: ObservationSnapshot = {
        price: observation.price,
        currency: observation.currency,
        availability: observation.availability,
      };
      const previousSnapshot: ObservationSnapshot | null = previous
        ? { price: previous.price, currency: previous.currency, availability: previous.availability }
        : null;

      const planned = planExecutionEvents({
        executionId: execution.id,
        monitor,
        status: "success",
        outcome,
        observedAt: finishedAt,
        trigger: execution.trigger,
        attempt: execution.attempt,
        observationId: observation.id,
        previous: previousSnapshot,
        current,
        intervention: intervention ?? null,
        sourceUrl: outcome.sourceUrl,
        newId: newEventId,
      });

      await this.recordPlannedEvents(client, { execution, monitor, planned });
    });
  }

  private async persistAmbiguous(
    execution: ExecutionRecord,
    monitor: MonitorRecord,
    outcome: ExecutionOutcome,
    startedAt: Date,
    finishedAt: Date,
  ): Promise<void> {
    await withTransaction(this.deps.pool, async (client) => {
      const executions = new ExecutionRepository(client);

      await executions.markAmbiguous(
        execution.id,
        {
          currency: outcome.currency ?? monitor.currency,
          sourceUrl: outcome.sourceUrl ?? monitor.url,
          confidence: outcome.confidence ?? 0,
          extractionMethod: outcome.extractionMethod ?? "unknown",
          diagnostics: outcome.diagnostics,
          httpStatus: outcome.httpStatus ?? null,
        },
        startedAt,
        finishedAt,
      );

      const planned = planExecutionEvents({
        executionId: execution.id,
        monitor,
        status: "ambiguous",
        outcome,
        observedAt: finishedAt,
        trigger: execution.trigger,
        attempt: execution.attempt,
        newId: newEventId,
      });

      await this.recordPlannedEvents(client, { execution, monitor, planned });
    });
  }

  private async persistFailure(
    execution: ExecutionRecord,
    monitor: MonitorRecord,
    outcome: ExecutionOutcome,
    startedAt: Date,
    finishedAt: Date,
    intervention?: { errorCode: string; reason: string } | null,
  ): Promise<void> {
    await withTransaction(this.deps.pool, async (client) => {
      const executions = new ExecutionRepository(client);

      await executions.markFailed(
        execution.id,
        {
          httpStatus: outcome.httpStatus ?? null,
          errorCode: outcome.errorCode ?? "INTERNAL_ERROR",
          errorMessage: outcome.errorMessage ?? "The execution failed",
          diagnostics: outcome.diagnostics,
        },
        startedAt,
        finishedAt,
      );

      const planned = planExecutionEvents({
        executionId: execution.id,
        monitor,
        status: "failed",
        outcome,
        observedAt: finishedAt,
        trigger: execution.trigger,
        attempt: execution.attempt,
        intervention: intervention ?? null,
        newId: newEventId,
      });

      await this.recordPlannedEvents(client, { execution, monitor, planned });
    });
  }

  /** Cancels an execution that must not run, and tells Price Track why. */
  private async cancel(
    execution: ExecutionRecord,
    monitor: MonitorRecord | null,
    code: ErrorCode,
    message: string,
  ): Promise<void> {
    await withTransaction(this.deps.pool, async (client) => {
      const executions = new ExecutionRepository(client);
      const cancelled = await executions.markCancelled(execution.id, code, message);
      if (!cancelled || !monitor) return;
      const planned = planExecutionEvents({
        executionId: execution.id,
        monitor,
        status: "failed",
        outcome: { status: "failed", errorCode: code, errorMessage: message, diagnostics: {} },
        observedAt: this.now(),
        trigger: execution.trigger,
        attempt: execution.attempt,
        newId: newEventId,
      });
      await this.recordPlannedEvents(client, { execution, monitor, planned });
    });
  }

  /**
   * Writes the planned events and their first delivery attempts.
   *
   * Every event is stamped with the monitor's owner and with the observation it
   * reports, and every event gets at most one attempt per destination contract.
   * An event type the configured receiver cannot accept gets no attempt — it
   * stays in the outbox and on the pull API rather than being sent to a
   * receiver that would refuse it.
   *
   * All of this happens inside the caller's transaction, so an event either
   * commits with the execution result or not at all.
   */
  private async recordPlannedEvents(
    client: Queryable,
    input: { execution: ExecutionRecord; monitor: MonitorRecord; planned: PlannedEvent[] },
  ): Promise<void> {
    const events = new EventRepository(client);
    const deliveries = new DeliveryRepository(client);
    const { execution, monitor, planned } = input;

    for (const plannedEvent of planned) {
      const { event } = await events.createOrGet({
        id: plannedEvent.eventId,
        eventType: plannedEvent.eventType,
        executionId: execution.id,
        monitorId: monitor.id,
        productId: monitor.productId,
        payload: plannedEvent.payload,
        ownerId: monitor.ownerId,
        observationId: plannedEvent.observationId,
        schemaVersion: plannedEvent.schemaVersion,
        idempotencyKey: plannedEvent.idempotencyKey,
      });

      // A conflict means this event already existed (a replayed write); it keeps
      // its original attempt, so no second attempt is created here.
      if (event.id !== plannedEvent.eventId) continue;

      const plan = planDelivery(this.deps.config, plannedEvent.eventType, monitor.callbackUrl);
      if (!plan) continue;

      await deliveries.enqueueForEvent(event.id, plan.callbackUrl, new Date(), {
        destinationKind: plan.kind,
        idempotencyKey: plannedEvent.idempotencyKey,
      });
    }
  }

  /** Enqueues a retry for transient failures, with exponential backoff. */
  private async scheduleRetry(
    execution: ExecutionRecord,
    monitor: MonitorRecord,
    outcome: ExecutionOutcome,
  ): Promise<void> {
    const code = outcome.errorCode ?? "INTERNAL_ERROR";
    const attempt = execution.attempt;
    // Retries are suspended while a monitor is held for human intervention:
    // the session cannot work until it is renewed, so a retry would only burn
    // capacity on a guaranteed failure.
    if (monitor.interventionRequired || needsIntervention(code)) return;
    if (!shouldRetry(attempt, this.deps.config.execution.retryMaxAttempts, isTransient(code))) return;

    // Retry-After from the retailer wins when it asks for a longer wait than
    // the deterministic backoff; otherwise bounded exponential backoff with
    // additive jitter. Jitter is positive-only, so randomness can never make a
    // retry earlier than the backoff and cannot create a retry storm.
    const { delayMs, source } = computeRetryDelayMs({
      attempt: attempt + 1,
      baseDelaySeconds: this.deps.config.execution.retryBaseDelaySeconds,
      maxDelaySeconds: this.deps.config.execution.retryMaxDelaySeconds,
      retryAfterMs: outcome.retryAfterMs ?? null,
      jitterRatio: this.deps.config.execution.retryJitterRatio,
    });
    const now = this.now();
    await this.deps.executions.createOrReuseQueued({
      monitorId: monitor.id,
      trigger: "retry",
      scheduledFor: now,
      availableAt: new Date(now.getTime() + delayMs),
      attempt: attempt + 1,
    });
    this.deps.logger.debug(
      { monitorId: monitor.id, attempt: attempt + 1, delayMs, source },
      "retry scheduled",
    );
  }
}
