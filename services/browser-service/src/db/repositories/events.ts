import type { Queryable } from "../pool.js";
import { newEventId } from "../../domain/ids.js";
import type { DeliveryStatus, OutboundEventRecord } from "../../domain/types.js";

interface EventRow {
  id: string;
  sequence: string;
  event_type: string;
  execution_id: string;
  monitor_id: string;
  product_id: string | null;
  payload: Record<string, unknown>;
  delivery_status: DeliveryStatus;
  created_at: Date;
  updated_at: Date;
  owner_id: string | null;
  observation_id: string | null;
  schema_version: number;
  idempotency_key: string | null;
}

const COLUMNS = `id, sequence, event_type, execution_id, monitor_id, product_id, payload, delivery_status,
  created_at, updated_at, owner_id, observation_id, schema_version, idempotency_key`;

const COLUMN_LIST = COLUMNS.split(",").map((column) => column.trim());

export function mapEvent(row: EventRow): OutboundEventRecord {
  return {
    id: row.id,
    sequence: row.sequence,
    eventType: row.event_type,
    executionId: row.execution_id,
    monitorId: row.monitor_id,
    productId: row.product_id,
    payload: row.payload,
    deliveryStatus: row.delivery_status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ownerId: row.owner_id,
    observationId: row.observation_id,
    schemaVersion: row.schema_version,
    idempotencyKey: row.idempotency_key,
  };
}

export interface CreateEventInput {
  /** Optional caller-supplied id so the payload can carry it. */
  id?: string;
  eventType: string;
  executionId: string;
  monitorId: string;
  productId: string | null;
  payload: Record<string, unknown>;
  /** Owner of the monitor; copied from the monitor so it is never caller-supplied. */
  ownerId?: string | null;
  /** The observation this event reports, when there is one. */
  observationId?: string | null;
  schemaVersion?: number;
  /** Stable per-event key. Defaults to `<eventType>:<executionId>`. */
  idempotencyKey?: string | null;
}

export const PRICE_RESULT_EVENT_TYPE = "price.monitor.result";

/**
 * The persistent outbound queue — the transactional outbox for Price Track.
 *
 * An event is written in the same transaction as the execution result, before
 * any delivery is attempted. That ordering is what makes "never lose an event
 * because the receiver is down" true: if the commit happened, the event exists
 * and can be retried, replayed or pulled.
 *
 * Every read the public API performs is owner-scoped. An event belongs to the
 * owner of the monitor that produced it (`owner_id`), and a caller who does not
 * own that monitor gets NOT_FOUND — the event's existence is not disclosed.
 */
export class EventRepository {
  constructor(private readonly db: Queryable) {}

  /**
   * Idempotent on two independent keys:
   *
   *   * (execution_id, event_type) — one execution can never produce the same
   *     kind of event twice, so a replayed write is a no-op;
   *   * idempotency_key — the stable key a receiver deduplicates on. The unique
   *     index makes the database, not application code, the backstop.
   */
  async createOrGet(input: CreateEventInput): Promise<{ event: OutboundEventRecord; created: boolean }> {
    const id = input.id ?? newEventId();
    const idempotencyKey = input.idempotencyKey ?? `${input.eventType}:${input.executionId}`;
    // `on conflict do nothing` without a target covers every unique constraint on
    // the table, so a race on either key resolves to the row that won.
    const inserted = await this.db.query<EventRow>(
      `insert into outbound_events
         (id, event_type, execution_id, monitor_id, product_id, payload, owner_id, observation_id, schema_version, idempotency_key)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       on conflict do nothing
       returning ${COLUMNS}`,
      [
        id,
        input.eventType,
        input.executionId,
        input.monitorId,
        input.productId,
        JSON.stringify(input.payload),
        input.ownerId ?? null,
        input.observationId ?? null,
        input.schemaVersion ?? 1,
        idempotencyKey,
      ],
    );
    const row = inserted.rows[0];
    if (row) return { event: mapEvent(row), created: true };

    const existing = await this.db.query<EventRow>(
      `select ${COLUMNS} from outbound_events
        where (execution_id = $1 and event_type = $2) or idempotency_key = $3
        order by sequence asc limit 1`,
      [input.executionId, input.eventType, idempotencyKey],
    );
    const existingRow = existing.rows[0];
    if (!existingRow) throw new Error(`Event for execution ${input.executionId} could not be created`);
    return { event: mapEvent(existingRow), created: false };
  }

  /** Internal lookup. Never exposed directly to a caller: use findByIdForOwner. */
  async findById(id: string): Promise<OutboundEventRecord | null> {
    const result = await this.db.query<EventRow>(`select ${COLUMNS} from outbound_events where id = $1`, [id]);
    const row = result.rows[0];
    return row ? mapEvent(row) : null;
  }

  /**
   * Owner-scoped lookup. Returns null both when the event does not exist and
   * when it belongs to somebody else, so a caller cannot probe for another
   * owner's event ids.
   */
  async findByIdForOwner(id: string, ownerId: string): Promise<OutboundEventRecord | null> {
    const result = await this.db.query<EventRow>(
      `select ${COLUMNS} from outbound_events where id = $1 and owner_id = $2`,
      [id, ownerId],
    );
    const row = result.rows[0];
    return row ? mapEvent(row) : null;
  }

  async findByExecution(executionId: string): Promise<OutboundEventRecord[]> {
    const result = await this.db.query<EventRow>(
      `select ${COLUMNS} from outbound_events where execution_id = $1 order by sequence asc`,
      [executionId],
    );
    return result.rows.map(mapEvent);
  }

