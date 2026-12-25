/** Exponential backoff without jitter, so retry timing is deterministic and testable. */
export function backoffDelayMs(attempt: number, baseDelaySeconds: number, maxDelaySeconds: number): number {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const exponent = Math.min(safeAttempt - 1, 30);
  const seconds = Math.min(baseDelaySeconds * 2 ** exponent, maxDelaySeconds);
  return Math.round(seconds * 1000);
}

/** Whether a failed execution should be retried under the retry policy. */
export function shouldRetry(attempt: number, maxAttempts: number, transient: boolean): boolean {
  if (!transient) return false;
  return attempt < maxAttempts;
}

/** Default jitter ratio applied to the deterministic backoff. */
export const DEFAULT_RETRY_JITTER_RATIO = 0.2;

export interface RetryDelayInput {
  attempt: number;
  baseDelaySeconds: number;
  maxDelaySeconds: number;
  /** Retry-After the retailer sent on the response, in milliseconds. */
  retryAfterMs?: number | null;
  /** Fraction (0..1) of the backoff used as positive jitter. */
  jitterRatio?: number;
  /** Injectable randomness so jitter is deterministic in tests. */
  random?: () => number;
}

export interface RetryDelay {
  delayMs: number;
  source: "retry_after" | "backoff";
}

function ratioOr(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

/**
 * Normalises an untrusted Retry-After. Non-finite, negative or zero values are
 * ignored, and the value is capped at the configured maximum so a hostile or
 * broken header cannot park a monitor for years.
 */
export function clampRetryAfterMs(value: number | null | undefined, maxDelayMs: number): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return Math.min(Math.round(value), Math.max(0, Math.round(maxDelayMs)));
}

/**
 * Delay before the next retry.
 *
 * Precedence, in order:
 *   1. Permanent failure / intervention / attempt budget — checked by the
 *      caller via shouldRetry(); this function only computes a delay.
 *   2. An explicit Retry-After, clamped to [0, maxDelayMs], never earlier than
 *      the deterministic backoff for this attempt.
 *   3. Bounded exponential backoff, plus positive jitter in
 *      [0, base * jitterRatio], clamped to [baseDelayMs, maxDelayMs].
 *
 * Jitter is additive only, so randomness can never schedule a retry earlier
 * than the deterministic backoff and cannot create a retry storm.
 */
export function computeRetryDelayMs(input: RetryDelayInput): RetryDelay {
  // The maximum is a hard cap. If a misconfiguration sets base above max, the
  // cap wins and the minimum is pulled down to it, so a retry can never be
  // scheduled later than maxDelayMs no matter what the base delay says.
  const maxMs = Math.max(0, Math.round(input.maxDelaySeconds * 1000));
  const minMs = Math.min(maxMs, Math.max(0, Math.round(input.baseDelaySeconds * 1000)));
  const baseMs = Math.min(maxMs, Math.max(minMs, backoffDelayMs(input.attempt, input.baseDelaySeconds, input.maxDelaySeconds)));
  const ratio = ratioOr(input.jitterRatio, DEFAULT_RETRY_JITTER_RATIO);
  const random = input.random ?? Math.random;
  const r = Math.min(1, Math.max(0, random()));
  const jittered = Math.round(baseMs + baseMs * ratio * r);
  const capped = Math.min(maxMs, Math.max(minMs, jittered));

  const retryAfter = clampRetryAfterMs(input.retryAfterMs, maxMs);
  if (retryAfter !== null && retryAfter > capped) {
    return { delayMs: Math.min(maxMs, retryAfter), source: "retry_after" };
  }
  return { delayMs: capped, source: "backoff" };
}
