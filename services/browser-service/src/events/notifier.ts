import type { AppConfig } from "../config.js";
import type { Logger } from "../logger.js";
import type { DeliveryRepository, ClaimedDelivery } from "../db/repositories/deliveries.js";
import type { EventRepository } from "../db/repositories/events.js";
import { buildSignatureHeader } from "../security/hmac.js";
import { assertUrlAllowed, type DnsResolver } from "../security/url-policy.js";
import { computeRetryDelayMs } from "../domain/backoff.js";
import {
  classifyHttpFailure,
  classifyTransportFailure,
  decideRetry,
  parseAcknowledgement,
  parseRetryAfterMs,
  type DeliveryFailureReason,
  type DestinationKind,
  type RetryDisposition,
} from "./delivery-policy.js";
import {
  buildDeliveryRequest,
  describeDestination,
  resolveDestination,
  type DeliveryDestination,
} from "./destination.js";

/**
 * The webhook delivery worker.
 *
 * One pass (`tick`) claims due attempts atomically, sends each one signed, reads
 * the receiver's acknowledgement, and persists what happened. The rules it
 * applies live in `delivery-policy.ts` and `destination.ts` as pure functions so
 * they can be unit-tested without a database or a socket; this class is the
 * orchestration around them.
 *
 * What is guaranteed
 * ------------------
 *   * An event is never lost: it is persisted before any send is attempted, and a
 *     failed send never deletes it.
 *   * An event is never marked delivered on a bad answer: only a valid
 *     acknowledgement (or a receiver reporting a duplicate) completes it.
 *   * A permanent failure is not retried: the next send would be the same
 *     message to a receiver that already refused it. The event is dead-lettered,
 *     kept, and can be replayed once the cause is fixed.
 *   * A transient failure is retried with bounded exponential backoff plus
 *     positive jitter, honouring Retry-After when the receiver sent one.
 *   * Two workers cannot send the same attempt at once: the claim is an atomic
 *     UPDATE with a lease, and a lapsed lease is reclaimable.
 *   * A delivery failure never touches the polling execution. This worker never
 *     writes monitor_executions or monitor_jobs.
 *
 * What is NOT claimed
 * -------------------
 * Delivery is at-least-once, not exactly-once. A send whose response is lost
 * after the receiver processed it will be retried. Duplicate *effects* are
 * prevented by the receiver: it deduplicates on the event id, so a retry of a
 * processed event answers "duplicate" and acts once. The sender's guarantee is
 * therefore "at-least-once delivery, at-most-once effect for the Price Track
 * receiver", never exactly-once transport.
 */

export interface NotifierDeps {
  config: AppConfig;
  logger: Logger;
  workerId: string;
  deliveries: DeliveryRepository;
  events: EventRepository;
  /** Injectable fetch. */
  fetchImpl?: typeof fetch;
  now?: () => Date;
  /** Injectable randomness so jitter is deterministic in tests. */
  random?: () => number;
  /** Injectable resolver so the SSRF policy can be exercised without real DNS. */
  resolver?: DnsResolver;
}

export interface DeliveryTickResult {
  attempted: number;
  delivered: number;
  retried: number;
  deadLettered: number;
}

export class WebhookNotifier {
  private readonly fetchImpl: typeof fetch;
  private readonly leaseSeconds: number;

