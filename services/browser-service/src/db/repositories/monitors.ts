import type pg from "pg";
import type { Queryable } from "../pool.js";
import { newMonitorId } from "../../domain/ids.js";
import type { ExtractionConfig, MonitorRecord, MonitorStatus } from "../../domain/types.js";

interface MonitorRow {
  id: string;
  product_id: string;
  product_name: string | null;
  url: string;
  domain: string;
  frequency_seconds: number;
  currency: string;
  status: MonitorStatus;
  enabled: boolean;
  callback_url: string;
  extraction: ExtractionConfig;
  metadata: Record<string, unknown>;
  next_run_at: Date | null;
  last_run_at: Date | null;
  last_status: string | null;
  last_error_code: string | null;
  consecutive_failures: number;
  lease_owner: string | null;
  lease_expires_at: Date | null;
  registered_at: Date;
  updated_at: Date;
  paused_at: Date | null;
  deleted_at: Date | null;
}

const COLUMNS = `
  id, product_id, product_name, url, domain, frequency_seconds, currency, status, enabled,
  callback_url, extraction, metadata, next_run_at, last_run_at, last_status, last_error_code,
  consecutive_failures, lease_owner, lease_expires_at, registered_at, updated_at, paused_at, deleted_at
`;

export function mapMonitor(row: MonitorRow): MonitorRecord {
  return {
    id: row.id,
    productId: row.product_id,
    productName: row.product_name,
    url: row.url,
    domain: row.domain,
    frequencySeconds: row.frequency_seconds,
    currency: row.currency,
    status: row.status,
    enabled: row.enabled,
    callbackUrl: row.callback_url,
    extraction: row.extraction,
    metadata: row.metadata,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    lastStatus: row.last_status,
    lastErrorCode: row.last_error_code,
    consecutiveFailures: row.consecutive_failures,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    registeredAt: row.registered_at,
    updatedAt: row.updated_at,
    pausedAt: row.paused_at,
    deletedAt: row.deleted_at,
  };
}

export interface CreateMonitorInput {
  productId: string;
  productName: string | null;
  url: string;
  domain: string;
  frequencySeconds: number;
  currency: string;
  callbackUrl: string;
  extraction: ExtractionConfig;
  metadata: Record<string, unknown>;
  enabled: boolean;
  nextRunAt: Date;
}

export interface UpdateMonitorInput {
  productName?: string | null;
  url?: string;
  domain?: string;
  frequencySeconds?: number;
  currency?: string;
  callbackUrl?: string;
  extraction?: ExtractionConfig;
  metadata?: Record<string, unknown>;
  enabled?: boolean;
  nextRunAt?: Date | null;
}

/**
 * Persistence for monitor registrations. The schedule lives in next_run_at, so
 * nothing is held only in memory and a restart loses nothing.
 */
export class MonitorRepository {
  constructor(private readonly db: Queryable) {}

  async create(input: CreateMonitorInput): Promise<MonitorRecord> {
    const id = newMonitorId();
    const result = await this.db.query<MonitorRow>(
      `insert into monitor_jobs (
         id, product_id, product_name, url, domain, frequency_seconds, currency, status, enabled,
         callback_url, extraction, metadata, next_run_at
       ) values ($1,$2,$3,$4,$5,$6,$7,'active',$8,$9,$10,$11,$12)
       returning ${COLUMNS}`,
      [
        id,
        input.productId,
        input.productName,
        input.url,
        input.domain,
        input.frequencySeconds,
        input.currency,
        input.enabled,
        input.callbackUrl,
        JSON.stringify(input.extraction),
        JSON.stringify(input.metadata),
        input.nextRunAt,
      ],
    );
    return mapMonitor(result.rows[0]!);
  }

  async findById(id: string, options: { includeDeleted?: boolean } = {}): Promise<MonitorRecord | null> {
    const result = await this.db.query<MonitorRow>(
      `select ${COLUMNS} from monitor_jobs where id = $1 ${options.includeDeleted ? "" : "and deleted_at is null"}`,
      [id],
    );
    const row = result.rows[0];
    return row ? mapMonitor(row) : null;
  }

