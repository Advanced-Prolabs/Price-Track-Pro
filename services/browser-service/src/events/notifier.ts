import type { AppConfig } from "../config.js";
import type { Logger } from "../logger.js";
import type { DeliveryRepository } from "../db/repositories/deliveries.js";
import type { EventRepository } from "../db/repositories/events.js";
import {
  SIGNATURE_HEADER,
  EVENT_ID_HEADER,
  EVENT_TYPE_HEADER,
  DELIVERY_ATTEMPT_HEADER,
  TIMESTAMP_HEADER,
  buildSignatureHeader,
} from "../security/hmac.js";
import { backoffDelayMs } from "../domain/backoff.js";

/**
 * The webhook delivery worker.
 *
 * An event is delivered by POSTing the exact JSON stored in outbound_events,
 * signed with HMAC-SHA256 over "<timestamp>.<body>". A non-2xx response (or a
 * network error) schedules the next attempt with exponential backoff. After the
 * attempt budget is exhausted the event is dead-lettered — it stays in the
 * database and remains pullable through GET /api/v1/events, so a receiver that
 * was down for a long time can still catch up.
 */

export interface NotifierDeps {
  config: AppConfig;
  logger: Logger;
  workerId: string;
  deliveries: DeliveryRepository;
  events: EventRepository;
  /** Injectable fetch for tests. */
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

export interface DeliveryTickResult {
  attempted: number;
  delivered: number;
  retried: number;
  deadLettered: number;
}

export class WebhookNotifier {
  private readonly fetchImpl: typeof fetch;
  private readonly leaseSeconds = 60;

  constructor(private readonly deps: NotifierDeps) {
    this.fetchImpl = deps.fetchImpl ?? ((...args) => fetch(...args));
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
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

    await Promise.all(
      claimed.map(async (item) => {
        try {
          const outcome = await this.deliverOne(item);
          if (outcome === "delivered") result.delivered += 1;
          else if (outcome === "dead_letter") result.deadLettered += 1;
          else result.retried += 1;
        } catch (error) {
          result.retried += 1;
          this.deps.logger.error(
            { eventId: item.event.id, attempt: item.delivery.attempt, err: error instanceof Error ? error.message : String(error) },
            "delivery worker error",
          );
        }
      }),
    );
    return result;
  }

  private async deliverOne(item: Awaited<ReturnType<DeliveryRepository["claimDue"]>>[number]): Promise<"delivered" | "retried" | "dead_letter"> {
    const { delivery, event } = item;
    const body = JSON.stringify(event.payload);
    const timestamp = Math.floor(this.now().getTime() / 1000);
    const signature = buildSignatureHeader(this.deps.config.webhook.signingSecret, timestamp, body);
    const started = Date.now();

    let responseStatus: number | null = null;
    let responseBody = "";
    let errorMessage = "";

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.deps.config.webhook.timeoutMs);
      try {
        const response = await this.fetchImpl(delivery.callbackUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "user-agent": "PriceTrack-BrowserService/1.0",
            [SIGNATURE_HEADER]: signature,
            [EVENT_ID_HEADER]: event.id,
            [EVENT_TYPE_HEADER]: event.eventType,
            [DELIVERY_ATTEMPT_HEADER]: String(delivery.attempt),
            [TIMESTAMP_HEADER]: String(timestamp),
          },
          body,
          signal: controller.signal,
        });
        responseStatus = response.status;
        responseBody = await response.text().catch(() => "");
      } finally {
        clearTimeout(timeout);
      }
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
    }

    const durationMs = Date.now() - started;
    const success = responseStatus !== null && responseStatus >= 200 && responseStatus < 300;

    if (success) {
      await this.deps.deliveries.markDelivered(delivery.id, {
        responseStatus: responseStatus!,
        responseBody,
        durationMs,
        signatureSha256: signature,
      });
      await this.deps.events.markDelivered(event.id);
      return "delivered";
    }

    const attemptsSoFar = delivery.attempt;
    const maxAttempts = Math.min(this.deps.config.webhook.maxAttempts, this.deps.config.webhook.deadLetterAfterAttempts);
    const deadLetter = attemptsSoFar >= maxAttempts;
    const nextAttemptAt = deadLetter
      ? null
      : new Date(
          this.now().getTime() +
            backoffDelayMs(attemptsSoFar + 1, this.deps.config.webhook.baseDelaySeconds, this.deps.config.webhook.maxDelaySeconds),
        );

    await this.deps.deliveries.markFailed(delivery.id, {
      eventId: event.id,
      callbackUrl: delivery.callbackUrl,
      attempt: attemptsSoFar,
      responseStatus,
      responseBody: responseBody || null,
      errorMessage: errorMessage || `HTTP ${responseStatus ?? "n/a"}`,
      durationMs,
      nextAttemptAt,
      deadLetter,
    });

    if (deadLetter) {
      await this.deps.events.markDeadLetter(event.id);
      this.deps.logger.warn({ eventId: event.id, attempts: attemptsSoFar }, "webhook dead-lettered after exhausting retries");
      return "dead_letter";
    }
    return "retried";
  }

  /** Replays an event: requeues it and creates a fresh delivery attempt. */
  async replay(eventId: string, callbackUrl: string): Promise<boolean> {
    const event = await this.deps.events.findById(eventId);
    if (!event) return false;
    await this.deps.events.requeue(eventId);
    await this.deps.deliveries.resetForReplay(eventId, callbackUrl, new Date());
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
