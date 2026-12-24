import type { AppConfig } from "../config.js";
import type { Logger } from "../logger.js";
import type { MonitorRepository } from "../db/repositories/monitors.js";
import type { ExecutionRepository } from "../db/repositories/executions.js";
import { isErrorCode, isTransient } from "../domain/types.js";
import { orderByPriority, priorityFromMetadata } from "./priority.js";

/**
 * The durable scheduler.
 *
 * There is no in-memory timer per monitor. The schedule lives in
 * monitor_jobs.next_run_at (UTC). On every tick the scheduler claims monitors
 * that are due, enqueues an execution, and advances next_run_at to the next
 * multiple of the frequency. A container restart loses nothing: the rows are in
 * Postgres, and the first tick after boot picks up exactly where it left off.
 *
 * The claim uses SELECT ... FOR UPDATE SKIP LOCKED and a lease, so several
 * replicas can tick at once without double-enqueuing, and a crashed replica's
 * claims are recovered when its lease expires.
 */

export interface SchedulerDeps {
  config: AppConfig;
  logger: Logger;
  workerId: string;
  monitors: MonitorRepository;
  executions: ExecutionRepository;
  now?: () => Date;
}

export interface SchedulerTickResult {
  due: number;
  enqueued: number;
  skippedDuplicate: number;
  pausedOrDeleted: number;
  resumed: number;
  errors: number;
}

export class Scheduler {
  constructor(private readonly deps: SchedulerDeps) {}

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  /**
   * Advances the schedule to the next alignment of the frequency. Aligning to
   * the frequency (rather than now + frequency) keeps polls evenly spaced even
   * when a tick is late or the service was restarted.
   */
  computeNextRun(monitor: { frequencySeconds: number; nextRunAt: Date | null }, now: Date): Date {
    const periodMs = monitor.frequencySeconds * 1000;
    const anchor = monitor.nextRunAt ? monitor.nextRunAt.getTime() : now.getTime();
    // Move forward from the previous slot until it is in the future. Bounded by
    // a guard so a very stale schedule cannot loop for long.
    let next = anchor;
    let guard = 0;
    while (next <= now.getTime() && guard < 10_000) {
      next += periodMs;
      guard += 1;
    }
    if (next <= now.getTime()) next = now.getTime() + periodMs;
    return new Date(next);
  }

  /** One scheduler pass. Returns what it did, for metrics and tests. */
  async tick(): Promise<SchedulerTickResult> {
    const result: SchedulerTickResult = { due: 0, enqueued: 0, skippedDuplicate: 0, pausedOrDeleted: 0, resumed: 0, errors: 0 };
    const now = this.now();
    const { config, workerId } = this.deps;

    if (!config.scheduler.enabled) return result;

    // Monitors held for intervention are never claimed: they do not consume
    // scheduler capacity while a human has to act. They resume here only once
    // their bound session is genuinely usable again (healthy and unexpired).
    // Clearing the flag hands the monitor back to the ordinary schedule, so a
    // renewal can never fire a second, duplicate execution.
    try {
      const resumable = await this.deps.monitors.listResumableAfterIntervention();
      for (const monitor of resumable) {
        const cleared = await this.deps.monitors.clearIntervention(monitor.id, now);
        if (cleared) result.resumed += 1;
      }
    } catch (error) {
      this.deps.logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        "scheduler could not resume monitors after intervention",
      );
      result.errors += 1;
    }

    const batchSize = Math.max(1, config.scheduler.batchSize);

    // 1. Candidate window — read without locking.
    //
    // The window is deliberately larger than the batch we will enqueue, and
    // ordered by configured priority then by how long the slot has been due.
    // Ranking a window instead of the exact batch is what stops the priority
    // model being defeated by an arbitrary LIMIT: a newly-due high-priority
    // monitor can be seen and scored even when older, low-priority work exists.
    const candidateLimit = Math.min(500, Math.max(batchSize, batchSize * 4));
    let candidates;
    try {
      candidates = await this.deps.monitors.listDueCandidates(candidateLimit, now);
    } catch (error) {
      this.deps.logger.error({ err: error instanceof Error ? error.message : String(error) }, "scheduler candidate read failed");
      result.errors += 1;
      return result;
    }
    if (candidates.length === 0) return result;

    // 2. Free execution capacity across all workers, fed into the score.
    let running = 0;
    try {
      running = await this.deps.executions.countRunning();
    } catch (error) {
      this.deps.logger.warn({ err: error instanceof Error ? error.message : String(error) }, "could not count running executions");
    }
    const availableSlots = Math.max(0, config.execution.maxConcurrent - running);