  /**
   * Cursor pagination for the pull API, owner-scoped.
   *
   * `after` is an event id; the cursor is resolved to its sequence number so
   * callers can page without gaps. A cursor that is unknown, or that belongs to
   * another owner, resolves to "nothing" rather than to everything — the
   * sequence of somebody else's event is not a cursor this caller may use.
   */
  async listAfter(options: {
    ownerId: string;
    after?: string;
    limit: number;
    monitorId?: string;
    deliveryStatus?: DeliveryStatus;
  }): Promise<OutboundEventRecord[]> {
    let afterSequence = "0";
    if (options.after) {
      const cursor = await this.db.query<{ sequence: string }>(
        `select sequence from outbound_events where id = $1 and owner_id = $2`,
        [options.after, options.ownerId],
      );
      const row = cursor.rows[0];
      // An unknown or foreign cursor is refused rather than treated as "from the
      // beginning": answering with another owner's events would disclose that
      // they exist, and answering with a sequence from the caller's own events
      // would make a foreign id indistinguishable from no cursor at all.
      if (!row) return [];
      afterSequence = row.sequence;
    }
    const params: unknown[] = [afterSequence, options.ownerId];
    const clauses: string[] = ["sequence > $1", "owner_id = $2"];
    if (options.monitorId) {
      params.push(options.monitorId);
      clauses.push(`monitor_id = $${params.length}`);
    }
    if (options.deliveryStatus) {
      params.push(options.deliveryStatus);
      clauses.push(`delivery_status = $${params.length}`);
    }
    params.push(options.limit);
    const result = await this.db.query<EventRow>(
      `select ${COLUMNS} from outbound_events where ${clauses.join(" and ")}
       order by sequence asc limit $${params.length}`,
      params,
    );
    return result.rows.map(mapEvent);
  }

  async list(options: {
    ownerId: string;
    limit: number;
    monitorId?: string;
    deliveryStatus?: DeliveryStatus;
    offset?: number;
  }): Promise<OutboundEventRecord[]> {
    const params: unknown[] = [options.ownerId];
    const clauses: string[] = ["owner_id = $1"];
    if (options.monitorId) {
      params.push(options.monitorId);
      clauses.push(`monitor_id = $${params.length}`);
    }
    if (options.deliveryStatus) {
      params.push(options.deliveryStatus);
      clauses.push(`delivery_status = $${params.length}`);
    }
    params.push(options.limit);
    const limitIndex = params.length;
    params.push(options.offset ?? 0);
    const result = await this.db.query<EventRow>(
      `select ${COLUMNS} from outbound_events where ${clauses.join(" and ")}
       order by sequence desc limit $${limitIndex} offset $${params.length}`,
      params,
    );
    return result.rows.map(mapEvent);
  }

  async markDelivered(id: string): Promise<void> {
    await this.db.query(
      `update outbound_events set delivery_status = 'delivered', updated_at = now() where id = $1`,
      [id],
    );
  }

  async markDeadLetter(id: string): Promise<void> {
    await this.db.query(
      `update outbound_events set delivery_status = 'dead_letter', updated_at = now() where id = $1`,
      [id],
    );
  }

  /** Replay: puts a delivered or dead-lettered event back into the queue. */
  async requeue(id: string): Promise<OutboundEventRecord | null> {
    const result = await this.db.query<EventRow>(
      `update outbound_events set delivery_status = 'pending', updated_at = now() where id = $1 returning ${COLUMNS}`,
      [id],
    );
    const row = result.rows[0];
    return row ? mapEvent(row) : null;
  }

  /**
   * Owner-scoped replay. Requeues only an event the caller owns; the owner
   * predicate is in the statement itself, so a cross-owner replay is a no-op at
   * the database rather than a check in application code.
   */
  async requeueForOwner(id: string, ownerId: string): Promise<OutboundEventRecord | null> {
    const result = await this.db.query<EventRow>(
      `update outbound_events set delivery_status = 'pending', updated_at = now()
        where id = $1 and owner_id = $2 returning ${COLUMNS}`,
      [id, ownerId],
    );
    const row = result.rows[0];
    return row ? mapEvent(row) : null;
  }

  async markPendingForExecution(executionId: string): Promise<OutboundEventRecord | null> {
    const result = await this.db.query<EventRow>(
      `update outbound_events set delivery_status = 'pending', updated_at = now()
       where execution_id = $1 returning ${COLUMNS}`,
      [executionId],
    );
    const row = result.rows[0];
    return row ? mapEvent(row) : null;
  }

  /** Owner-scoped counts for the status view. */
  async countByStatusForOwner(ownerId: string): Promise<Record<DeliveryStatus, number>> {
    const result = await this.db.query<{ delivery_status: DeliveryStatus; count: string }>(
      `select delivery_status, count(*)::text as count from outbound_events where owner_id = $1 group by delivery_status`,
      [ownerId],
    );
    const counts: Record<DeliveryStatus, number> = { pending: 0, delivered: 0, dead_letter: 0 };
    for (const row of result.rows) counts[row.delivery_status] = Number(row.count);
    return counts;
  }

  async countByStatus(): Promise<Record<DeliveryStatus, number>> {
    const result = await this.db.query<{ delivery_status: DeliveryStatus; count: string }>(
      `select delivery_status, count(*)::text as count from outbound_events group by delivery_status`,
    );
    const counts: Record<DeliveryStatus, number> = { pending: 0, delivered: 0, dead_letter: 0 };
    for (const row of result.rows) counts[row.delivery_status] = Number(row.count);
    return counts;
  }

  async latestSequence(): Promise<string> {
    const result = await this.db.query<{ max: string | null }>(`select max(sequence)::text as max from outbound_events`);
    return result.rows[0]?.max ?? "0";
  }

  /** Exposed for repository tests that assert the exact column list is mapped. */
  static readonly columns = COLUMN_LIST;
}
