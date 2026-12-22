import type { FailureReason, ObservationStatus } from "./types";

export interface ScheduleInput {
  status: ObservationStatus;
  reason: FailureReason | null;
  /** Shortest interval any entitled customer of this listing asked for. */
  requestedMinutes: number;
  /** Shortest interval the retailer's access policy allows. */
  policyMinutes: number;
  consecutiveFailures: number;
  /** Price changes seen in the last 30 days. */
  changes30d: number;
  watchers: number;
  retryAfterSeconds?: number | null;
  needsRecheck?: boolean;
}

/** Minutes until the next check. Never shorter than the retailer allows. */
export function nextCheckMinutes(i: ScheduleInput, jitter: () => number = Math.random): number {
  const floor = Math.max(i.requestedMinutes, i.policyMinutes);
  const spread = (m: number) => Math.round(m * (0.95 + jitter() * 0.1));
  if (i.reason === "rate_limited") return Math.max(floor, Math.ceil((i.retryAfterSeconds ?? 3600) / 60)) * 2 ** Math.min(i.consecutiveFailures, 4);
  if (i.status === "blocked") return Math.max(floor, 7 * 1440); // An administrator reviews these.
  if (i.needsRecheck) return Math.max(i.policyMinutes, 15);
  if (i.status === "extraction_failed" || i.status === "product_unavailable") return Math.min(7 * 1440, spread(floor * 2 ** Math.min(i.consecutiveFailures, 5)));
  // Quiet products are checked less often, unless several people are waiting on them.
  const quiet = i.changes30d === 0 && i.watchers < 5 ? 1.5 : 1;
  return Math.max(floor, spread(floor * quiet));
}

/** Lower runs first. Previews are interactive; popular and volatile products go ahead of quiet ones. */
export function jobPriority(kind: "preview" | "recheck" | "monitor", watchers: number, changes30d: number, priorityPlan: boolean): number {
  if (kind === "preview") return 0;
  if (kind === "recheck") return 10;
  return 100 - Math.min(watchers, 20) - Math.min(changes30d, 10) - (priorityPlan ? 20 : 0);
}

const RETRYABLE: FailureReason[] = ["timeout", "network_error", "server_error", "browser_crash"];
export const isRetryable = (r: FailureReason | null) => r !== null && RETRYABLE.includes(r);
export const backoffSeconds = (attempt: number, jitter = Math.random()) => Math.round(Math.min(3600, 30 * 4 ** (attempt - 1)) * (0.8 + jitter * 0.4));
