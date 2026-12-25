import type { Queryable } from "../pool.js";
import { newExecutionId } from "../../domain/ids.js";
import type { ExecutionRecord, ExecutionStatus, ExecutionTrigger, PriceCandidate } from "../../domain/types.js";

interface ExecutionRow {
  id: string;
  monitor_id: string;
  trigger: ExecutionTrigger;
  status: ExecutionStatus;
  attempt: number;
  scheduled_for: Date;
  available_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  duration_ms: number | null;
  http_status: number | null;
  error_code: string | null;
  error_message: string | null;
  price: string | null;
  currency: string | null;
  availability: string | null;
  confidence: string | null;
  extraction_method: string | null;
  source_url: string | null;
  strategy: string | null;
  observation_id: string | null;
  diagnostics: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
  session_id: string | null;
}

const COLUMNS = `id, monitor_id, trigger, status, attempt, scheduled_for, available_at, started_at, finished_at,
  duration_ms, http_status, error_code, error_message, price, currency, availability, confidence,
  extraction_method, source_url, strategy, observation_id, diagnostics, created_at, updated_at, session_id`;

export function mapExecution(row: ExecutionRow): ExecutionRecord {
  return {
    id: row.id,
    monitorId: row.monitor_id,
    trigger: row.trigger,
    status: row.status,
    attempt: row.attempt,
    scheduledFor: row.scheduled_for,
    availableAt: row.available_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    durationMs: row.duration_ms,
    httpStatus: row.http_status,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    price: row.price,
    currency: row.currency,
    availability: row.availability,
    confidence: row.confidence,
    extractionMethod: row.extraction_method,
    sourceUrl: row.source_url,
    strategy: row.strategy,
    observationId: row.observation_id,
    diagnostics: row.diagnostics,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    sessionId: row.session_id ?? null,
  };
}

export interface CreateExecutionInput {
  monitorId: string;
  trigger: ExecutionTrigger;
  scheduledFor: Date;
  availableAt?: Date;
  /** Retry attempt number; 0 for the first run. */
  attempt?: number;
}

export interface FailureDetails {
  httpStatus?: number | null;
  errorCode: string;
  errorMessage: string;
  diagnostics?: Record<string, unknown>;
}

export interface SuccessDetails {
  price: number;
  currency: string;
  availability: string | null;
  confidence: number;
  extractionMethod: string;
  sourceUrl: string;
  strategy?: string | null;
  httpStatus?: number | null;
  diagnostics?: Record<string, unknown>;
}

/**
 * The unique partial index monitor_executions_one_active_idx makes the
 * "one active execution per monitor" invariant a database guarantee, not a
 * convention. createOrReuseQueued returns the existing row when the monitor
 * already has a queued/running execution, so a duplicate request can never
 * start a second browser.
 */
export class ExecutionRepository {
  constructor(private readonly db: Queryable) {}

  async createQueued(input: CreateExecutionInput): Promise<ExecutionRecord> {
    const id = newExecutionId();
    const availableAt = input.availableAt ?? input.scheduledFor;
    const result = await this.db.query<ExecutionRow>(
      `insert into monitor_executions (id, monitor_id, trigger, status, scheduled_for, available_at, attempt)
       values ($1, $2, $3, 'queued', $4, $5, $6) returning ${COLUMNS}`,
      [id, input.monitorId, input.trigger, input.scheduledFor, availableAt, input.attempt ?? 0],
    );
    return mapExecution(result.rows[0]!);
  }

  /**
   * Idempotent enqueue. If this monitor already has an active execution the
   * existing one is returned and nothing new is inserted.
   */
  async createOrReuseQueued(input: CreateExecutionInput): Promise<{ execution: ExecutionRecord; created: boolean }> {
    const existing = await this.findActive(input.monitorId);
    if (existing) return { execution: existing, created: false };
    try {
      const created = await this.createQueued(input);
      return { execution: created, created: true };
    } catch (error) {
      // A concurrent caller won the race; the unique index rejected us.
      const pgError = error as { code?: string };
      if (pgError.code === "23505") {
        const winner = await this.findActive(input.monitorId);
        if (winner) return { execution: winner, created: false };
      }
      throw error;
    }
  }

  async findActive(monitorId: string): Promise<ExecutionRecord | null> {
    const result = await this.db.query<ExecutionRow>(
      `select ${COLUMNS} from monitor_executions
       where monitor_id = $1 and status in ('queued', 'running') order by created_at asc limit 1`,
      [monitorId],
    );
    const row = result.rows[0];
    return row ? mapExecution(row) : null;
  }

