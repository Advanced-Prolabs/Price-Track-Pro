import type { Queryable } from "../pool.js";
import type { DestinationKind, DeliveryFailureReason } from "../../events/delivery-policy.js";

export type DeliveryRowStatus = "pending" | "delivered" | "failed" | "dead_letter";

export interface DeliveryRecord {
  id: string;
  eventId: string;
  callbackUrl: string;
  attempt: number;
  status: DeliveryRowStatus;
  scheduledAt: Date;
  attemptedAt: Date | null;
  responseStatus: number | null;
  responseBody: string | null;
  errorMessage: string | null;
  durationMs: number | null;
  signatureSha256: string | null;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
  nextAttemptAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  /** Which receiver contract this attempt targets. */
  destinationKind: DestinationKind;
  /** What the receiver said, when it said anything parseable. */
  ackResult: string | null;
  ackReason: string | null;
  ackDuplicate: boolean | null;
  /** Retry classification of the last failure. */
  failureReason: DeliveryFailureReason | null;
  idempotencyKey: string | null;
}

interface DeliveryRow {
  id: string;
  event_id: string;
  callback_url: string;
  attempt: number;
  status: DeliveryRowStatus;
  scheduled_at: Date;
  attempted_at: Date | null;
  response_status: number | null;
  response_body: string | null;
  error_message: string | null;
  duration_ms: number | null;
  signature_sha256: string | null;
  lease_owner: string | null;
  lease_expires_at: Date | null;
  next_attempt_at: Date | null;
  created_at: Date;
  updated_at: Date;
  destination_kind: DestinationKind;
  ack_result: string | null;
  ack_reason: string | null;
  ack_duplicate: boolean | null;
  failure_reason: DeliveryFailureReason | null;
  idempotency_key: string | null;
}

const COLUMN_LIST = [
  "id",
  "event_id",
  "callback_url",
  "attempt",
  "status",
  "scheduled_at",
  "attempted_at",
  "response_status",
  "response_body",
  "error_message",
  "duration_ms",
  "signature_sha256",
  "lease_owner",
  "lease_expires_at",
  "next_attempt_at",
  "created_at",
  "updated_at",
  "destination_kind",
  "ack_result",
  "ack_reason",
  "ack_duplicate",
  "failure_reason",
  "idempotency_key",
];

const COLUMNS = COLUMN_LIST.join(", ");

export function mapDelivery(row: DeliveryRow): DeliveryRecord {
  return {
    id: row.id,
    eventId: row.event_id,
    callbackUrl: row.callback_url,
    attempt: row.attempt,
    status: row.status,
    scheduledAt: row.scheduled_at,
    attemptedAt: row.attempted_at,
    responseStatus: row.response_status,
    responseBody: row.response_body,
    errorMessage: row.error_message,
    durationMs: row.duration_ms,
    signatureSha256: row.signature_sha256,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    nextAttemptAt: row.next_attempt_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    destinationKind: row.destination_kind,
    ackResult: row.ack_result,
    ackReason: row.ack_reason,
    ackDuplicate: row.ack_duplicate,
    failureReason: row.failure_reason,
    idempotencyKey: row.idempotency_key,
  };
}

/** A delivery row joined with the event it carries, ready to be sent. */
export interface ClaimedDelivery {
  delivery: DeliveryRecord;
  event: {
    id: string;
    eventType: string;
    executionId: string;
    monitorId: string;
    productId: string | null;
    payload: Record<string, unknown>;
    schemaVersion: number;
    idempotencyKey: string | null;
    /** The state of the event itself, so a delivered event is never re-sent. */
    deliveryStatus: string;
  };
}

/**
 * Per-attempt delivery log. One row is created when an event becomes due; a
 * retry creates the next attempt row only after the previous one failed, so the
 * attempt number is always dense and auditable.
 *
 * Concurrency is handled by the database, not by application locks:
 *
 *   * `claimDue` selects due attempts with FOR UPDATE SKIP LOCKED and stamps a
 *     lease in the same statement, so two workers cannot claim the same attempt;
 *   * a lease has an expiry, so a worker that dies mid-send cannot lock an
 *     attempt forever — the next worker reclaims it once the lease has lapsed;
 *   * an attempt number is unique per event, so a retry racing a reclaim can
 *     only ever roll back on the unique constraint, never double-send.
 */
export class DeliveryRepository {
  constructor(private readonly db: Queryable) {}

