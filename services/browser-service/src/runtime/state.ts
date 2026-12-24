import type { ExecutorTickResult } from "../scheduler/executor.js";
import type { SchedulerTickResult } from "../scheduler/scheduler.js";
import type { DeliveryTickResult } from "../events/notifier.js";

/**
 * In-process runtime counters surfaced by GET /api/v1/status and /metrics.
 *
 * These are diagnostic only: they describe this process since it started and
 * are never used to decide whether work is pending. All scheduling state lives
 * in PostgreSQL, so a restart resets these counters without losing anything.
 */
export interface RuntimeSnapshot {
  startedAt: string;
  uptimeSeconds: number;
  scheduler: {
    lastTickAt: string | null;
    ticks: number;
    lastResult: SchedulerTickResult | null;
    totalEnqueued: number;
    totalErrors: number;
  };
  executor: {
    lastTickAt: string | null;
    ticks: number;
    lastResult: ExecutorTickResult | null;
    totalSucceeded: number;
    totalFailed: number;
    totalAmbiguous: number;
    totalCancelled: number;
  };
  notifier: {
    lastTickAt: string | null;
    ticks: number;
    lastResult: DeliveryTickResult | null;
    totalDelivered: number;
    totalRetried: number;
    totalDeadLettered: number;
  };
}

export class RuntimeState {
  private readonly startedAt = new Date();
  private readonly startedAtMs = Date.now();

  private schedulerLastTickAt: Date | null = null;
  private schedulerTicks = 0;
  private schedulerLastResult: SchedulerTickResult | null = null;
  private schedulerEnqueued = 0;
  private schedulerErrors = 0;

  private executorLastTickAt: Date | null = null;
  private executorTicks = 0;
  private executorLastResult: ExecutorTickResult | null = null;
  private executorSucceeded = 0;
  private executorFailed = 0;
  private executorAmbiguous = 0;
  private executorCancelled = 0;

  private notifierLastTickAt: Date | null = null;
  private notifierTicks = 0;
  private notifierLastResult: DeliveryTickResult | null = null;
  private notifierDelivered = 0;
  private notifierRetried = 0;
  private notifierDeadLettered = 0;

  recordSchedulerTick(result: SchedulerTickResult): void {
    this.schedulerLastTickAt = new Date();
    this.schedulerTicks += 1;
    this.schedulerLastResult = result;
    this.schedulerEnqueued += result.enqueued;
    this.schedulerErrors += result.errors;
  }

  recordExecutorTick(result: ExecutorTickResult): void {
    this.executorLastTickAt = new Date();
    this.executorTicks += 1;
    this.executorLastResult = result;
    this.executorSucceeded += result.succeeded;
    this.executorFailed += result.failed;
    this.executorAmbiguous += result.ambiguous;
    this.executorCancelled += result.cancelled;
  }

  recordDeliveryTick(result: DeliveryTickResult): void {
    this.notifierLastTickAt = new Date();
    this.notifierTicks += 1;
    this.notifierLastResult = result;
    this.notifierDelivered += result.delivered;
    this.notifierRetried += result.retried;
    this.notifierDeadLettered += result.deadLettered;
  }

  snapshot(): RuntimeSnapshot {
    return {
      startedAt: this.startedAt.toISOString(),
      uptimeSeconds: Math.round((Date.now() - this.startedAtMs) / 1000),
      scheduler: {
        lastTickAt: this.schedulerLastTickAt ? this.schedulerLastTickAt.toISOString() : null,
        ticks: this.schedulerTicks,
        lastResult: this.schedulerLastResult,
        totalEnqueued: this.schedulerEnqueued,
        totalErrors: this.schedulerErrors,
      },
      executor: {
        lastTickAt: this.executorLastTickAt ? this.executorLastTickAt.toISOString() : null,
        ticks: this.executorTicks,
        lastResult: this.executorLastResult,
        totalSucceeded: this.executorSucceeded,
        totalFailed: this.executorFailed,
        totalAmbiguous: this.executorAmbiguous,
        totalCancelled: this.executorCancelled,
      },
      notifier: {
        lastTickAt: this.notifierLastTickAt ? this.notifierLastTickAt.toISOString() : null,
        ticks: this.notifierTicks,
        lastResult: this.notifierLastResult,
        totalDelivered: this.notifierDelivered,
        totalRetried: this.notifierRetried,
        totalDeadLettered: this.notifierDeadLettered,
      },
    };
  }
}
