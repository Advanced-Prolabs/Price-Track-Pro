import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type pg from "pg";
import type { AppConfig } from "../config.js";
import type { Logger } from "../logger.js";
import { newRequestId } from "../domain/ids.js";
import { ERROR_CODES, ServiceError } from "../domain/types.js";
import type { MonitorRepository } from "../db/repositories/monitors.js";
import type { ExecutionRepository } from "../db/repositories/executions.js";
import type { ObservationRepository } from "../db/repositories/observations.js";
import type { EventRepository } from "../db/repositories/events.js";
import type { DeliveryRepository } from "../db/repositories/deliveries.js";
import type { AuditRepository } from "../db/repositories/audit.js";
import type { MetricsRepository } from "../db/repositories/metrics.js";
import type { InstanceRepository } from "../db/repositories/instances.js";
import type { SessionRepository } from "../db/repositories/sessions.js";
import type { SessionManager } from "../sessions/manager.js";
import type { RuntimeState } from "../runtime/state.js";
import { authenticate, extractPresentedKey } from "./auth.js";
import { TokenBucketLimiter } from "./rate-limit.js";
import {
  createMonitorSchema,
  createSessionSchema,
  describeTarget,
  listEventsQuerySchema,
  listHistoryQuerySchema,
  listMonitorsQuerySchema,
  listSessionsQuerySchema,
  parseOrThrow,
  patchMonitorSchema,
  replayEventSchema,
  sessionActionSchema,
} from "./validation.js";
import {
  presentEvent,
  presentExecution,
  presentMonitor,
  presentMonitorSummary,
  presentObservation,
  presentSession,
} from "./presenters.js";
import { assertUrlAllowed, type DnsResolver } from "../security/url-policy.js";

/**
 * The HTTP surface.
 *
 * Every /api/v1 route requires an API key. State-changing calls are written to
 * service_audit_logs. Handlers are thin: they validate, call a repository, and
 * shape the response. Nothing here schedules or executes — that is the
 * scheduler/executor's job, driven from the database, which is why a restart
 * never loses a registration or a schedule.
 */

const SERVICE_NAME = "price-track-browser-service";
const SERVICE_VERSION = "1.0.0";

export interface AppDeps {
  config: AppConfig;
  logger: Logger;
  pool: pg.Pool;
  monitors: MonitorRepository;
  executions: ExecutionRepository;
  observations: ObservationRepository;
  events: EventRepository;
  deliveries: DeliveryRepository;
  audit: AuditRepository;
  metrics: MetricsRepository;
  instances: InstanceRepository;
  notifier: {
    replay(
      eventId: string,
      callbackUrl: string,
      ownerId: string,
      destinationKind?: "price_track" | "generic",
    ): Promise<boolean>;
  };
  runtime: RuntimeState;
  sessions: SessionRepository;
  sessionManager: SessionManager;
  /** Injectable resolver so tests can exercise the SSRF policy without real DNS. */
  resolver?: DnsResolver;
  now?: () => Date;
}

interface AuthContext {
  fingerprint?: string;
  actor: string;
}

/**
 * Per-request audit overrides. A handler that knows the entity it just acted on
 * (a session it created, for example) sets these so the onResponse hook can
 * record a meaningful lifecycle event instead of a bare method+path.
 */
interface AuditOverride {
  entityType?: string | null;
  entityId?: string | null;
  action?: string;
  metadata?: Record<string, unknown>;
}

type AuthedRequest = FastifyRequest & { auth?: AuthContext; audit?: AuditOverride };