  /**
   * Creates the first delivery attempt for a newly created event.
   *
   * `(event_id, attempt)` is unique, so this is idempotent: exactly one attempt
   * 1 ever exists per event.
   */
  async enqueueForEvent(
    eventId: string,
    callbackUrl: string,
    scheduledAt: Date,
    options: { destinationKind?: DestinationKind; idempotencyKey?: string | null } = {},
  ): Promise<DeliveryRecord | null> {
    const result = await this.db.query<DeliveryRow>(
      `insert into webhook_deliveries (event_id, callback_url, attempt, status, scheduled_at, destination_kind, idempotency_key)
       values ($1, $2, 1, 'pending', $3, $4, $5)
       on conflict (event_id, attempt) do nothing
       returning ${COLUMNS}`,
      [eventId, callbackUrl, scheduledAt, options.destinationKind ?? "generic", options.idempotencyKey ?? null],
    );
    const row = result.rows[0];
    if (!row) return null;
    return mapDelivery(row);
  }

  /**
   * Claims due delivery attempts atomically.
   *
   * The CTE selects due, unleased (or lease-expired) attempts ordered by when
   * they became due and by event sequence — that ordering is the delivery
   * ordering guarantee: for one monitor, events are sent in the order they were
   * created. The lease is stamped in the same UPDATE, so the claim is atomic.
   *
   * An event that is no longer `pending` is excluded: a delivered or
   * dead-lettered event is never sent again by the worker, even if a stale
   * attempt row somehow survived.
   */
  async claimDue(batchSize: number, leaseOwner: string, leaseSeconds: number, now: Date): Promise<ClaimedDelivery[]> {
    const result = await this.db.query<DeliveryRow & {
      e_id: string;
      e_event_type: string;
      e_execution_id: string;
      e_monitor_id: string;
      e_product_id: string | null;
      e_payload: Record<string, unknown>;
      e_schema_version: number;
      e_idempotency_key: string | null;
      e_delivery_status: string;
    }>(
      `update webhook_deliveries d
          set lease_owner = $1, lease_expires_at = $4::timestamptz + make_interval(secs => $3), updated_at = now()
         from (
           select d2.id
             from webhook_deliveries d2
             join outbound_events e2 on e2.id = d2.event_id
            where d2.status = 'pending'
              and e2.delivery_status = 'pending'
              and d2.scheduled_at <= $2
              and (d2.lease_owner is null or d2.lease_expires_at <= $2)
            order by d2.scheduled_at asc, e2.sequence asc
            limit $5
            for update of d2 skip locked
         ) picked, outbound_events e
        where d.id = picked.id and e.id = d.event_id
        returning d.${COLUMN_LIST.join(", d.")},
                  e.id as e_id, e.event_type as e_event_type, e.execution_id as e_execution_id,
                  e.monitor_id as e_monitor_id, e.product_id as e_product_id, e.payload as e_payload,
                  e.schema_version as e_schema_version, e.idempotency_key as e_idempotency_key,
                  e.delivery_status as e_delivery_status`,
      [leaseOwner, now, leaseSeconds, now, batchSize],
    );
    return result.rows.map((row) => ({
      delivery: mapDelivery(row),
      event: {
        id: row.e_id,
        eventType: row.e_event_type,
        executionId: row.e_execution_id,
        monitorId: row.e_monitor_id,
        productId: row.e_product_id,
        payload: row.e_payload,
        schemaVersion: row.e_schema_version,
        idempotencyKey: row.e_idempotency_key,
        deliveryStatus: row.e_delivery_status,
      },
    }));
  }

  /**
   * Records a successful delivery, including what the receiver acknowledged.
   *
   * The attempt row and the event row are updated in a single statement (a
   * CTE), so there is no window where the attempt is `delivered` and the event
   * is still `pending`. That window would let a recovery sweep enqueue another
   * attempt for an event the receiver has already accepted.
   *
   * `ackDuplicate` records that the receiver had already processed this event —
   * delivery is complete, and the downstream effect happened once.
   */
  async completeDelivery(
    deliveryId: string,
    eventId: string,
    details: {
      responseStatus: number;
      responseBody: string;
      durationMs: number;
      signatureSha256: string;
      ackResult: string | null;
      ackReason: string | null;
      ackDuplicate: boolean | null;
    },
  ): Promise<void> {
    await this.db.query(
      `with completed as (
         update webhook_deliveries
            set status = 'delivered', attempted_at = now(), response_status = $3, response_body = $4,
                duration_ms = $5, signature_sha256 = $6, error_message = null,
                ack_result = $7, ack_reason = $8, ack_duplicate = $9, failure_reason = null,
                lease_owner = null, lease_expires_at = null, next_attempt_at = null, updated_at = now()
          where id = $1 and status = 'pending'
          returning event_id
       )
       update outbound_events
          set delivery_status = 'delivered', updated_at = now()
        where id = $2 and id in (select event_id from completed)`,
      [
        deliveryId,
        eventId,
        details.responseStatus,
        details.responseBody.slice(0, 2000),
        details.durationMs,
        details.signatureSha256,
        details.ackResult,
        details.ackReason,
        details.ackDuplicate,
      ],
    );
  }