  constructor(private readonly deps: NotifierDeps) {
    this.fetchImpl = deps.fetchImpl ?? ((...args) => fetch(...args));
    this.leaseSeconds = deps.config.webhook.leaseSeconds;
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  private maxAttempts(): number {
    return Math.min(this.deps.config.webhook.maxAttempts, this.deps.config.webhook.deadLetterAfterAttempts);
  }

  /** One pass: claim due attempts and send them. */
  async tick(): Promise<DeliveryTickResult> {
    const result: DeliveryTickResult = { attempted: 0, delivered: 0, retried: 0, deadLettered: 0 };
    if (!this.deps.config.webhook.deliveryEnabled) return result;

    const claimed = await this.deps.deliveries.claimDue(
      this.deps.config.webhook.batchSize,
      this.deps.workerId,
      this.leaseSeconds,
      this.now(),
    );
    result.attempted = claimed.length;
    if (claimed.length === 0) return result;

    /**
     * Per-monitor ordering: attempts belonging to one monitor are sent in the
     * order they were claimed (which is creation order for events that became
     * due together). Different monitors are independent and go in parallel, so
     * ordering never costs throughput across monitors.
     */
    const byMonitor = new Map<string, ClaimedDelivery[]>();
    for (const item of claimed) {
      const group = byMonitor.get(item.event.monitorId);
      if (group) group.push(item);
      else byMonitor.set(item.event.monitorId, [item]);
    }

    await Promise.all(
      [...byMonitor.values()].map(async (group) => {
        for (const item of group) {
          try {
            const outcome = await this.deliverOne(item);
            if (outcome === "delivered") result.delivered += 1;
            else if (outcome === "dead_letter") result.deadLettered += 1;
            else result.retried += 1;
          } catch (error) {
            // An unexpected error leaves the attempt leased; the lease lapses and
            // another worker retries it. Nothing is lost.
            result.retried += 1;
            this.deps.logger.error(
              {
                eventId: item.event.id,
                attempt: item.delivery.attempt,
                err: error instanceof Error ? error.message : String(error),
              },
              "delivery worker error",
            );
          }
        }
      }),
    );
    return result;
  }

  /** Resolves and validates the destination for one attempt. */
  private async resolveValidatedDestination(item: ClaimedDelivery): Promise<DeliveryDestination> {
    const destination = resolveDestination(this.deps.config, {
      kind: item.delivery.destinationKind,
      callbackUrl: item.delivery.callbackUrl,
    });
    // The destination is validated at send time, not only when the monitor was
    // registered: DNS can change after registration, and the policy may have
    // tightened. This is what stops a registered callback URL from becoming an
    // SSRF vector later on.
    await assertUrlAllowed(destination.url, {
      policy: this.deps.config.network,
      resolver: this.deps.resolver,
    });
    return destination;
  }

  /** Sends one claimed attempt and persists the outcome. */
  private async deliverOne(item: ClaimedDelivery): Promise<"delivered" | "retried" | "dead_letter"> {
    const { delivery, event } = item;

    // Defence in depth: the claim already excluded non-pending events, but an
    // event must never be sent again once it is delivered or dead-lettered.
    // Only this attempt's own lease is released — never other workers' claims.
    if (event.deliveryStatus !== "pending") {
      await this.deps.deliveries.releaseLease(delivery.id);
      return "delivered";
    }

    const started = Date.now();
    const timestampSeconds = Math.floor(this.now().getTime() / 1000);

    let destination: DeliveryDestination | null = null;
    let responseStatus: number | null = null;
    let responseBody = "";
    let retryAfterMs: number | null = null;
    let transportError: unknown = null;
    let requestError: string | null = null;
    let signature = "";
    let failureReason: DeliveryFailureReason | null = null;
    let ackResult: string | null = null;
    let ackReason: string | null = null;

    try {
      destination = await this.resolveValidatedDestination(item);
      const request = buildDeliveryRequest({
        destination,
        event,
        attempt: delivery.attempt,
        timestampSeconds,
        body: JSON.stringify(event.payload),
      });
      signature = request.headers["x-pricetrack-signature"] ?? "";

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.deps.config.webhook.timeoutMs);
      try {
        const response = await this.fetchImpl(request.url, {
          method: "POST",
          headers: request.headers,
          body: request.body,
          signal: controller.signal,
        });
        responseStatus = response.status;
        retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"), this.now().getTime());
        responseBody = await response.text().catch(() => "");
      } finally {
        clearTimeout(timeout);
      }
    } catch (error) {
      transportError = error;
      requestError = error instanceof Error ? error.message : String(error);
    }

    const durationMs = Date.now() - started;

    // ---- a transport or destination failure: nothing was acknowledged ----------
    if (destination === null || transportError !== null) {
      const classification = this.classifyRequestFailure(transportError);
      failureReason = classification.reason;
      if (transportError !== null) {
        failureReason = classification.reason;
      }
      return this.recordFailure(item, {
        responseStatus,
        responseBody: responseBody || null,
        errorMessage: (requestError ?? "The destination could not be resolved or validated").slice(0, 500),
        durationMs,
        retryAfterMs,
        failureReason,
        disposition: classification.disposition,
        signature,
      });
    }

    // ---- an answer arrived: read it ------------------------------------------
    const ack = parseAcknowledgement(destination.kind as DestinationKind, responseStatus, responseBody);

    if (ack.kind === "accepted" || ack.kind === "duplicate") {
      // Attempt row and event row are completed in one statement, so there is no
      // window in which the event is still pending after the receiver accepted it.
      await this.deps.deliveries.completeDelivery(delivery.id, event.id, {
        responseStatus: responseStatus ?? 200,
        responseBody,
        durationMs,
        signatureSha256: signature,
        ackResult: ack.result ?? (ack.kind === "duplicate" ? "duplicate" : "accepted"),
        ackReason: ack.reason ?? null,
        ackDuplicate: ack.kind === "duplicate" ? true : (ack.duplicate ?? false),
      });
      this.deps.logger.debug(
        {
          eventId: event.id,
          attempt: delivery.attempt,
          destination: describeDestination(destination),
          ack: ack.result ?? ack.kind,
          duplicate: ack.kind === "duplicate",
        },
        "event delivered",
      );
      return "delivered";
    }

    // ---- a refusal, a bad acknowledgement, or a failed HTTP status ------------
    if (ack.kind === "refused") {
      // The receiver understood the message and said no. Retrying the same
      // message cannot change that, so this is permanent.
      ackResult = "refused";
      ackReason = ack.reason ?? null;
      return this.recordFailure(item, {
        responseStatus,
        responseBody,
        errorMessage: `The receiver refused the event: ${ack.reason ?? "refused"}`,
        durationMs,
        retryAfterMs: null,
        failureReason: "refused_by_receiver",
        disposition: "permanent",
        ackResult,
        ackReason,
        signature,
      });
    }

    if (ack.kind === "invalid" && responseStatus !== null && responseStatus >= 200 && responseStatus < 300) {
      // A 2xx whose body is not a valid acknowledgement. This is never treated as
      // success: the receiver has not confirmed it took the event.
      return this.recordFailure(item, {
        responseStatus,
        responseBody,
        errorMessage: `The receiver returned ${responseStatus} with an invalid acknowledgement`,
        durationMs,
        retryAfterMs: null,
        failureReason: "invalid_acknowledgement",
        disposition: "retry",
        signature,
      });
    }

    const classification = classifyHttpFailure(responseStatus ?? 0);
    return this.recordFailure(item, {
      responseStatus,
      responseBody,
      errorMessage: `The receiver answered ${responseStatus ?? "nothing"}${ack.reason ? ` (${ack.reason})` : ""}`,
      durationMs,
      retryAfterMs,
      failureReason: classification.reason,
      disposition: classification.disposition,
      signature,
    });
  }