  async list(options: { status?: MonitorStatus; productId?: string; limit?: number; offset?: number } = {}): Promise<MonitorRecord[]> {
    const clauses: string[] = ["deleted_at is null"];
    const params: unknown[] = [];
    if (options.status) {
      params.push(options.status);
      clauses.push(`status = $${params.length}`);
    }
    if (options.productId) {
      params.push(options.productId);
      clauses.push(`product_id = $${params.length}`);
    }
    params.push(options.limit ?? 100);
    const limitIndex = params.length;
    params.push(options.offset ?? 0);
    const offsetIndex = params.length;
    const result = await this.db.query<MonitorRow>(
      `select ${COLUMNS} from monitor_jobs where ${clauses.join(" and ")}
       order by registered_at desc limit $${limitIndex} offset $${offsetIndex}`,
      params,
    );
    return result.rows.map(mapMonitor);
  }

  async countByStatus(): Promise<Record<MonitorStatus, number>> {
    const result = await this.db.query<{ status: MonitorStatus; count: string }>(
      `select status, count(*)::text as count from monitor_jobs where deleted_at is null group by status`,
    );
    const counts: Record<MonitorStatus, number> = { active: 0, paused: 0, deleted: 0 };
    for (const row of result.rows) counts[row.status] = Number(row.count);
    return counts;
  }