  /** Releases a lease without altering the attempt, for a claim that must not be sent. */
  async releaseLease(id: string): Promise<void> {
    await this.db.query(
      `update webhook_deliveries
          set lease_owner = null, lease_expires_at = null, updated_at = now()
        where id = $1 and status = 'pending'`,
      [id],
    );
  }

  /**
   * Records a failed attempt and, when the policy says to retry, enqueues the
   * next attempt with its own `scheduled_at` (the persistent available-at).
   *
   * Returns true when another attempt was enqueued. A permanent failure or an
   * exhausted attempt budget ends with `nextAttemptAt: null` and dead-letter.
   */
  async markFailed(
    id: string,
    details: {
      eventId: string;
      callbackUrl: string;
      attempt: number;
      destinationKind: DestinationKind;
      idempotencyKey: string | null;
      responseStatus: number | null;
      responseBody: string | null;
      errorMessage: string;
      durationMs: number;
      nextAttemptAt: Date | null;
      deadLetter: boolean;
      failureReason: DeliveryFailureReason;
      ackResult?: string | null;
      ackReason?: string | null;
    },
  ): Promise<boolean> {
    await this.db.query(
      `update webhook_deliveries
          set status = $2, attempted_at = now(), response_status = $3, response_body = $4,
              error_message = $5, duration_ms = $6, lease_owner = null, lease_expires_at = null,
              next_attempt_at = $7, failure_reason = $8, ack_result = $9, ack_reason = $10, updated_at = now()
        where id = $1`,
      [
        id,
        details.deadLetter ? "dead_letter" : "failed",
        details.responseStatus,
        details.responseBody ? details.responseBody.slice(0, 2000) : null,
        details.errorMessage.slice(0, 1000),
        details.durationMs,
        details.nextAttemptAt,
        details.failureReason,
        details.ackResult ?? null,
        details.ackReason ?? null,
      ],
    );
    if (details.nextAttemptAt === null) return false;
    const next = await this.db.query<DeliveryRow>(
      `insert into webhook_deliveries
         (event_id, callback_url, attempt, status, scheduled_at, destination_kind, idempotency_key)
       values ($1, $2, $3, 'pending', $4, $5, $6)
       on conflict (event_id, attempt) do nothing
       returning ${COLUMNS}`,
      [
        details.eventId,
        details.callbackUrl,
        details.attempt + 1,
        details.nextAttemptAt,
        details.destinationKind,
        details.idempotencyKey,
      ],
    );
    return (next.rowCount ?? 0) > 0;
  }

  async listForEvent(eventId: string): Promise<DeliveryRecord[]> {
    const result = await this.db.query<DeliveryRow>(
      `select ${COLUMNS} from webhook_deliveries where event_id = $1 order by attempt asc`,
      [eventId],
    );
    return result.rows.map(mapDelivery);
  }

  /**
   * Replays an event: discards any queued attempt and starts again with the next
   * attempt number.
   *
   * The replay keeps the same event id and idempotency key, so a receiver that
   * already processed the event answers "duplicate" instead of acting twice.
   * That is what makes a replay safe after a lost acknowledgement.
   */
  async resetForReplay(
    eventId: string,
    callbackUrl: string,
    scheduledAt: Date,
    options: { destinationKind?: DestinationKind; idempotencyKey?: string | null } = {},
  ): Promise<void> {
    await this.db.query(
      `update webhook_deliveries
          set status = 'failed', lease_owner = null, lease_expires_at = null, next_attempt_at = null,
              error_message = coalesce(error_message, 'Superseded by an event replay'), updated_at = now()
        where event_id = $1 and status = 'pending'`,
      [eventId],
    );
    const maxAttempt = await this.db.query<{ max: string | null }>(
      `select max(attempt)::text as max from webhook_deliveries where event_id = $1`,
      [eventId],
    );
    const nextAttempt = Number(maxAttempt.rows[0]?.max ?? "0") + 1;
    await this.db.query(
      `insert into webhook_deliveries
         (event_id, callback_url, attempt, status, scheduled_at, destination_kind, idempotency_key)
       values ($1, $2, $3, 'pending', $4, $5, $6)`,
      [eventId, callbackUrl, nextAttempt, scheduledAt, options.destinationKind ?? "generic", options.idempotencyKey ?? null],
    );
  }

