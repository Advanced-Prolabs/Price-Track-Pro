import type { Queryable } from "../pool.js";

/**
 * Operational metrics.
 *
 * Everything here is a direct read from the durable tables — no in-memory
 * counters — so the numbers stay correct across restarts and across replicas.
 */

export interface ExecutionMetrics {
  total: number;
  success: number;
  ambiguous: number;
  failed: number;
  cancelled: number;
  queued: number;
  running: number;
  avgDurationMs: number | null;
  lastExecutionAt: Date | null;
  earliestNextRunAt: Date | null;
}

export interface RetailerFailureRate {
  domain: string;
  total: number;
  failed: number;
  success: number;
  failureRate: number;
}

export interface ExtractionFailureRate {
  totalFinished: number;
  failedExtractions: number;
  failureRate: number;
  byErrorCode: Record<string, number>;
}

export interface ServiceMetrics {
  monitors: { total: number; active: number; paused: number; deleted: number };
  executions: ExecutionMetrics;
  extractions: ExtractionFailureRate;
  deliveries: { pending: number; delivered: number; deadLetter: number; pendingAttemptRows: number };
  retailerFailureRates: RetailerFailureRate[];
  lastWebhookAttemptAt: Date | null;
}

export class MetricsRepository {
  constructor(private readonly db: Queryable) {}

  async monitorsByStatus(): Promise<{ total: number; active: number; paused: number; deleted: number }> {
    const result = await this.db.query<{ status: string; count: string }>(
      `select status, count(*)::text as count from monitor_jobs group by status`,
    );
    const counts = { total: 0, active: 0, paused: 0, deleted: 0 };
    for (const row of result.rows) {
      const count = Number(row.count);
      if (row.status === "active") counts.active = count;
      else if (row.status === "paused") counts.paused = count;
      else if (row.status === "deleted") counts.deleted = count;
    }
    counts.total = counts.active + counts.paused + counts.deleted;
    return counts;
  }

  async executionMetrics(): Promise<ExecutionMetrics> {
    const result = await this.db.query<{
      total: string;
      success: string;
      ambiguous: string;
      failed: string;
      cancelled: string;
      queued: string;
      running: string;
      avg_duration_ms: string | null;
      last_execution_at: Date | null;
    }>(
      `select
         count(*)::text as total,
         count(*) filter (where status = 'success')::text as success,
         count(*) filter (where status = 'ambiguous')::text as ambiguous,
         count(*) filter (where status = 'failed')::text as failed,
         count(*) filter (where status = 'cancelled')::text as cancelled,
         count(*) filter (where status = 'queued')::text as queued,
         count(*) filter (where status = 'running')::text as running,
         round(avg(duration_ms) filter (where duration_ms is not null))::text as avg_duration_ms,
         max(finished_at) as last_execution_at
       from monitor_executions`,
    );
    const row = result.rows[0];
    const next = await this.db.query<{ next_run_at: Date | null }>(
      `select min(next_run_at) as next_run_at from monitor_jobs
        where deleted_at is null and status = 'active' and enabled and next_run_at is not null`,
    );
    return {
      total: Number(row?.total ?? 0),
      success: Number(row?.success ?? 0),
      ambiguous: Number(row?.ambiguous ?? 0),
      failed: Number(row?.failed ?? 0),
      cancelled: Number(row?.cancelled ?? 0),
      queued: Number(row?.queued ?? 0),
      running: Number(row?.running ?? 0),
      avgDurationMs: row?.avg_duration_ms === null || row?.avg_duration_ms === undefined ? null : Number(row.avg_duration_ms),
      lastExecutionAt: row?.last_execution_at ?? null,
      earliestNextRunAt: next.rows[0]?.next_run_at ?? null,
    };
  }

