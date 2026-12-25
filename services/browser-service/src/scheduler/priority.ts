/**
 * Polling priority.
 *
 * The scheduler decides *which* due monitor is worth a browser launch first.
 * That decision must be deterministic, explainable (a list of reasons a human
 * can read) and starvation-free: a monitor that has been waiting a long time
 * eventually outranks one that is merely configured as more important.
 *
 * Nothing here touches the database or the browser, so every rule is unit
 * tested directly.
 */

export interface PriorityInput {
  /** Configured importance. 1 = normal, higher runs first. Clamped 1..10. */
  priority?: number | null;
  /** Seconds between polls; tighter frequency means less tolerance for delay. */
  frequencySeconds: number;
  /** When the monitor was last due (its schedule slot). */
  nextRunAt: Date | null;
  /** When the monitor last ran at all, successful or not. */
  lastRunAt: Date | null;
  /** Consecutive failed executions. Each one lowers the score. */
  consecutiveFailures: number;
  /** Last recorded error code, when the last run failed. */
  lastErrorCode?: string | null;
  /** When the last successful price observation was recorded. */
  lastObservedAt?: Date | null;
  /** True when the bound session is unusable and needs a human. */
  interventionRequired?: boolean;
  /** Health of the bound session, when one is bound. */
  sessionHealth?: string | null;
  /** True when the last failure is transient and a retry may succeed. */
  retryEligible?: boolean;
  /** Free execution slots right now. Zero still scores, just lower. */
  availableSlots?: number;
}

export interface PriorityScore {
  score: number;
  reasons: string[];
}

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/** Above this many consecutive failures a monitor is treated as degraded. */
const DEGRADED_FAILURES = 3;

/**
 * Scores a candidate monitor. Higher runs first. The score is a sum of
 * bounded, individually explainable terms so a test can assert any one of
 * them in isolation.
 */
export function scoreMonitor(input: PriorityInput, now: Date = new Date()): PriorityScore {
  const reasons: string[] = [];
  let score = 0;

  // 1. Configured priority — the only direct knob an operator has.
  const configured = clamp(Math.floor(input.priority ?? 1), 1, 10);
  score += configured * 10;
  if (configured > 1) reasons.push(`configured priority ${configured} (+${configured * 10})`);

  // 2. How overdue the schedule slot is, in units of one poll period. A
  //    monitor that missed three slots outranks one that is due right now.
  const overdueMs = input.nextRunAt ? Math.max(0, now.getTime() - input.nextRunAt.getTime()) : 0;
  const periodMs = Math.max(1, input.frequencySeconds * 1000);
  const overduePeriods = overdueMs / periodMs;
  const overdueBoost = Math.min(30, Math.round(overduePeriods * 10));
  if (overdueBoost > 0) {
    score += overdueBoost;
    reasons.push(`overdue by ${overduePeriods.toFixed(1)} periods (+${overdueBoost})`);
  }

  // 3. Anti-starvation: anything not attempted for a while gains a small,
  //    steadily growing boost, regardless of how it was configured. This is
  //    what stops a high-priority monitor from starving the rest forever.
  const sinceAttemptMs = input.lastRunAt ? now.getTime() - input.lastRunAt.getTime() : Infinity;
  const waitMinutes = Number.isFinite(sinceAttemptMs) ? sinceAttemptMs / 60_000 : 60;
  const waitBoost = Math.min(20, Math.round(waitMinutes));
  if (waitBoost > 0) {
    score += waitBoost;
    reasons.push(`waiting ${waitMinutes.toFixed(0)}m since last attempt (+${waitBoost})`);
  }

  // 4. Recent failures make a monitor less attractive — retrying a broken
  //    page should not consume the same capacity as one that works.
  const failures = Math.max(0, input.consecutiveFailures);
  if (failures > 0) {
    const penalty = Math.min(25, failures * 5);
    score -= penalty;
    reasons.push(`${failures} consecutive failure(s) (-${penalty})`);
  }
  if (failures >= DEGRADED_FAILURES) {
    score -= 5;
    reasons.push("degraded monitor (-5)");
  }

  // 5. A transient failure that is eligible for retry gets a nudge back up:
  //    it is cheap to learn whether the site recovered.
  if (input.retryEligible) {
    score += 5;
    reasons.push("retry eligible (+5)");
  }

  // 6. A stale successful observation is worth refreshing sooner.
  if (input.lastObservedAt) {
    const staleHours = (now.getTime() - input.lastObservedAt.getTime()) / 3_600_000;
    const staleBoost = Math.min(15, Math.round(staleHours));
    if (staleBoost > 0) {
      score += staleBoost;
      reasons.push(`observation ${staleHours.toFixed(1)}h old (+${staleBoost})`);
    }
  } else {
    score += 5;
    reasons.push("never observed (+5)");
  }

  // 7. A session that cannot be used must not outrank one that can.
  if (input.interventionRequired) {
    score -= 100;
    reasons.push("held for intervention (-100)");
  } else if (input.sessionHealth && !["new", "healthy"].includes(input.sessionHealth)) {
    score -= 40;
    reasons.push(`session health ${input.sessionHealth} (-40)`);
  } else if (input.sessionHealth) {
    // A valid bound session is marginally preferred: it is the path the
    // service is designed around, and it carries real cookies.
    score += 2;
    reasons.push(`session ${input.sessionHealth} (+2)`);
  }

  // 8. Resource availability: with no free slot the monitor still scores so
  //    it keeps its place, but loses the small bonus the scheduler awards to
  //    work it can realistically begin.
  if (input.availableSlots === undefined) {
    score += 1;
  } else if (input.availableSlots > 0) {
    score += 3;
    reasons.push(`capacity available (+3)`);
  } else {
    reasons.push("no capacity (0)");
  }

  return { score, reasons };
}

/**
 * Orders candidates by score descending, breaking ties deterministically so
 * two runs over the same data produce the same order.
 */
export function orderByPriority<T extends PriorityInput & { id: string }>(
  candidates: T[],
  now: Date = new Date(),
): Array<{ candidate: T; score: PriorityScore }> {
  return candidates
    .map((candidate) => ({ candidate, score: scoreMonitor(candidate, now) }))
    .sort((a, b) => {
      if (b.score.score !== a.score.score) return b.score.score - a.score.score;
      const aDue = a.candidate.nextRunAt ? a.candidate.nextRunAt.getTime() : 0;
      const bDue = b.candidate.nextRunAt ? b.candidate.nextRunAt.getTime() : 0;
      if (aDue !== bDue) return aDue - bDue;
      return a.candidate.id < b.candidate.id ? -1 : a.candidate.id > b.candidate.id ? 1 : 0;
    });
}

/** Reads the operator-set priority from a monitor's metadata, if any. */
export function priorityFromMetadata(metadata: Record<string, unknown> | null | undefined): number | null {
  if (!metadata) return null;
  const raw = metadata.priority;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) return Number.parseInt(raw.trim(), 10);
  return null;
}