    // 3. Score deterministically and take the best `batchSize` monitors.
    const ordered = orderByPriority(
      candidates.map((candidate) => ({
        id: candidate.id,
        priority: priorityFromMetadata(candidate.metadata),
        frequencySeconds: candidate.frequencySeconds,
        nextRunAt: candidate.nextRunAt,
        lastRunAt: candidate.lastRunAt,
        consecutiveFailures: candidate.consecutiveFailures,
        lastErrorCode: candidate.lastErrorCode,
        lastObservedAt: candidate.lastObservedAt,
        interventionRequired: candidate.interventionRequired,
        sessionHealth: candidate.sessionHealth,
        retryEligible: candidate.lastErrorCode && isErrorCode(candidate.lastErrorCode) ? isTransient(candidate.lastErrorCode) : false,
        availableSlots,
      })),
      now,
    );

    // A monitor held for intervention never becomes eligible, whatever its
    // score: the filter is on eligibility, not on ranking.
    const chosenIds = ordered
      .filter((entry) => !entry.candidate.interventionRequired)
      .slice(0, batchSize)
      .map((entry) => entry.candidate.id);
    const rankOf = new Map(chosenIds.map((id, index) => [id, index]));

    // 4. Atomic claim of exactly the chosen monitors. The lease condition in
    //    claimByIds is the mutual-exclusion guarantee: a monitor claimed by a
    //    competing worker between the read and this update is simply not
    //    returned, so no monitor is ever enqueued twice.
    let claimed;
    try {
      claimed = await this.deps.monitors.claimByIds(chosenIds, workerId, config.scheduler.leaseSeconds, now);
    } catch (error) {
      this.deps.logger.error({ err: error instanceof Error ? error.message : String(error) }, "scheduler claim failed");
      result.errors += 1;
      return result;
    }

    result.due = claimed.length;

    // 5. Enqueue in priority order, staggering browser starts.
    //
    // Staggering is written to the execution's own available_at, which is a
    // persisted column: a restart cannot lose the offset, the executor's
    // claimDue will not pick the row up before that time, and because the row
    // already exists the scheduler cannot enqueue a duplicate in the meantime.
    // Index 0 starts immediately, so a single due monitor is never delayed.
    const staggerMs = Math.max(0, Math.floor(config.scheduler.staggerMs));
    claimed.sort((a, b) => (rankOf.get(a.id) ?? 0) - (rankOf.get(b.id) ?? 0));

    for (const monitor of claimed) {
      try {
        // A monitor can be paused or deleted between the claim and the enqueue.
        if (monitor.status !== "active" || !monitor.enabled || monitor.deletedAt !== null) {
          result.pausedOrDeleted += 1;
          await this.deps.monitors.releaseLease(monitor.id);
          continue;
        }

        const rank = rankOf.get(monitor.id) ?? 0;
        const availableAt = new Date(now.getTime() + (staggerMs > 0 ? rank * staggerMs : 0));
        const nextRunAt = this.computeNextRun(monitor, now);
        const { created } = await this.deps.executions.createOrReuseQueued({
          monitorId: monitor.id,
          trigger: "scheduled",
          scheduledFor: now,
          availableAt,
        });

        if (created) result.enqueued += 1;
        else result.skippedDuplicate += 1;

        // Advance the schedule and release the lease in one step. Doing this
        // after the enqueue means a failure here retries the whole monitor on
        // the next tick rather than dropping it.
        await this.deps.monitors.advanceSchedule(monitor.id, nextRunAt);
      } catch (error) {
        result.errors += 1;
        this.deps.logger.error(
          { monitorId: monitor.id, err: error instanceof Error ? error.message : String(error) },
          "scheduler could not enqueue a monitor",
        );
        await this.deps.monitors.releaseLease(monitor.id).catch(() => {});
      }
    }

    return result;
  }
}

/** Polling loop wrapper. Runs tick() on an interval until stopped. */
export class SchedulerLoop {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inFlight = false;

  constructor(
    private readonly scheduler: Scheduler,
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
            const result = await this.scheduler.tick();
            if (result.due > 0) {
              this.logger.debug(result as unknown as Record<string, unknown>, "scheduler tick");
            }
          } catch (error) {
            this.logger.error({ err: error instanceof Error ? error.message : String(error) }, "scheduler tick threw");
          } finally {
            this.inFlight = false;
          }
        }
        schedule();
      }, this.intervalMs);
      // Do not keep the process alive only because of the scheduler timer.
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

  get isRunning(): boolean {
    return this.running;
  }
}
