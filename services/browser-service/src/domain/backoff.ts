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
