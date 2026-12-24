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
  owner_id: string | null;
  session_id: string | null;
  intervention_required: boolean;
  intervention_reason: string | null;
  intervention_at: Date | null;
}

const COLUMNS = `
  id, product_id, product_name, url, domain, frequency_seconds, currency, status, enabled,
  callback_url, extraction, metadata, next_run_at, last_run_at, last_status, last_error_code,
  consecutive_failures, lease_owner, lease_expires_at, registered_at, updated_at, paused_at, deleted_at,
  owner_id, session_id, intervention_required, intervention_reason, intervention_at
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
    ownerId: row.owner_id,
    sessionId: row.session_id,
    interventionRequired: row.intervention_required,
    interventionReason: row.intervention_reason,
    interventionAt: row.intervention_at,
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
  /** Authenticated key fingerprint that registered the monitor. */
  ownerId?: string | null;
  /** Retailer session to bind the monitor to, after ownership was validated. */
  sessionId?: string | null;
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
  /** Null unbinds the session; a value must already be validated for the owner. */
  sessionId?: string | null;
}

/** A candidate monitor plus the two signals the priority model reads. */
export interface MonitorWithSignal extends MonitorRecord {
  /** Most recent successful price observation, or null when never observed. */
  lastObservedAt: Date | null;
  /** Health of the bound browser session, or null when no session is bound. */
  sessionHealth: string | null;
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
         callback_url, extraction, metadata, next_run_at, owner_id, session_id
       ) values ($1,$2,$3,$4,$5,$6,$7,'active',$8,$9,$10,$11,$12,$13,$14)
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
        input.ownerId ?? null,
        input.sessionId ?? null,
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
    if (patch.sessionId !== undefined) add("session_id", patch.sessionId);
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
   * Due monitors as priority candidates, WITHOUT taking a lease.
   *
   * The scheduler needs to see a window larger than the batch it will enqueue,
   * otherwise the highest-priority due monitor could be excluded before it is
   * ever scored. This read takes no lock: it is a snapshot used only to rank
   * work, and claiming happens afterwards in `claimByIds`, which is where the
   * mutual exclusion guarantee actually lives.
   *
   * The window is bounded by `candidateLimit` so a very large backlog cannot
   * make one tick unbounded work.
   */
  async listDueCandidates(candidateLimit: number, now: Date): Promise<MonitorWithSignal[]> {
    const result = await this.db.query<MonitorRow & { last_observed_at: Date | null; session_health: string | null }>(
      `select ${COLUMNS.split(",").map((c) => `m.${c.trim()}`).join(", ")},
              o.last_observed_at, s.health as session_health
         from monitor_jobs m
         left join lateral (
           select max(observed_at) as last_observed_at
             from price_observations po
            where po.monitor_id = m.id
         ) o on true
         left join browser_sessions s on s.session_id = m.session_id
        where m.deleted_at is null
          and m.status = 'active'
          and m.enabled
          and not m.intervention_required
          and m.next_run_at is not null
          and m.next_run_at <= $1
          and (m.lease_owner is null or m.lease_expires_at <= $1)
        order by m.next_run_at asc
        limit $2`,
      [now, candidateLimit],
    );
    return result.rows.map((row) => ({
      ...mapMonitor(row),
      lastObservedAt: row.last_observed_at ?? null,
      sessionHealth: row.session_health ?? null,
    }));
  }

  /**
   * Atomically claims a specific set of monitors. The WHERE clause on the lease
   * is the mutual-exclusion guarantee: if another worker claimed a monitor
   * between the candidate read and this update, that row simply is not
   * returned — so a monitor can never be enqueued twice.
   */
  async claimByIds(
    ids: string[],
    leaseOwner: string,
    leaseSeconds: number,
    now: Date,
  ): Promise<MonitorRecord[]> {
    if (ids.length === 0) return [];
    const result = await this.db.query<MonitorRow>(
      `update monitor_jobs m
          set lease_owner = $2,
              lease_expires_at = $4::timestamptz + make_interval(secs => $3),
              updated_at = now()
        where m.id = any($1::text[])
          and m.deleted_at is null
          and m.status = 'active'
          and m.enabled
          and not m.intervention_required
          and m.next_run_at is not null
          and m.next_run_at <= $4
          and m.lease_owner is null
        returning ${COLUMNS.split(",").map((c) => `m.${c.trim()}`).join(", ")}`,
      [ids, leaseOwner, leaseSeconds, now],
    );
    return result.rows.map(mapMonitor);
  }

  /**
   * Atomically claims due monitors for scheduling. Uses FOR UPDATE SKIP LOCKED
   * so several replicas can tick at once without both picking up the same job.
   */
  async claimDue(batchSize: number, leaseOwner: string, leaseSeconds: number, now: Date): Promise<MonitorRecord[]> {
    const result = await this.db.query<MonitorRow>(
      `update monitor_jobs m
          set lease_owner = $1,
              lease_expires_at = $4::timestamptz + make_interval(secs => $3),
              updated_at = now()
        where m.id in (
          select id from monitor_jobs
           where deleted_at is null
             and status = 'active'
             and enabled
             and not intervention_required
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

  /**
   * Marks a monitor as waiting for a human (a CAPTCHA, a login wall, a session
   * that expired). The schedule is deliberately cleared so the scheduler stops
   * consuming capacity on a monitor that cannot run; the configuration and all
   * history are preserved.
   */
  async markInterventionRequired(id: string, reason: string): Promise<MonitorRecord | null> {
    const result = await this.db.query<MonitorRow>(
      `update monitor_jobs
          set intervention_required = true,
              intervention_reason = $2,
              intervention_at = now(),
              next_run_at = null,
              lease_owner = null, lease_expires_at = null,
              updated_at = now()
        where id = $1 and deleted_at is null and status <> 'deleted'
        returning ${COLUMNS}`,
      [id, reason.slice(0, 500)],
    );
    const row = result.rows[0];
    return row ? mapMonitor(row) : null;
  }

  /**
   * Clears the intervention flag once the session is usable again, and gives
   * the monitor a fresh schedule. Idempotent: clearing a monitor that is not in
   * intervention changes nothing.
   */
  async clearIntervention(id: string, nextRunAt: Date): Promise<MonitorRecord | null> {
    const result = await this.db.query<MonitorRow>(
      `update monitor_jobs
          set intervention_required = false,
              intervention_reason = null,
              intervention_at = null,
              next_run_at = $2,
              updated_at = now()
        where id = $1 and deleted_at is null and intervention_required
        returning ${COLUMNS}`,
      [id, nextRunAt],
    );
    const row = result.rows[0];
    return row ? mapMonitor(row) : null;
  }

  /** Monitors currently waiting for human intervention. */
  async listInterventionRequired(): Promise<MonitorRecord[]> {
    const result = await this.db.query<MonitorRow>(
      `select ${COLUMNS} from monitor_jobs
        where intervention_required and deleted_at is null and status <> 'deleted'
        order by intervention_at asc`,
    );
    return result.rows.map(mapMonitor);
  }

  /**
   * Monitors whose bound session is healthy again after an intervention: the
   * scheduler uses this to resume them exactly once, and only when the session
   * is genuinely usable.
   */
  async listResumableAfterIntervention(): Promise<MonitorRecord[]> {
    const result = await this.db.query<MonitorRow>(
      `select ${COLUMNS.split(",").map((c) => `m.${c.trim()}`).join(", ")}
         from monitor_jobs m
         join browser_sessions s on s.session_id = m.session_id
        where m.intervention_required
          and m.deleted_at is null
          and m.status = 'active'
          and m.enabled
          and s.health in ('new', 'healthy')
          and (s.expires_at is null or s.expires_at > now())
        order by m.intervention_at asc`,
    );
    return result.rows.map(mapMonitor);
  }
}
