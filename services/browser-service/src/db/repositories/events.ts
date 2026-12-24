import type pg from "pg";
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
}

const COLUMNS = `id, sequence, event_type, execution_id, monitor_id, product_id, payload, delivery_status, created_at, updated_at`;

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
}

export const PRICE_RESULT_EVENT_TYPE = "price.monitor.result";

/**
 * The persistent outbound queue.
 *
 * An event is written in the same transaction as the execution result, before
 * any delivery is attempted. That ordering is what makes "never lose an event
 * because the receiver is down" true: if the commit happened, the event exists
 * and can be retried, replayed or pulled.
 */
export class EventRepository {
  constructor(private readonly db: Queryable) {}

  /**
   * Idempotent: (execution_id, event_type) is unique, so an execution can never
   * produce two events for the same result.
   */
  async createOrGet(input: CreateEventInput): Promise<{ event: OutboundEventRecord; created: boolean }> {
    const id = input.id ?? newEventId();
    const inserted = await this.db.query<EventRow>(
      `insert into outbound_events (id, event_type, execution_id, monitor_id, product_id, payload)
       values ($1,$2,$3,$4,$5,$6)
       on conflict (execution_id, event_type) do nothing
       returning ${COLUMNS}`,
      [id, input.eventType, input.executionId, input.monitorId, input.productId, JSON.stringify(input.payload)],
    );
    const row = inserted.rows[0];
    if (row) return { event: mapEvent(row), created: true };

    const existing = await this.db.query<EventRow>(
      `select ${COLUMNS} from outbound_events where execution_id = $1 and event_type = $2`,
      [input.executionId, input.eventType],
    );
    const existingRow = existing.rows[0];
    if (!existingRow) throw new Error(`Event for execution ${input.executionId} could not be created`);
    return { event: mapEvent(existingRow), created: false };
  }

  async findById(id: string): Promise<OutboundEventRecord | null> {
    const result = await this.db.query<EventRow>(`select ${COLUMNS} from outbound_events where id = $1`, [id]);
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
   * Cursor pagination for the pull API. `after` is an event id; the cursor is
   * resolved to its sequence number so callers can page without gaps.
   */
  async listAfter(options: { after?: string; limit: number; monitorId?: string; deliveryStatus?: DeliveryStatus }): Promise<OutboundEventRecord[]> {
    let afterSequence = "0";
    if (options.after) {
      const cursor = await this.db.query<{ sequence: string }>(`select sequence from outbound_events where id = $1`, [
        options.after,
      ]);
      if (cursor.rows[0]) afterSequence = cursor.rows[0].sequence;
      else afterSequence = "-1"; // Unknown cursor: return nothing rather than everything.
    }
    const params: unknown[] = [afterSequence];
    const clauses: string[] = ["sequence > $1"];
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

  async list(options: { limit: number; monitorId?: string; deliveryStatus?: DeliveryStatus; offset?: number }): Promise<OutboundEventRecord[]> {
    const params: unknown[] = [];
    const clauses: string[] = [];
    if (options.monitorId) {
      params.push(options.monitorId);
      clauses.push(`monitor_id = $${params.length}`);
    }
    if (options.deliveryStatus) {
      params.push(options.deliveryStatus);
      clauses.push(`delivery_status = $${params.length}`);
    }
    const where = clauses.length > 0 ? `where ${clauses.join(" and ")}` : "";
    params.push(options.limit);
    const limitIndex = params.length;
    params.push(options.offset ?? 0);
    const result = await this.db.query<EventRow>(
      `select ${COLUMNS} from outbound_events ${where} order by sequence desc limit $${limitIndex} offset $${params.length}`,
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

  async markPendingForExecution(executionId: string): Promise<OutboundEventRecord | null> {
    const result = await this.db.query<EventRow>(
      `update outbound_events set delivery_status = 'pending', updated_at = now()
       where execution_id = $1 returning ${COLUMNS}`,
      [executionId],
    );
    const row = result.rows[0];
    return row ? mapEvent(row) : null;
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
}