  /**
   * Releases attempts whose lease has expired (a crashed delivery worker).
   *
   * This makes a permanently locked attempt impossible: the lease is bounded, so
   * an attempt whose worker vanished becomes claimable again as soon as the lease
   * lapses, without any operator action. The statement only touches rows owned by
   * another worker — a worker never releases its own live lease.
   */
  async releaseExpiredLeases(now: Date, leaseOwner: string): Promise<number> {
    const result = await this.db.query(
      `update webhook_deliveries
          set lease_owner = null, lease_expires_at = null, updated_at = now()
        where status = 'pending' and lease_owner is not null and lease_owner <> $2
          and (lease_expires_at is null or lease_expires_at <= $1)`,
      [now, leaseOwner],
    );
    return result.rowCount ?? 0;
  }

  /**
   * Counts attempts whose lease has lapsed and that are due, so a recovery sweep
   * can be asserted on without claiming them.
   */
  async countLeaseExpired(now: Date): Promise<number> {
    const result = await this.db.query<{ count: string }>(
      `select count(*)::text as count from webhook_deliveries
        where status = 'pending' and lease_owner is not null and lease_expires_at is not null and lease_expires_at <= $1`,
      [now],
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  /**
   * Ensures pending events always have a due attempt (crash recovery).
   *
   * A pending event with no attempt row can only happen if a process died
   * between writing the event and writing its first attempt. Backfill closes
   * that window.
   *
   * Where the recovered attempt is sent is decided by the caller, not by this
   * repository. The repository has no configuration and cannot tell whether a
   * trusted receiver is configured, so the destination resolution that decides
   * where an event is allowed to go lives with the application layer
   * (`events/destination.ts`, via `resolveDestination`). `configured` carries
   * that decision:
   *
   *   * When a trusted receiver (Price Track) is configured, every recovered
   *     attempt targets it. A monitor's callbackUrl is never substituted for the
   *     trusted destination, so a recovered event cannot be redirected to a URL
   *     a caller registered.
   *   * When no receiver is configured, the most recent attempt's destination is
   *     used when there was one, so recovery does not change the contract an
   *     in-flight event was being delivered under; otherwise the monitor's
   *     callbackUrl over the generic contract.
   *
   * `eventTypes` restricts recovery to event types the configured destination
   * can actually accept: recovering an attempt for a type the receiver would
   * refuse would only dead-letter it.
   */
  async backfillMissingAttempts(
    now: Date,
    options: { configured?: { kind: DestinationKind; callbackUrl: string } | null; eventTypes?: readonly string[] | null } = {},
  ): Promise<number> {
    const configured = options.configured ?? null;
    const eventTypes = options.eventTypes ?? null;
    const result = await this.db.query(
      `insert into webhook_deliveries
         (event_id, callback_url, attempt, status, scheduled_at, destination_kind, idempotency_key)
       select e.id,
              coalesce($2::text,
                       (select d.callback_url from webhook_deliveries d where d.event_id = e.id order by d.attempt desc limit 1),
                       m.callback_url),
              coalesce((select max(d.attempt) from webhook_deliveries d where d.event_id = e.id), 0) + 1,
              'pending', $1,
              coalesce($3::text,
                       (select d.destination_kind from webhook_deliveries d where d.event_id = e.id order by d.attempt desc limit 1),
                       'generic'),
              e.idempotency_key
         from outbound_events e
         join monitor_jobs m on m.id = e.monitor_id
        where e.delivery_status = 'pending'
          and ($4::text[] is null or e.event_type = any($4::text[]))
          and not exists (select 1 from webhook_deliveries d where d.event_id = e.id and d.status = 'pending')
       on conflict (event_id, attempt) do nothing`,
      [now, configured ? configured.callbackUrl : null, configured ? configured.kind : null, eventTypes ? [...eventTypes] : null],
    );
    return result.rowCount ?? 0;
  }

  async countPending(): Promise<number> {
    const result = await this.db.query<{ count: string }>(
      `select count(*)::text as count from webhook_deliveries where status = 'pending'`,
    );
    return Number(result.rows[0]?.count ?? 0);
  }
}
