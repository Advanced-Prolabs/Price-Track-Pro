import type pg from "pg";
import type { Queryable } from "../pool.js";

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
}

const COLUMNS = `id, event_id, callback_url, attempt, status, scheduled_at, attempted_at, response_status,
  response_body, error_message, duration_ms, signature_sha256, lease_owner, lease_expires_at,
  next_attempt_at, created_at, updated_at`;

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
  };
}

/**
 * Per-attempt delivery log. One row is created when an event becomes due; a
 * retry creates the next attempt row only after the previous one failed, so the
 * attempt number is always dense and auditable.
 */
export class DeliveryRepository {
  constructor(private readonly db: Queryable) {}

  /** Creates the first delivery attempt for a newly created event. */
  async enqueueForEvent(eventId: string, callbackUrl: string, scheduledAt: Date): Promise<DeliveryRecord | null> {
    const result = await this.db.query<DeliveryRow>(
      `insert into webhook_deliveries (event_id, callback_url, attempt, status, scheduled_at)
       values ($1, $2, 1, 'pending', $3)
       on conflict (event_id, attempt) do nothing
       returning ${COLUMNS}`,
      [eventId, callbackUrl, scheduledAt],
    );
    const row = result.rows[0];
    if (!row) return null;
    return mapDelivery(row);
  }

  /**
   * Claims due delivery attempts. A lease stops two workers from sending the
   * same attempt twice.
   */
  async claimDue(batchSize: number, leaseOwner: string, leaseSeconds: number, now: Date): Promise<ClaimedDelivery[]> {
    const result = await this.db.query<DeliveryRow & {
      e_id: string;
      e_event_type: string;
      e_execution_id: string;
      e_monitor_id: string;
      e_product_id: string | null;
      e_payload: Record<string, unknown>;
    }>(
      `update webhook_deliveries d
          set lease_owner = $1, lease_expires_at = $4 + make_interval(secs => $3), updated_at = now()
         from (
           select id from webhook_deliveries
            where status = 'pending'
              and scheduled_at <= $2
              and (lease_owner is null or lease_expires_at <= $2)
            order by scheduled_at asc
            limit $5
            for update skip locked
         ) picked, outbound_events e
        where d.id = picked.id and e.id = d.event_id
        returning d.${COLUMNS.split(",").map((c) => c.trim()).join(", d.")},
                  e.id as e_id, e.event_type as e_event_type, e.execution_id as e_execution_id,
                  e.monitor_id as e_monitor_id, e.product_id as e_product_id, e.payload as e_payload`,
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
      },
    }));
  }

  async markDelivered(
    id: string,
    details: { responseStatus: number; responseBody: string; durationMs: number; signatureSha256: string },
  ): Promise<void> {
    await this.db.query(
      `update webhook_deliveries
          set status = 'delivered', attempted_at = now(), response_status = $2, response_body = $3,
              duration_ms = $4, signature_sha256 = $5, error_message = null,
              lease_owner = null, lease_expires_at = null, updated_at = now()
        where id = $1`,
      [id, details.responseStatus, details.responseBody.slice(0, 2000), details.durationMs, details.signatureSha256],
    );
  }

  /**
   * Records a failed attempt and schedules the next one. Returns true when
   * another attempt was enqueued.
   */
  async markFailed(
    id: string,
    details: {
      eventId: string;
      callbackUrl: string;
      attempt: number;
      responseStatus: number | null;
      responseBody: string | null;
      errorMessage: string;
      durationMs: number;
      nextAttemptAt: Date | null;
      deadLetter: boolean;
    },
  ): Promise<boolean> {
    await this.db.query(
      `update webhook_deliveries
          set status = $2, attempted_at = now(), response_status = $3, response_body = $4,
              error_message = $5, duration_ms = $6, lease_owner = null, lease_expires_at = null,
              next_attempt_at = $7, updated_at = now()
        where id = $1`,
      [
        id,
        details.deadLetter ? "dead_letter" : "failed",
        details.responseStatus,
        details.responseBody ? details.responseBody.slice(0, 2000) : null,
        details.errorMessage.slice(0, 1000),
        details.durationMs,
        details.nextAttemptAt,
      ],
    );
    if (details.nextAttemptAt === null) return false;
    const next = await this.db.query<DeliveryRow>(
      `insert into webhook_deliveries (event_id, callback_url, attempt, status, scheduled_at)
       values ($1, $2, $3, 'pending', $4)
       on conflict (event_id, attempt) do nothing
       returning ${COLUMNS}`,
      [details.eventId, details.callbackUrl, details.attempt + 1, details.nextAttemptAt],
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

  /** Replays an event: discards any queued attempt and starts again at attempt 1. */
  async resetForReplay(eventId: string, callbackUrl: string, scheduledAt: Date): Promise<void> {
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
      `insert into webhook_deliveries (event_id, callback_url, attempt, status, scheduled_at)
       values ($1, $2, $3, 'pending', $4)`,
      [eventId, callbackUrl, nextAttempt, scheduledAt],
    );
  }

  /** Releases attempts whose lease expired (a crashed delivery worker). */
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

  /** Ensures pending events always have a due attempt (crash recovery). */
  async backfillMissingAttempts(now: Date): Promise<number> {
    const result = await this.db.query(
      `insert into webhook_deliveries (event_id, callback_url, attempt, status, scheduled_at)
       select e.id, m.callback_url, 1, 'pending', $1
         from outbound_events e
         join monitor_jobs m on m.id = e.monitor_id
        where e.delivery_status = 'pending'
          and not exists (select 1 from webhook_deliveries d where d.event_id = e.id and d.status = 'pending')
       on conflict (event_id, attempt) do nothing`,
      [now],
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
