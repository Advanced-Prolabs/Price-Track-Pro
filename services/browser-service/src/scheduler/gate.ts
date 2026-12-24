/**
 * Concurrency and politeness gate.
 *
 * Two limits apply to every execution:
 *  - a global ceiling, so the container never runs more Chromium contexts than
 *    it has memory for;
 *  - a per-site ceiling plus a minimum spacing between starts, so a single
 *    retailer is never hammered by several monitors at once.
 *
 * Waiting happens inside the gate rather than by rejecting work, so nothing is
 * dropped; the lease keeps the claim alive while a caller waits its turn.
 */

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class ConcurrencyGate {
  private total = 0;
  private readonly perKey = new Map<string, number>();
  private readonly lastStart = new Map<string, number>();

  constructor(
    private readonly maxConcurrent: number,
    private readonly perDomainMaxConcurrent: number,
    private readonly minSpacingMs: number,
  ) {}

  private async acquire(key: string): Promise<void> {
    // A bounded number of polls; the caller's own timeout ultimately decides
    // whether waiting forever is acceptable.
    for (;;) {
      const now = Date.now();
      const domainCount = this.perKey.get(key) ?? 0;
      const last = this.lastStart.get(key) ?? 0;
      const spacingOk = now - last >= this.minSpacingMs;
      if (this.total < this.maxConcurrent && domainCount < this.perDomainMaxConcurrent && spacingOk) {
        this.total += 1;
        this.perKey.set(key, domainCount + 1);
        this.lastStart.set(key, now);
        return;
      }
      await sleep(25);
    }
  }

  private release(key: string): void {
    this.total = Math.max(0, this.total - 1);
    this.perKey.set(key, Math.max(0, (this.perKey.get(key) ?? 1) - 1));
  }

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    await this.acquire(key);
    try {
      return await fn();
    } finally {
      this.release(key);
    }
  }

  /** Test/diagnostic view of the current load. */
  snapshot(): { total: number; perKey: Record<string, number> } {
    return { total: this.total, perKey: Object.fromEntries(this.perKey) };
  }
}
