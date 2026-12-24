/**
 * Token bucket rate limiter, keyed by authenticated identity (or remote IP for
 * unauthenticated traffic). It is deliberately in-process: the service is
 * designed to run as a single replica per database. If it is ever scaled out,
 * move this bucket to Redis — the interface below is the only thing the API
 * touches.
 */

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  /** Milliseconds until the next token is available (0 when allowed). */
  retryAfterMs: number;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

export class TokenBucketLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly perMinute: number,
    private readonly burst: number,
    private readonly now: () => number = () => Date.now(),
  ) {}

  private refill(bucket: Bucket, nowMs: number): void {
    const elapsedMs = Math.max(0, nowMs - bucket.updatedAt);
    const refillTokens = (elapsedMs / 60_000) * this.perMinute;
    bucket.tokens = Math.min(this.burst, bucket.tokens + refillTokens);
    bucket.updatedAt = nowMs;
  }

  /** Consumes one token if available. */
  consume(key: string): RateLimitDecision {
    const nowMs = this.now();
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: this.burst, updatedAt: nowMs };
      this.buckets.set(key, bucket);
    } else {
      this.refill(bucket, nowMs);
    }

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { allowed: true, remaining: Math.floor(bucket.tokens), retryAfterMs: 0 };
    }

    const tokensNeeded = 1 - bucket.tokens;
    const retryAfterMs = Math.ceil((tokensNeeded / this.perMinute) * 60_000);
    return { allowed: false, remaining: 0, retryAfterMs };
  }

  /** Drops buckets that are full again, so memory does not grow without bound. */
  prune(): void {
    const nowMs = this.now();
    for (const [key, bucket] of this.buckets) {
      this.refill(bucket, nowMs);
      if (bucket.tokens >= this.burst) this.buckets.delete(key);
    }
  }

  get size(): number {
    return this.buckets.size;
  }
}