  /**
   * Extraction failures are the runs where the browser reached a page but no
   * price was produced. Cancelled runs are excluded: they never attempted.
   */
  async extractionFailureRate(): Promise<ExtractionFailureRate> {
    const result = await this.db.query<{ total: string; failed: string }>(
      `select
         count(*) filter (where status in ('success', 'ambiguous', 'failed'))::text as total,
         count(*) filter (where status in ('failed', 'ambiguous'))::text as failed
       from monitor_executions`,
    );
    const byCode = await this.db.query<{ error_code: string | null; count: string }>(
      `select error_code, count(*)::text as count
         from monitor_executions
        where status in ('failed', 'ambiguous') and error_code is not null
        group by error_code
        order by count(*) desc`,
    );
    const totalFinished = Number(result.rows[0]?.total ?? 0);
    const failedExtractions = Number(result.rows[0]?.failed ?? 0);
    const byErrorCode: Record<string, number> = {};
    for (const row of byCode.rows) {
      if (row.error_code) byErrorCode[row.error_code] = Number(row.count);
    }
    return {
      totalFinished,
      failedExtractions,
      failureRate: totalFinished === 0 ? 0 : failedExtractions / totalFinished,
      byErrorCode,
    };
  }

  async deliveryMetrics(): Promise<{
    pending: number;
    delivered: number;
    deadLetter: number;
    pendingAttemptRows: number;
    lastWebhookAttemptAt: Date | null;
  }> {
    const events = await this.db.query<{ delivery_status: string; count: string }>(
      `select delivery_status, count(*)::text as count from outbound_events group by delivery_status`,
    );
    const pendingAttempts = await this.db.query<{ count: string }>(
      `select count(*)::text as count from webhook_deliveries where status = 'pending'`,
    );
    const lastAttempt = await this.db.query<{ last_attempt: Date | null }>(
      `select max(attempted_at) as last_attempt from webhook_deliveries`,
    );
    const counts = { pending: 0, delivered: 0, dead_letter: 0 };
    for (const row of events.rows) {
      if (row.delivery_status === "pending") counts.pending = Number(row.count);
      else if (row.delivery_status === "delivered") counts.delivered = Number(row.count);
      else if (row.delivery_status === "dead_letter") counts.dead_letter = Number(row.count);
    }
    return {
      pending: counts.pending,
      delivered: counts.delivered,
      deadLetter: counts.dead_letter,
      pendingAttemptRows: Number(pendingAttempts.rows[0]?.count ?? 0),
      lastWebhookAttemptAt: lastAttempt.rows[0]?.last_attempt ?? null,
    };
  }

  /**
   * Failure rate per retailer domain over the last `lookbackDays`. Uses the
   * monitor's configured domain (the retailer the operator registered), not
   * the final URL, so a redirect cannot smear one retailer's failures onto
   * another.
   */
  async retailerFailureRates(lookbackDays = 30): Promise<RetailerFailureRate[]> {
    const result = await this.db.query<{
      domain: string;
      total: string;
      failed: string;
      success: string;
    }>(
      `select m.domain,
              count(*)::text as total,
              count(*) filter (where e.status in ('failed', 'ambiguous'))::text as failed,
              count(*) filter (where e.status = 'success')::text as success
         from monitor_executions e
         join monitor_jobs m on m.id = e.monitor_id
        where e.status in ('success', 'failed', 'ambiguous')
          and e.created_at >= now() - make_interval(days => $1)
        group by m.domain
        order by count(*) desc
        limit 50`,
      [lookbackDays],
    );
    return result.rows.map((row) => {
      const total = Number(row.total);
      const failed = Number(row.failed);
      return {
        domain: row.domain,
        total,
        failed,
        success: Number(row.success),
        failureRate: total === 0 ? 0 : failed / total,
      };
    });
  }

  async snapshot(): Promise<ServiceMetrics> {
    const [monitors, executions, extractions, deliveries, retailerFailureRates] = await Promise.all([
      this.monitorsByStatus(),
      this.executionMetrics(),
      this.extractionFailureRate(),
      this.deliveryMetrics(),
      this.retailerFailureRates(),
    ]);
    return {
      monitors,
      executions,
      extractions,
      deliveries: {
        pending: deliveries.pending,
        delivered: deliveries.delivered,
        deadLetter: deliveries.deadLetter,
        pendingAttemptRows: deliveries.pendingAttemptRows,
      },
      retailerFailureRates,
      lastWebhookAttemptAt: deliveries.lastWebhookAttemptAt,
    };
  }
}