  /**
   * Applies a partial update. The next_run_at is only changed when the caller
   * provides it, so a frequency change can recompute the schedule from now
   * without creating a second scheduled job.
   */
  async update(id: string, patch: UpdateMonitorInput): Promise<MonitorRecord | null> {
    const sets: string[] = [];
    const params: unknown[] = [];
    const add = (column: string, value: unknown): void => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };
    if (patch.productName !== undefined) add("product_name", patch.productName);
    if (patch.url !== undefined) add("url", patch.url);
    if (patch.domain !== undefined) add("domain", patch.domain);
    if (patch.frequencySeconds !== undefined) add("frequency_seconds", patch.frequencySeconds);
    if (patch.currency !== undefined) add("currency", patch.currency);
    if (patch.callbackUrl !== undefined) add("callback_url", patch.callbackUrl);
    if (patch.extraction !== undefined) add("extraction", JSON.stringify(patch.extraction));
    if (patch.metadata !== undefined) add("metadata", JSON.stringify(patch.metadata));
    if (patch.enabled !== undefined) add("enabled", patch.enabled);
    if (patch.nextRunAt !== undefined) add("next_run_at", patch.nextRunAt);
    if (sets.length === 0) return this.findById(id);
    params.push(id);
    sets.push("updated_at = now()");
    const result = await this.db.query<MonitorRow>(
      `update monitor_jobs set ${sets.join(", ")} where id = $${params.length} and deleted_at is null returning ${COLUMNS}`,
      params,
    );
    const row = result.rows[0];
    return row ? mapMonitor(row) : null;
  }

  async pause(id: string): Promise<MonitorRecord | null> {
    const result = await this.db.query<MonitorRow>(
      `update monitor_jobs set status = 'paused', paused_at = now(), next_run_at = null,
         lease_owner = null, lease_expires_at = null, updated_at = now()
       where id = $1 and deleted_at is null returning ${COLUMNS}`,
      [id],
    );
    const row = result.rows[0];
    return row ? mapMonitor(row) : null;
  }

  async resume(id: string, nextRunAt: Date): Promise<MonitorRecord | null> {
    const result = await this.db.query<MonitorRow>(
      `update monitor_jobs set status = 'active', enabled = true, paused_at = null, next_run_at = $2, updated_at = now()
       where id = $1 and deleted_at is null returning ${COLUMNS}`,
      [id, nextRunAt],
    );
    const row = result.rows[0];
    return row ? mapMonitor(row) : null;
  }

  /** Soft delete: history is kept, the schedule is removed. */
  async softDelete(id: string): Promise<MonitorRecord | null> {
    const result = await this.db.query<MonitorRow>(
      `update monitor_jobs set status = 'deleted', deleted_at = now(), next_run_at = null,
         lease_owner = null, lease_expires_at = null, updated_at = now()
       where id = $1 and deleted_at is null returning ${COLUMNS}`,
      [id],
    );
    const row = result.rows[0];
    return row ? mapMonitor(row) : null;
  }

  /**
   * Atomically claims due monitors for scheduling. Uses FOR UPDATE SKIP LOCKED
   * so several replicas can tick at once without both picking up the same job.
   */
  async claimDue(batchSize: number, leaseOwner: string, leaseSeconds: number, now: Date): Promise<MonitorRecord[]> {
    const result = await this.db.query<MonitorRow>(
      `update monitor_jobs m
          set lease_owner = $1,
              lease_expires_at = $4 + make_interval(secs => $3),
              updated_at = now()
        where m.id in (
          select id from monitor_jobs
           where deleted_at is null
             and status = 'active'
             and enabled
             and next_run_at is not null
             and next_run_at <= $2
             and (lease_owner is null or lease_expires_at <= $2)
           order by next_run_at asc
           limit $5
           for update skip locked
        )
        returning ${COLUMNS.split(",").map((c) => `m.${c.trim()}`).join(", ")}`,
      [leaseOwner, now, leaseSeconds, now, batchSize],
    );
    return result.rows.map(mapMonitor);
  }

  /** Releases a lease and sets the next run time. */
  async completeRun(
    id: string,
    outcome: {
      nextRunAt: Date | null;
      lastStatus: string;
      lastErrorCode: string | null;
      consecutiveFailures: number;
    },
  ): Promise<void> {
    await this.db.query(
      `update monitor_jobs
          set next_run_at = $2, last_run_at = now(), last_status = $3, last_error_code = $4,
              consecutive_failures = $5, lease_owner = null, lease_expires_at = null, updated_at = now()
        where id = $1 and deleted_at is null`,
      [id, outcome.nextRunAt, outcome.lastStatus, outcome.lastErrorCode, outcome.consecutiveFailures],
    );
  }

  /** Frees a lease without changing the schedule (a failure before running). */
  async releaseLease(id: string): Promise<void> {
    await this.db.query(
      `update monitor_jobs set lease_owner = null, lease_expires_at = null, updated_at = now()
       where id = $1 and lease_owner is not null`,
      [id],
    );
  }

  /**
   * Recovers leases held by another worker that is gone (its lease expired or
   * it never set one). Called on startup so a container restart resumes the
   * schedule instead of waiting for expiry.
   */
  async releaseStaleLeases(leaseOwner: string, now: Date): Promise<number> {
    const result = await this.db.query(
      `update monitor_jobs set lease_owner = null, lease_expires_at = null, updated_at = now()
       where lease_owner is not null
         and lease_owner <> $1
         and (lease_expires_at is null or lease_expires_at <= $2)`,
      [leaseOwner, now],
    );
    return result.rowCount ?? 0;
  }

  /**
   * Re-arm the schedule for every active monitor whose next_run_at is missing
   * (for example a row created by a manual data fix). Called on startup so a
   * recovered database never leaves an active monitor unscheduled.
   */
  /**
   * Advances the schedule and releases the scheduling lease, without touching
   * last_run_at: the execution has been enqueued, not completed.
   */
  async advanceSchedule(id: string, nextRunAt: Date): Promise<void> {
    await this.db.query(
      `update monitor_jobs
          set next_run_at = $2, lease_owner = null, lease_expires_at = null, updated_at = now()
        where id = $1 and deleted_at is null`,
      [id, nextRunAt],
    );
  }

  /** Records the outcome of an execution against the monitor row. */
  async recordOutcome(
    id: string,
    outcome: { lastStatus: string; lastErrorCode: string | null; consecutiveFailures: number; lastRunAt?: Date },
  ): Promise<void> {
    await this.db.query(
      `update monitor_jobs
          set last_run_at = coalesce($5, now()), last_status = $2, last_error_code = $3,
              consecutive_failures = $4, updated_at = now()
        where id = $1 and deleted_at is null`,
      [id, outcome.lastStatus, outcome.lastErrorCode, outcome.consecutiveFailures, outcome.lastRunAt ?? null],
    );
  }

  async backfillMissingSchedules(): Promise<number> {
    const result = await this.db.query(
      `update monitor_jobs
          set next_run_at = now() + make_interval(secs => frequency_seconds), updated_at = now()
        where deleted_at is null and status = 'active' and enabled and next_run_at is null`,
    );
    return result.rowCount ?? 0;
  }
}