  /** Classifies a failure that produced no HTTP answer. */
  private classifyRequestFailure(error: unknown): { reason: DeliveryFailureReason; disposition: RetryDisposition } {
    if (error === null || error === undefined) {
      // Destination resolution or validation failed (it threw before the send).
      return { reason: "destination_rejected", disposition: "permanent" };
    }
    return classifyTransportFailure(error);
  }

  /**
   * Persists a failed attempt: the failure record, the next attempt (with its
   * persistent available-at), and the event's dead-letter state.
   */
  private async recordFailure(
    item: ClaimedDelivery,
    input: {
      responseStatus: number | null;
      responseBody: string | null;
      errorMessage: string;
      durationMs: number;
      retryAfterMs: number | null;
      failureReason: DeliveryFailureReason;
      disposition: RetryDisposition;
      ackResult?: string | null;
      ackReason?: string | null;
      signature: string;
    },
  ): Promise<"retried" | "dead_letter"> {
    const { delivery, event } = item;
    const decision = decideRetry({
      attempt: delivery.attempt,
      maxAttempts: this.maxAttempts(),
      disposition: input.disposition,
    });

    let nextAttemptAt: Date | null = null;
    if (decision.retry) {
      const { delayMs } = computeRetryDelayMs({
        // One convention for both retry paths: the number passed here is the
        // ordinal of the retry being scheduled (1 = the first retry). A delivery
        // attempt that has just failed is attempt N, so the retry being
        // scheduled is retry N — the same numbering the executor uses, where an
        // execution's `attempt` counts retries already made. With a 30 s base
        // the first retry waits 30 s, the second 60 s, and so on.
        attempt: delivery.attempt,
        baseDelaySeconds: this.deps.config.webhook.baseDelaySeconds,
        maxDelaySeconds: this.deps.config.webhook.maxDelaySeconds,
        retryAfterMs: input.retryAfterMs,
        jitterRatio: this.deps.config.webhook.jitterRatio,
        random: this.deps.random,
      });
      nextAttemptAt = new Date(this.now().getTime() + delayMs);
    }

    await this.deps.deliveries.markFailed(delivery.id, {
      eventId: event.id,
      callbackUrl: delivery.callbackUrl,
      attempt: delivery.attempt,
      destinationKind: delivery.destinationKind,
      idempotencyKey: delivery.idempotencyKey,
      responseStatus: input.responseStatus,
      responseBody: input.responseBody,
      errorMessage: input.errorMessage,
      durationMs: input.durationMs,
      nextAttemptAt,
      deadLetter: decision.deadLetter,
      failureReason: input.failureReason,
      ackResult: input.ackResult ?? null,
      ackReason: input.ackReason ?? null,
    });

    if (decision.deadLetter) {
      await this.deps.events.markDeadLetter(event.id);
      this.deps.logger.warn(
        {
          eventId: event.id,
          attempt: delivery.attempt,
          failureReason: input.failureReason,
          disposition: input.disposition,
        },
        "event dead-lettered; replay it once the cause is fixed",
      );
      return "dead_letter";
    }

    this.deps.logger.warn(
      {
        eventId: event.id,
        attempt: delivery.attempt,
        failureReason: input.failureReason,
        nextAttemptAt: nextAttemptAt ? nextAttemptAt.toISOString() : null,
      },
      "delivery failed; retry scheduled",
    );
    return "retried";
  }

