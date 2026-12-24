import type { Logger } from "../logger.js";
import type { Executor, ExecutorTickResult } from "./executor.js";
import type { RuntimeState } from "../runtime/state.js";

/**
 * Polling loop for the execution engine.
 *
 * The loop is intentionally dumb: it calls tick() and gets out of the way. All
 * the concurrency, leasing and duplicate-prevention logic lives in the executor
 * and the database, so a slow tick can never cause a pile-up — the inFlight
 * guard drops overlapping polls instead of stacking them.
 */
export class ExecutorLoop {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inFlight = false;
  private drainPromise: Promise<void> | null = null;

  constructor(
    private readonly executor: Executor,
    private readonly intervalMs: number,
    private readonly logger: Logger,
    private readonly runtime?: RuntimeState,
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
            const result: ExecutorTickResult = await this.executor.tick();
            this.runtime?.recordExecutorTick(result);
            if (result.claimed > 0) {
              this.logger.debug(result as unknown as Record<string, unknown>, "executor tick");
            }
          } catch (error) {
            this.logger.error({ err: error instanceof Error ? error.message : String(error) }, "executor tick threw");
          } finally {
            this.inFlight = false;
          }
        }
        schedule();
      }, this.intervalMs);
      this.timer.unref?.();
    };
    schedule();
  }

  /**
   * Stops scheduling and waits for an in-flight tick to finish (bounded), so a
   * graceful shutdown does not abandon a browser mid-run without writing its
   * result. Anything still running after the deadline is recovered on the next
   * startup by the lease/abandoned-execution sweep.
   */
  async stop(maxWaitMs = 15_000): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlight) {
      this.drainPromise = new Promise<void>((resolve) => {
        const deadline = Date.now() + maxWaitMs;
        const check = (): void => {
          if (!this.inFlight || Date.now() > deadline) resolve();
          else setTimeout(check, 100).unref?.();
        };
        check();
      });
      await this.drainPromise;
    }
  }

  isRunning(): boolean {
    return this.running;
  }
}