function errorBody(code: string, message: string, details?: Record<string, unknown>, requestId?: string) {
  return { error: { code, message, ...(details ? { details } : {}), ...(requestId ? { requestId } : {}) } };
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const { config, logger, pool } = deps;
  const now = deps.now ?? ((): Date => new Date());
  const limiter = new TokenBucketLimiter(config.rateLimit.perMinute, config.rateLimit.burst);
  // Session creation and renewal open a browser, so they get a tighter bucket of
  // their own: a normal API call is free to be chatty, a session change is not.
  const sessionLimiter = new TokenBucketLimiter(config.rateLimit.sessionPerMinute, config.rateLimit.sessionBurst);
  let limitedRequests = 0;

  const app = Fastify({
    logger: false,
    trustProxy: true,
    bodyLimit: 256 * 1024,
    genReqId: () => newRequestId(),
  });

  // ---- request context, auth and rate limiting ---------------------------------
  app.addHook("onRequest", async (request, reply) => {
    reply.header("x-request-id", request.id);
    reply.header("x-content-type-options", "nosniff");

    const path = request.url.split("?")[0] ?? "";
    if (path === "/health" || path === "/healthz") return;

    const presented = extractPresentedKey(request.headers as unknown as Record<string, unknown>);
    const result = authenticate(presented, config.apiKeys);
    if (!result.ok) {
      reply.header("www-authenticate", 'Bearer realm="price-track-browser-service"');
      throw new ServiceError(
        "UNAUTHORIZED",
        result.reason === "missing" ? "An API key is required (X-API-Key or Authorization: Bearer)" : "The API key is not valid",
        401,
      );
    }

    const actor = `api_key:${result.fingerprint}`;
    (request as AuthedRequest).auth = { fingerprint: result.fingerprint, actor };

    // Per-key rate limit. Prune occasionally so long-lived processes do not
    // accumulate buckets for retired keys.
    const key = result.fingerprint ?? request.ip;
    const decision = limiter.consume(key);
    limitedRequests += 1;
    if (limitedRequests % 500 === 0) {
      limiter.prune();
      sessionLimiter.prune();
    }
    if (!decision.allowed) {
      reply.header("retry-after", String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000))));
      throw new ServiceError("RATE_LIMIT_EXCEEDED", "Too many requests", 429, {
        retryAfterMs: decision.retryAfterMs,
      });
    }
    reply.header("x-ratelimit-remaining", String(decision.remaining));

    // A session is created or renewed only by an explicit POST; those calls are
    // additionally bounded so a script cannot churn browser profiles.
    const isSessionMutation =
      request.method === "POST" &&
      (path === "/api/v1/sessions" || /^\/api\/v1\/sessions\/[^/]+\/renew$/.test(path));
    if (isSessionMutation) {
      const sessionDecision = sessionLimiter.consume(key);
      if (!sessionDecision.allowed) {
        reply.header("retry-after", String(Math.max(1, Math.ceil(sessionDecision.retryAfterMs / 1000))));
        throw new ServiceError(
          "RATE_LIMIT_EXCEEDED",
          "Too many session operations; retry later",
          429,
          { retryAfterMs: sessionDecision.retryAfterMs, scope: "session" },
        );
      }
      reply.header("x-session-ratelimit-remaining", String(sessionDecision.remaining));
    }
  });

  // ---- audit trail for state-changing calls ------------------------------------
  app.addHook("onResponse", async (request, reply) => {
    if (!config.auditLogEnabled) return;
    if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") return;
    const path = request.url.split("?")[0] ?? "";
    if (path === "/health") return;
    const auth = (request as AuthedRequest).auth;
    try {
      const override = (request as AuthedRequest).audit;
      const inferredEntity = path.includes("/monitors")
        ? "monitor"
        : path.includes("/events")
          ? "event"
          : path.includes("/sessions")
            ? "session"
            : null;
      await deps.audit.record({
        actor: auth?.actor ?? "anonymous",
        action: override?.action ?? `${request.method} ${path}`,
        method: request.method,
        path,
        statusCode: reply.statusCode,
        requestId: request.id,
        remoteIp: request.ip,
        entityType: override?.entityType !== undefined ? override.entityType : inferredEntity,
        entityId: override?.entityId !== undefined ? override.entityId : ((request.params as { id?: string } | undefined)?.id ?? null),
        metadata: { userAgent: request.headers["user-agent"] ?? null, ...(override?.metadata ?? {}) },
      });
    } catch (error) {
      logger.warn(
        { err: error instanceof Error ? error.message : String(error), requestId: request.id },
        "audit log write failed",
      );
    }
  });

  // ---- uniform error envelope --------------------------------------------------
  app.setErrorHandler((error: unknown, request: FastifyRequest, reply: FastifyReply) => {
    if (error instanceof ServiceError) {
      const status = error.httpStatus;
      if (status >= 500) logger.error({ err: error.message, code: error.code, requestId: request.id }, "request failed");
      reply.status(status).send(errorBody(error.code, error.message, error.details, request.id));
      return;
    }
    const candidate = error as { validation?: unknown; statusCode?: number; code?: string; message?: string };
    if (candidate.validation) {
      reply.status(400).send(errorBody("VALIDATION_ERROR", candidate.message ?? "Request validation failed", undefined, request.id));
      return;
    }
    if (candidate.statusCode && candidate.statusCode >= 400 && candidate.statusCode < 500) {
      reply
        .status(candidate.statusCode)
        .send(errorBody("VALIDATION_ERROR", candidate.message ?? "Request could not be processed", undefined, request.id));
      return;
    }
    logger.error(
      {
        err: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
        requestId: request.id,
      },
      "unhandled API error",
    );
    reply.status(500).send(errorBody("INTERNAL_ERROR", "Unexpected server error", undefined, request.id));
  });

  app.setNotFoundHandler((request, reply) => {
    reply.status(404).send(errorBody("NOT_FOUND_RESOURCE", `No route for ${request.method} ${request.url.split("?")[0]}`, undefined, request.id));
  });

  // ---- helpers -----------------------------------------------------------------
  async function loadMonitor(id: string, options: { includeDeleted?: boolean } = {}) {
    const monitor = await deps.monitors.findById(id, options);
    if (!monitor) throw new ServiceError("NOT_FOUND_RESOURCE", `Monitor ${id} was not found`, 404, { monitorId: id });
    return monitor;
  }

  async function validateMonitorUrl(url: string): Promise<{ url: string; domain: string }> {
    const target = await assertUrlAllowed(url, { policy: config.network, resolver: deps.resolver });
    return { url: target.url.toString(), domain: target.hostname };
  }

  async function validateCallbackUrl(url: string): Promise<string> {
    // Callback URLs are checked statically only: the receiver is often on a
    // private network inside the operator's own infrastructure, and the actual
    // delivery is governed by the same egress policy the browser uses.
    const target = await assertUrlAllowed(url, { policy: config.network, resolver: deps.resolver, skipDns: true });
    return target.url.toString();
  }

  function frequencyLimits() {
    return { min: config.scheduler.minFrequencySeconds, max: config.scheduler.maxFrequencySeconds };
  }

  /**
   * Validates a monitor-to-session binding before it is written.
   *
   * A binding is authorised, not assumed: the requested session must belong to
   * the authenticated key, must be for the same retailer domain as the monitor
   * URL, and must be usable right now. Any failure is a 4xx — a session that
   * belongs to another owner is reported as NOT_FOUND so its existence is not
   * disclosed.
   */
  async function validateSessionBinding(
    sessionId: string,
    ownerId: string,
    monitorDomain: string,
  ): Promise<void> {
    const session = await deps.sessions.getSessionForOwner(sessionId, ownerId);
    if (!session) {
      throw new ServiceError("NOT_FOUND_RESOURCE", `Session ${sessionId} was not found`, 404, { sessionId });
    }
    if (session.health === "retired") {
      throw new ServiceError("CONFLICT", "A retired session cannot be bound to a monitor", 409, {
        sessionId,
        health: session.health,
      });
    }
    // A session is established for one retailer domain. Binding a monitor whose
    // URL is a different retailer would send that retailer's cookies to a site
    // they were never issued for.
    if (session.retailerDomain.toLowerCase() !== monitorDomain.toLowerCase()) {
      throw new ServiceError(
        "VALIDATION_ERROR",
        `Session ${sessionId} was established for ${session.retailerDomain}, not ${monitorDomain}`,
        400,
        { sessionId, sessionDomain: session.retailerDomain, monitorDomain },
      );
    }
    const validation = await deps.sessionManager.validateSession(sessionId, ownerId);
    if (!validation.usable) {
      throw new ServiceError(
        "CONFLICT",
        validation.reason ?? "The session is not usable",
        409,
        { sessionId, errorCode: validation.errorCode },
      );
    }
  }

  // ---- health (unauthenticated) ------------------------------------------------
  app.get("/health", async (_request, reply) => {
    const started = Date.now();
    try {
      await pool.query("select 1");
      reply.status(200).send({
        status: "ok",
        service: SERVICE_NAME,
        version: SERVICE_VERSION,
        time: now().toISOString(),
        database: { connected: true, latencyMs: Date.now() - started },
      });
    } catch (error) {
      reply.status(503).send({
        status: "degraded",
        service: SERVICE_NAME,
        version: SERVICE_VERSION,
        time: now().toISOString(),
        database: { connected: false, error: error instanceof Error ? error.message : "unavailable" },
      });
    }
  });

  // ---- monitors ----------------------------------------------------------------
  app.post("/api/v1/monitors", async (request, reply) => {
    const ownerId = ownerOf(request);
    const body = parseOrThrow(createMonitorSchema, request.body);
    const target = describeTarget(body.url, body.frequencySeconds, frequencyLimits());
    const { url, domain } = await validateMonitorUrl(target.url);
    const callbackUrl = await validateCallbackUrl(body.callbackUrl);

    // A monitor may be registered against a session this owner established for
    // the same retailer. The binding is validated before the row is written.
    if (body.sessionId !== undefined) {
      await validateSessionBinding(body.sessionId, ownerId, domain);
    }

    const extraction = {
      method: body.extraction?.method ?? "auto",
      priceSelectors: body.extraction?.priceSelectors ?? [],
      availabilitySelectors: body.extraction?.availabilitySelectors ?? [],
      excludeSelectors: body.extraction?.excludeSelectors ?? [],
    } satisfies Record<string, unknown>;

    const nextRunAt = new Date(now().getTime() + config.scheduler.firstRunDelaySeconds * 1000);
    const monitor = await deps.monitors.create({
      productId: body.productId,
      productName: body.productName ?? null,
      url,
      domain,
      frequencySeconds: target.frequencySeconds,
      currency: body.currency ?? "AUD",
      callbackUrl,
      extraction,
      metadata: body.metadata ?? {},
      enabled: body.enabled ?? true,
      nextRunAt,
      ownerId,
      sessionId: body.sessionId ?? null,
    });

    logger.info(
      {
        monitorId: monitor.id,
        productId: monitor.productId,
        domain: monitor.domain,
        frequencySeconds: monitor.frequencySeconds,
        sessionId: monitor.sessionId,
      },
      "monitor registered",
    );

    reply.header("location", `/api/v1/monitors/${monitor.id}`);
    reply.status(201).send({
      monitorId: monitor.id,
      productId: monitor.productId,
      status: monitor.status,
      registeredAt: monitor.registeredAt.toISOString(),
      nextRunAt: monitor.nextRunAt ? monitor.nextRunAt.toISOString() : null,
      acceptedFrequencySeconds: monitor.frequencySeconds,
      currency: monitor.currency,
      domain: monitor.domain,
      url: monitor.url,
      callbackUrl: monitor.callbackUrl,
      sessionId: monitor.sessionId,
    });
  });

  app.get("/api/v1/monitors", async (request, reply) => {
    const query = parseOrThrow(listMonitorsQuerySchema, request.query);
    const monitors = await deps.monitors.list({
      status: query.status,
      productId: query.productId,
      limit: query.limit,
      offset: query.offset,
    });
    const counts = await deps.monitors.countByStatus();
    reply.status(200).send({
      items: monitors.map(presentMonitorSummary),
      count: monitors.length,
      limit: query.limit,
      offset: query.offset,
      totals: counts,
    });
  });

  app.get("/api/v1/monitors/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const monitor = await loadMonitor(id);
    reply.status(200).send(presentMonitor(monitor));
  });

  app.patch("/api/v1/monitors/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const ownerId = ownerOf(request);
    const body = parseOrThrow(patchMonitorSchema, request.body);
    const existing = await loadMonitor(id);

    const patch: Parameters<MonitorRepository["update"]>[1] = {};
    let scheduleChanged = false;

    if (body.url !== undefined) {
      const target = describeTarget(body.url, existing.frequencySeconds, frequencyLimits());
      const validated = await validateMonitorUrl(target.url);
      patch.url = validated.url;
      patch.domain = validated.domain;
      scheduleChanged = true;
    }
    if (body.callbackUrl !== undefined) {
      patch.callbackUrl = await validateCallbackUrl(body.callbackUrl);
    }
    if (body.frequencySeconds !== undefined) {
      describeTarget(existing.url, body.frequencySeconds, frequencyLimits());
      patch.frequencySeconds = body.frequencySeconds;
      scheduleChanged = true;
    }
    if (body.currency !== undefined) patch.currency = body.currency;
    if (body.productName !== undefined) patch.productName = body.productName;
    if (body.metadata !== undefined) patch.metadata = body.metadata;
    if (body.extraction !== undefined) {
      patch.extraction = {
        method: body.extraction.method ?? existing.extraction.method,
        priceSelectors: body.extraction.priceSelectors ?? existing.extraction.priceSelectors,
        availabilitySelectors: body.extraction.availabilitySelectors ?? existing.extraction.availabilitySelectors,
        excludeSelectors: body.extraction.excludeSelectors ?? existing.extraction.excludeSelectors,
      };
    }
    if (body.enabled !== undefined) patch.enabled = body.enabled;

    // Rebinding a session is validated exactly like the initial binding: the
    // session must be this owner's, for the monitor's retailer, and usable.
    // `null` explicitly unbinds (the monitor then runs ephemerally).
    if (body.sessionId !== undefined) {
      if (body.sessionId !== null) {
        await validateSessionBinding(body.sessionId, ownerId, patch.domain ?? existing.domain);
      }
      patch.sessionId = body.sessionId;
    }


    // A frequency or URL change re-bases the schedule from now. There is still
    // only one row in monitor_jobs, so there can never be a second scheduled job.
    if (scheduleChanged && existing.status === "active") {
      const frequency = patch.frequencySeconds ?? existing.frequencySeconds;
      patch.nextRunAt = new Date(now().getTime() + frequency * 1000);
    }
    // Re-enabling a monitor whose schedule was cleared must give it a schedule.
    if (body.enabled === true && existing.status === "active" && existing.nextRunAt === null) {
      patch.nextRunAt = new Date(now().getTime() + existing.frequencySeconds * 1000);
    }

    const updated = await deps.monitors.update(id, patch);
    if (!updated) throw new ServiceError("NOT_FOUND_RESOURCE", `Monitor ${id} was not found`, 404);
    logger.info({ monitorId: id, fields: Object.keys(body), scheduleChanged }, "monitor updated");
    reply.status(200).send(presentMonitor(updated));
  });

  app.post("/api/v1/monitors/:id/pause", async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = await loadMonitor(id);
    if (existing.status === "paused") {
      reply.status(200).send({ ...presentMonitor(existing), alreadyPaused: true });
      return;
    }
    const paused = await deps.monitors.pause(id);
    if (!paused) throw new ServiceError("NOT_FOUND_RESOURCE", `Monitor ${id} was not found`, 404);
    const cancelled = await deps.executions.cancelActive(id, "MONITOR_PAUSED", "The monitor was paused before this execution ran");
    logger.info({ monitorId: id, cancelledExecutions: cancelled }, "monitor paused");
    reply.status(200).send({ ...presentMonitor(paused), cancelledExecutions: cancelled });
  });

  app.post("/api/v1/monitors/:id/resume", async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = await loadMonitor(id);
    if (existing.status === "active" && existing.enabled && existing.nextRunAt !== null) {
      reply.status(200).send({ ...presentMonitor(existing), alreadyActive: true });
      return;
    }
    const nextRunAt = new Date(now().getTime() + config.scheduler.firstRunDelaySeconds * 1000);
    const resumed = await deps.monitors.resume(id, nextRunAt);
    if (!resumed) throw new ServiceError("NOT_FOUND_RESOURCE", `Monitor ${id} was not found`, 404);
    logger.info({ monitorId: id, nextRunAt: nextRunAt.toISOString() }, "monitor resumed");
    reply.status(200).send(presentMonitor(resumed));
  });

  app.post("/api/v1/monitors/:id/run", async (request, reply) => {
    const { id } = request.params as { id: string };
    const monitor = await loadMonitor(id);
    if (monitor.status === "paused") {
      throw new ServiceError("CONFLICT", "The monitor is paused; resume it before requesting a run", 409, {
        monitorId: id,
        status: monitor.status,
      });
    }
    if (!monitor.enabled) {
      throw new ServiceError("CONFLICT", "The monitor is disabled; enable it before requesting a run", 409, {
        monitorId: id,
        status: monitor.status,
      });
    }
    const { execution, created } = await deps.executions.createOrReuseQueued({
      monitorId: id,
      trigger: "manual",
      scheduledFor: now(),
      availableAt: now(),
    });
    logger.info({ monitorId: id, executionId: execution.id, created }, "immediate run requested");
    reply.status(202).send({
      executionId: execution.id,
      monitorId: id,
      status: execution.status,
      trigger: execution.trigger,
      queued: created,
      duplicateOf: created ? null : execution.id,
      acceptedAt: now().toISOString(),
    });
  });

  app.delete("/api/v1/monitors/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = await deps.monitors.findById(id, { includeDeleted: true });
    if (!existing) throw new ServiceError("NOT_FOUND_RESOURCE", `Monitor ${id} was not found`, 404);
    if (existing.deletedAt !== null) {
      reply.status(200).send({
        monitorId: id,
        status: "deleted",
        deletedAt: existing.deletedAt.toISOString(),
        alreadyDeleted: true,
        historyRetained: true,
      });
      return;
    }
    const deleted = await deps.monitors.softDelete(id);
    const cancelled = await deps.executions.cancelActive(id, "MONITOR_DELETED", "The monitor was deleted before this execution ran");
    logger.info({ monitorId: id, cancelledExecutions: cancelled }, "monitor deleted");
    reply.status(200).send({
      monitorId: id,
      status: "deleted",
      deletedAt: deleted?.deletedAt ? deleted.deletedAt.toISOString() : now().toISOString(),
      cancelledExecutions: cancelled,
      historyRetained: true,
    });
  });

  app.get("/api/v1/monitors/:id/history", async (request, reply) => {
    const { id } = request.params as { id: string };
    const query = parseOrThrow(listHistoryQuerySchema, request.query);
    // History survives deletion, so a deleted monitor is still readable.
    const monitor = await loadMonitor(id, { includeDeleted: true });
    const [executions, observations] = await Promise.all([
      deps.executions.listForMonitor(id, { limit: query.limit, offset: query.offset }),
      deps.observations.listForMonitor(id, { limit: query.limit, offset: query.offset }),
    ]);
    reply.status(200).send({
      monitorId: monitor.id,
      productId: monitor.productId,
      status: monitor.status,
      frequencySeconds: monitor.frequencySeconds,
      executions: executions.map(presentExecution),
      observations: observations.map(presentObservation),
      count: executions.length,
      observationCount: observations.length,
      limit: query.limit,
      offset: query.offset,
    });
  });

  // ---- sessions ----------------------------------------------------------------
  //
  // A session is the persistent browser profile for one owner and one retailer.
  // Every route here is owner-scoped: the owner id comes from the authenticated
  // API key, never from the request body, so a caller cannot name somebody
  // else's session. Nothing in a response is cookie material — see
  // presentSession for the (count-only) shape.

  /** The owner id for this request: the authenticated key's fingerprint. */
  function ownerOf(request: FastifyRequest): string {
    const auth = (request as AuthedRequest).auth;
    if (!auth) throw new ServiceError("UNAUTHORIZED", "A valid API key is required", 401);
    return auth.actor;
  }

  /** Loads a session that this owner is allowed to see, or 404. */
  async function loadSessionForOwner(sessionId: string, ownerId: string) {
    const session = await deps.sessions.getSessionForOwner(sessionId, ownerId);
    if (!session) {
      // Deliberately NOT_FOUND rather than FORBIDDEN: another owner's session
      // must not be disclosed even by its existence.
      throw new ServiceError("NOT_FOUND_RESOURCE", `Session ${sessionId} was not found`, 404, { sessionId });
    }
    return session;
  }

  app.get("/api/v1/sessions", async (request, reply) => {
    const ownerId = ownerOf(request);
    const query = parseOrThrow(listSessionsQuerySchema, request.query);
    const sessions = await deps.sessions.listSessions({
      ownerId,
      domain: query.domain,
      health: query.health,
      includeRetired: query.includeRetired,
      limit: query.limit,
      offset: query.offset,
    });
    const totals = await deps.sessions.countByHealth(ownerId);
    reply.status(200).send({
      items: sessions.map(presentSession),
      count: sessions.length,
      limit: query.limit,
      offset: query.offset,
      totals,
    });
  });

  app.post("/api/v1/sessions", async (request, reply) => {
    const ownerId = ownerOf(request);
    const body = parseOrThrow(createSessionSchema, request.body);
    // The retailer domain is derived from the URL the user asked to visit, and
    // that URL goes through the same SSRF/destination policy as a monitor: a
    // session can never be pointed at an internal address.
    const { url, domain } = await validateMonitorUrl(body.url);

    const result = await deps.sessionManager.createSession({
      ownerId,
      domain,
      startUrl: url,
      metadata: body.metadata,
    });

    const override = (request as AuthedRequest).audit;
    if (override) {
      override.entityId = result.session.sessionId;
      override.action = result.created ? "POST /api/v1/sessions (session created)" : "POST /api/v1/sessions (existing session reused)";
      override.metadata = {
        sessionId: result.session.sessionId,
        domain: result.session.retailerDomain,
        created: result.created,
        health: result.session.health,
      };
    }

    logger.info(
      {
        sessionId: result.session.sessionId,
        domain: result.session.retailerDomain,
        created: result.created,
        health: result.session.health,
      },
      "session create requested",
    );

    // 201 for a new session, 200 when an active session already existed for the
    // same owner and retailer (the duplicate-creation guard).
    reply.header("location", `/api/v1/sessions/${result.session.sessionId}`);
    reply.status(result.created ? 201 : 200).send({
      ...presentSession(result.session),
      created: result.created,
      interaction: result.interaction,
    });
  });

  app.get("/api/v1/sessions/:id", async (request, reply) => {
    const ownerId = ownerOf(request);
    const { id } = request.params as { id: string };
    const session = await loadSessionForOwner(id, ownerId);
    reply.status(200).send(presentSession(session));
  });

  app.post("/api/v1/sessions/:id/renew", async (request, reply) => {
    const ownerId = ownerOf(request);
    const { id } = request.params as { id: string };
    // The body is optional (a reason is recorded in the audit trail).
    const body = parseOrThrow(sessionActionSchema, request.body ?? {});
    await loadSessionForOwner(id, ownerId);

    const result = await deps.sessionManager.renewSession(id, ownerId);
    if (result.error === "NOT_FOUND_RESOURCE") {
      throw new ServiceError("NOT_FOUND_RESOURCE", `Session ${id} was not found`, 404, { sessionId: id });
    }
    if (result.error === "CONFLICT") {
      throw new ServiceError("CONFLICT", "A retired session cannot be renewed", 409, { sessionId: id });
    }
    if (!result.session) {
      throw new ServiceError("NOT_FOUND_RESOURCE", `Session ${id} was not found`, 404, { sessionId: id });
    }

    const override = (request as AuthedRequest).audit;
    if (override) {
      override.entityId = id;
      override.action = "POST /api/v1/sessions/:id/renew";
      override.metadata = { sessionId: id, reason: body?.reason ?? null, health: result.session.health };
    }

    logger.info({ sessionId: id, domain: result.session.retailerDomain, health: result.session.health }, "session renewal requested");
    reply.status(200).send({
      ...presentSession(result.session),
      renewed: true,
      interaction: result.interaction,
    });
  });

  app.post("/api/v1/sessions/:id/retire", async (request, reply) => {
    const ownerId = ownerOf(request);
    const { id } = request.params as { id: string };
    const body = parseOrThrow(sessionActionSchema, request.body ?? {});
    await loadSessionForOwner(id, ownerId);

    const retired = await deps.sessionManager.retireSession(id, ownerId, body?.reason);
    if (!retired) throw new ServiceError("NOT_FOUND_RESOURCE", `Session ${id} was not found`, 404, { sessionId: id });

    const override = (request as AuthedRequest).audit;
    if (override) {
      override.entityId = id;
      override.action = "POST /api/v1/sessions/:id/retire";
      override.metadata = { sessionId: id, reason: body?.reason ?? null, cleanupState: retired.cleanupState };
    }

    logger.info({ sessionId: id, cleanupState: retired.cleanupState }, "session retirement requested");
    reply.status(200).send({ ...presentSession(retired), retired: true });
  });

  app.post("/api/v1/sessions/:id/cleanup", async (request, reply) => {
    const ownerId = ownerOf(request);
    const { id } = request.params as { id: string };
    parseOrThrow(sessionActionSchema, request.body ?? {});
    const session = await loadSessionForOwner(id, ownerId);
    const alreadyClean = session.cleanupState === "cleaned";
    if (!alreadyClean && session.health !== "retired" && session.health !== "expired") {
      // Cleaning a live session's profile would pull the profile out from
      // under a running monitor, so only retired or expired sessions qualify.
      throw new ServiceError(
        "CONFLICT",
        "Only a retired or expired session can be cleaned up; retire it first",
        409,
        { sessionId: id, health: session.health },
      );
    }

    const cleaned = await deps.sessionManager.cleanupSession(id, ownerId);
    if (!cleaned) throw new ServiceError("NOT_FOUND_RESOURCE", `Session ${id} was not found`, 404, { sessionId: id });

    const override = (request as AuthedRequest).audit;
    if (override) {
      override.entityId = id;
      override.action = "POST /api/v1/sessions/:id/cleanup";
      override.metadata = { sessionId: id, alreadyClean, cleanupState: cleaned.cleanupState };
    }

    logger.info({ sessionId: id, alreadyClean, cleanupState: cleaned.cleanupState }, "session cleanup requested");
    reply.status(200).send({ ...presentSession(cleaned), cleaned: true, alreadyClean });
  });

  // ---- executions --------------------------------------------------------------
  app.get("/api/v1/executions/:executionId", async (request, reply) => {
    const { executionId } = request.params as { executionId: string };
    const execution = await deps.executions.findById(executionId);
    if (!execution) {
      throw new ServiceError("NOT_FOUND_RESOURCE", `Execution ${executionId} was not found`, 404, { executionId });
    }
    const observation = execution.observationId ? await deps.observations.findByExecution(executionId) : null;
    reply.status(200).send({
      ...presentExecution(execution),
      observation: observation ? presentObservation(observation) : null,
    });
  });

  // ---- events (pull API + replay) ----------------------------------------------
  //
  // Every event route is owner-scoped. The owner comes from the authenticated
  // API key, never from the request, so a caller cannot read, replay or even
  // confirm the existence of another owner's event: a foreign event id is
  // reported as NOT_FOUND rather than FORBIDDEN.
  app.get("/api/v1/events", async (request, reply) => {
    const ownerId = ownerOf(request);
    const query = parseOrThrow(listEventsQuerySchema, request.query);
    const events = await deps.events.listAfter({
      ownerId,
      after: query.after,
      limit: query.limit,
      monitorId: query.monitorId,
      deliveryStatus: query.deliveryStatus,
    });
    const last = events[events.length - 1];
    reply.status(200).send({
      items: events.map(presentEvent),
      count: events.length,
      limit: query.limit,
      nextCursor: last ? last.id : (query.after ?? null),
      hasMore: events.length === query.limit,
    });
  });

  app.get("/api/v1/events/:eventId", async (request, reply) => {
    const ownerId = ownerOf(request);
    const { eventId } = request.params as { eventId: string };
    const event = await deps.events.findByIdForOwner(eventId, ownerId);
    if (!event) throw new ServiceError("NOT_FOUND_RESOURCE", `Event ${eventId} was not found`, 404, { eventId });
    const deliveries = await deps.deliveries.listForEvent(eventId);
    reply.status(200).send({
      ...presentEvent(event),
      attempts: deliveries.map((delivery) => ({
        attempt: delivery.attempt,
        status: delivery.status,
        destinationKind: delivery.destinationKind,
        attemptedAt: delivery.attemptedAt ? delivery.attemptedAt.toISOString() : null,
        responseStatus: delivery.responseStatus,
        ackResult: delivery.ackResult,
        ackReason: delivery.ackReason,
        ackDuplicate: delivery.ackDuplicate,
        failureReason: delivery.failureReason,
        errorMessage: delivery.errorMessage,
        nextAttemptAt: delivery.nextAttemptAt ? delivery.nextAttemptAt.toISOString() : null,
      })),
    });
  });

  app.post("/api/v1/events/:eventId/replay", async (request, reply) => {
    const ownerId = ownerOf(request);
    const { eventId } = request.params as { eventId: string };
    const body = parseOrThrow(replayEventSchema, request.body ?? {});
    // Owner-scoped lookup: another owner's event does not exist for this caller.
    const event = await deps.events.findByIdForOwner(eventId, ownerId);
    if (!event) throw new ServiceError("NOT_FOUND_RESOURCE", `Event ${eventId} was not found`, 404, { eventId });

    // When Price Track is the configured receiver the destination is
    // operator-controlled, so a caller cannot name one; a caller-supplied
    // callbackUrl is refused rather than silently ignored.
    const configuredReceiver = config.priceTrack.enabled;
    const callbackUrl = body.callbackUrl;
    let destinationKind: "price_track" | "generic";
    let resolvedCallbackUrl: string;

    if (configuredReceiver) {
      if (callbackUrl !== undefined) {
        throw new ServiceError(
          "VALIDATION_ERROR",
          "This service delivers events to the configured Price Track receiver; a callbackUrl cannot be supplied",
          400,
          { eventId },
        );
      }
      destinationKind = "price_track";
      resolvedCallbackUrl = monitorCallbackUrlOrSelf(event);
    } else if (callbackUrl !== undefined) {
      destinationKind = "generic";
      resolvedCallbackUrl = callbackUrl;
    } else {
      const monitor = await deps.monitors.findById(event.monitorId, { includeDeleted: true });
      if (!monitor) {
        throw new ServiceError("CONFLICT", "The event's monitor no longer exists; supply callbackUrl explicitly", 409, { eventId });
      }
      destinationKind = "generic";
      resolvedCallbackUrl = monitor.callbackUrl;
    }

    // The destination is re-validated at replay time, not only at registration
    // time: the SSRF policy may have tightened since the monitor was created.
    const validated = destinationKind === "price_track" ? resolvedCallbackUrl : await validateCallbackUrl(resolvedCallbackUrl);
    const replayed = await deps.notifier.replay(eventId, validated, ownerId, destinationKind);
    if (!replayed) throw new ServiceError("NOT_FOUND_RESOURCE", `Event ${eventId} was not found`, 404, { eventId });
    logger.info({ eventId, destinationKind, destination: describeDestinationHost(validated) }, "event replay queued");
    reply.status(202).send({
      eventId,
      status: "queued",
      destinationKind,
      // Never echo a signed destination or a credential back to the caller.
      callbackUrl: destinationKind === "price_track" ? null : validated,
      deliveryStatus: "pending",
      replayedAt: now().toISOString(),
    });
  });

  /** The stored callback URL, used only to keep delivery_kind bookkeeping honest. */
  function monitorCallbackUrlOrSelf(event: { monitorId: string }): string {
    // The Price Track endpoint is resolved from configuration at send time, so
    // the value persisted on the delivery row is a placeholder that is never
    // used as a URL for this kind.
    return `price_track://${event.monitorId}`;
  }

  /** A host-only description of a destination, for logs. No path, no query, no secret. */
  function describeDestinationHost(url: string): string {
    try {
      return new URL(url).host;
    } catch {
      return "invalid";
    }
  }

  // ---- status and metrics ------------------------------------------------------
  app.get("/api/v1/status", async (_request, reply) => {
    const started = Date.now();
    await pool.query("select 1");
    const dbLatencyMs = Date.now() - started;
    const [counts, executions, deliveries, workers] = await Promise.all([
      deps.monitors.countByStatus(),
      deps.metrics.executionMetrics(),
      deps.deliveries.countPending(),
      deps.instances.list(),
    ]);
    reply.status(200).send({
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      status: "ok",
      time: now().toISOString(),
      database: { connected: true, latencyMs: dbLatencyMs },
      monitors: {
        total: counts.active + counts.paused,
        active: counts.active,
        paused: counts.paused,
        deleted: 0,
      },
      executions: {
        total: executions.total,
        successful: executions.success,
        failed: executions.failed,
        ambiguous: executions.ambiguous,
        queued: executions.queued,
        running: executions.running,
        pendingJobs: executions.queued,
        lastExecutionAt: executions.lastExecutionAt ? executions.lastExecutionAt.toISOString() : null,
        nextExecutionAt: executions.earliestNextRunAt ? executions.earliestNextRunAt.toISOString() : null,
        averageDurationMs: executions.avgDurationMs,
      },
      webhooks: { pendingDeliveries: deliveries },
      scheduler: { enabled: config.scheduler.enabled, tickMs: config.scheduler.tickMs },
      runtime: deps.runtime.snapshot(),
      workers: workers.map((worker) => ({
        instanceId: worker.instanceId,
        role: worker.role,
        startedAt: worker.startedAt.toISOString(),
        lastHeartbeatAt: worker.lastHeartbeatAt.toISOString(),
      })),
    });
  });

  app.get("/api/v1/metrics", async (_request, reply) => {
    const snapshot = await deps.metrics.snapshot();
    reply.status(200).send({
      generatedAt: now().toISOString(),
      service: SERVICE_NAME,
      monitors: snapshot.monitors,
      executions: {
        total: snapshot.executions.total,
        successful: snapshot.executions.success,
        failed: snapshot.executions.failed,
        ambiguous: snapshot.executions.ambiguous,
        cancelled: snapshot.executions.cancelled,
        queued: snapshot.executions.queued,
        running: snapshot.executions.running,
        pendingJobs: snapshot.executions.queued,
        averageDurationMs: snapshot.executions.avgDurationMs,
        lastExecutionAt: snapshot.executions.lastExecutionAt ? snapshot.executions.lastExecutionAt.toISOString() : null,
        nextExecutionAt: snapshot.executions.earliestNextRunAt
          ? snapshot.executions.earliestNextRunAt.toISOString()
          : null,
      },
      extractionFailure: {
        totalFinished: snapshot.extractions.totalFinished,
        failed: snapshot.extractions.failedExtractions,
        failureRate: snapshot.extractions.failureRate,
        byErrorCode: snapshot.extractions.byErrorCode,
      },
      webhooks: {
        pending: snapshot.deliveries.pending,
        delivered: snapshot.deliveries.delivered,
        deadLetter: snapshot.deliveries.deadLetter,
        pendingAttempts: snapshot.deliveries.pendingAttemptRows,
        lastAttemptAt: snapshot.lastWebhookAttemptAt ? snapshot.lastWebhookAttemptAt.toISOString() : null,
      },
      retailerFailureRates: snapshot.retailerFailureRates,
      runtime: deps.runtime.snapshot(),
      errorCodes: Object.fromEntries(Object.entries(ERROR_CODES).map(([code, meta]) => [code, meta.transient])),
    });
  });

  return app;
}