  async findById(id: string): Promise<ExecutionRecord | null> {
    const result = await this.db.query<ExecutionRow>(`select ${COLUMNS} from monitor_executions where id = $1`, [id]);
    const row = result.rows[0];
    return row ? mapExecution(row) : null;
  }

  async listForMonitor(monitorId: string, options: { limit?: number; offset?: number; status?: ExecutionStatus } = {}): Promise<ExecutionRecord[]> {
    const params: unknown[] = [monitorId];
    let statusClause = "";
    if (options.status) {
      params.push(options.status);
      statusClause = ` and status = $${params.length}`;
    }
    params.push(options.limit ?? 50);
    const limitIndex = params.length;
    params.push(options.offset ?? 0);
    const result = await this.db.query<ExecutionRow>(
      `select ${COLUMNS} from monitor_executions
       where monitor_id = $1${statusClause} order by created_at desc limit $${limitIndex} offset $${params.length}`,
      params,
    );
    return result.rows.map(mapExecution);
  }

  /**
   * Claims due queued executions. Same SKIP LOCKED pattern as the scheduler so
   * several executor replicas can run side by side.
   */
  /** How many executions are running right now, across all workers. */
  async countRunning(): Promise<number> {
    const result = await this.db.query<{ count: string }>(
      "select count(*)::text as count from monitor_executions where status = 'running'",
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  async claimDue(batchSize: number, leaseOwner: string, leaseSeconds: number, now: Date): Promise<ExecutionRecord[]> {
    const result = await this.db.query<ExecutionRow>(
      `update monitor_executions e
          set status = 'running', started_at = coalesce(e.started_at, $4), updated_at = now(),
              lease_owner = $1, lease_expires_at = $4::timestamptz + make_interval(secs => $3)
        where e.id in (
          select id from monitor_executions
           where status = 'queued' and available_at <= $2
           order by available_at asc
           limit $5
           for update skip locked
        )
        returning ${COLUMNS.split(",").map((c) => `e.${c.trim()}`).join(", ")}`,
      [leaseOwner, now, leaseSeconds, now, batchSize],
    );
    return result.rows.map(mapExecution);
  }

  /** Requeues an execution that was left running by a dead worker. */
  async recoverAbandoned(now: Date, leaseOwner: string): Promise<number> {
    // A running execution whose lease expired is returned to the queue only if
    // the monitor is still active; otherwise it is cancelled.
    const cancelled = await this.db.query(
      `update monitor_executions e
          set status = 'cancelled', finished_at = $1, updated_at = now(),
              error_code = 'SHUTDOWN', error_message = 'Execution abandoned by a stopped worker'
        where e.status = 'running'
          and e.lease_owner is not null and e.lease_owner <> $2
          and (e.lease_expires_at is null or e.lease_expires_at <= $1)
          and not exists (select 1 from monitor_jobs m where m.id = e.monitor_id and m.status = 'active' and m.deleted_at is null)`,
      [now, leaseOwner],
    );
    const requeued = await this.db.query(
      `update monitor_executions e
          set status = 'queued', started_at = null, available_at = $1, updated_at = now(),
              lease_owner = null, lease_expires_at = null, attempt = e.attempt + 1
        where e.status = 'running'
          and e.lease_owner is not null and e.lease_owner <> $2
          and (e.lease_expires_at is null or e.lease_expires_at <= $1)
          and exists (select 1 from monitor_jobs m where m.id = e.monitor_id and m.status = 'active' and m.deleted_at is null)`,
      [now, leaseOwner],
    );
    return (cancelled.rowCount ?? 0) + (requeued.rowCount ?? 0);
  }

  /** Cancels one execution (used when its monitor paused or was deleted). */
  async markCancelled(id: string, errorCode: string, errorMessage: string): Promise<ExecutionRecord | null> {
    const result = await this.db.query<ExecutionRow>(
      `update monitor_executions
          set status = 'cancelled', finished_at = now(), updated_at = now(),
              error_code = $2, error_message = $3, lease_owner = null, lease_expires_at = null
        where id = $1 and status in ('queued', 'running')
        returning ${COLUMNS}`,
      [id, errorCode, errorMessage],
    );
    const row = result.rows[0];
    return row ? mapExecution(row) : null;
  }

  /** Cancels every active execution for a monitor (pause/delete). */
  async cancelActive(monitorId: string, errorCode: string, errorMessage: string): Promise<number> {
    const result = await this.db.query(
      `update monitor_executions set status = 'cancelled', finished_at = now(), updated_at = now(),
         error_code = $2, error_message = $3, lease_owner = null, lease_expires_at = null
       where monitor_id = $1 and status in ('queued', 'running')`,
      [monitorId, errorCode, errorMessage],
    );
    return result.rowCount ?? 0;
  }

  async markSuccess(id: string, details: SuccessDetails, startedAt: Date, finishedAt: Date): Promise<ExecutionRecord> {
    const result = await this.db.query<ExecutionRow>(
      `update monitor_executions
          set status = 'success', lease_owner = null, lease_expires_at = null, finished_at = $2, duration_ms = $3, http_status = $4,
              price = $5, currency = $6, availability = $7, confidence = $8, extraction_method = $9,
              source_url = $10, strategy = $11, diagnostics = $12, updated_at = now(),
              error_code = null, error_message = null
        where id = $1 returning ${COLUMNS}`,
      [
        id,
        finishedAt,
        finishedAt.getTime() - startedAt.getTime(),
        details.httpStatus ?? null,
        details.price,
        details.currency,
        details.availability,
        details.confidence,
        details.extractionMethod,
        details.sourceUrl,
        details.strategy ?? null,
        JSON.stringify(details.diagnostics ?? {}),
      ],
    );
    return mapExecution(result.rows[0]!);
  }

  /** An ambiguous extraction is stored as such: a price was seen but not confirmed. */
  async markAmbiguous(
    id: string,
    details: { currency: string; sourceUrl: string; confidence: number; extractionMethod: string; diagnostics?: Record<string, unknown>; httpStatus?: number | null },
    startedAt: Date,
    finishedAt: Date,
  ): Promise<ExecutionRecord> {
    const result = await this.db.query<ExecutionRow>(
      `update monitor_executions
          set status = 'ambiguous', lease_owner = null, lease_expires_at = null, finished_at = $2, duration_ms = $3, http_status = $4,
              currency = $5, source_url = $6, confidence = $7, extraction_method = $8,
              diagnostics = $9, error_code = 'PRICE_AMBIGUOUS',
              error_message = 'Several candidate prices were found and none could be confirmed',
              updated_at = now()
        where id = $1 returning ${COLUMNS}`,
      [
        id,
        finishedAt,
        finishedAt.getTime() - startedAt.getTime(),
        details.httpStatus ?? null,
        details.currency,
        details.sourceUrl,
        details.confidence,
        details.extractionMethod,
        JSON.stringify(details.diagnostics ?? {}),
      ],
    );
    return mapExecution(result.rows[0]!);
  }

  async markFailed(id: string, details: FailureDetails, startedAt: Date, finishedAt: Date): Promise<ExecutionRecord> {
    const result = await this.db.query<ExecutionRow>(
      `update monitor_executions
          set status = 'failed', lease_owner = null, lease_expires_at = null, finished_at = $2, duration_ms = $3, http_status = $4,
              error_code = $5, error_message = $6, diagnostics = $7, updated_at = now()
        where id = $1 returning ${COLUMNS}`,
      [
        id,
        finishedAt,
        finishedAt.getTime() - startedAt.getTime(),
        details.httpStatus ?? null,
        details.errorCode,
        details.errorMessage.slice(0, 1000),
        JSON.stringify(details.diagnostics ?? {}),
      ],
    );
    return mapExecution(result.rows[0]!);
  }

  async setObservationId(executionId: string, observationId: string): Promise<void> {
    await this.db.query(`update monitor_executions set observation_id = $2, updated_at = now() where id = $1`, [
      executionId,
      observationId,
    ]);
  }

  /** Records which browser session (if any) this execution ran through. */
  async setSessionId(executionId: string, sessionId: string | null): Promise<void> {
    await this.db.query(`update monitor_executions set session_id = $2, updated_at = now() where id = $1`, [
      executionId,
      sessionId,
    ]);
  }

  async latestForMonitor(monitorId: string): Promise<ExecutionRecord | null> {
    const result = await this.db.query<ExecutionRow>(
      `select ${COLUMNS} from monitor_executions where monitor_id = $1 order by created_at desc limit 1`,
      [monitorId],
    );
    const row = result.rows[0];
    return row ? mapExecution(row) : null;
  }
}

export type { PriceCandidate };