  /**
   * Replays an event owned by `ownerId`.
   *
   * The replay sends the same event id and idempotency key, so a receiver that
   * already processed the event answers "duplicate" rather than acting twice.
   * The owner predicate is part of the requeue statement, so a cross-owner
   * replay is a no-op regardless of what the caller asks for.
   */
  async replay(
    eventId: string,
    callbackUrl: string,
    ownerId: string,
    destinationKind: DestinationKind = "generic",
  ): Promise<boolean> {
    const event = await this.deps.events.requeueForOwner(eventId, ownerId);
    if (!event) return false;
    await this.deps.deliveries.resetForReplay(eventId, callbackUrl, this.now(), {
      destinationKind,
      idempotencyKey: event.idempotencyKey,
    });
    this.deps.logger.info({ eventId, ownerId, destinationKind }, "event replay queued");
    return true;
  }
}

/** Polling loop wrapper for the notifier. */
export class NotifierLoop {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inFlight = false;

  constructor(
    private readonly notifier: WebhookNotifier,
    private readonly intervalMs: number,
    private readonly logger: Logger,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    const schedule = (): void => {
      if (!this.running) return;
      this.timer = setTimeout(async () => {
        if (!this.inFlight) {
          this.inFlight = true;
          try {
            const result = await this.notifier.tick();
            if (result.attempted > 0) {
              this.logger.debug(result as unknown as Record<string, unknown>, "delivery tick");
            }
          } catch (error) {
            this.logger.error({ err: error instanceof Error ? error.message : String(error) }, "delivery tick threw");
          } finally {
            this.inFlight = false;
          }
        }
        schedule();
      }, this.intervalMs);
      this.timer.unref?.();
    };
    schedule();
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

/** Re-exported so callers that only need a signature helper keep one import. */
export { buildSignatureHeader };
