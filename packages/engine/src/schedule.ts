import type { FailureReason, ObservationStatus } from "./types";

export type ProfileCode = "standard" | "active" | "high_interest" | "event";
/** Minutes between checks for each level of interest. Administrators can change them. */
export type Profiles = Record<ProfileCode, number>;
export const DEFAULT_PROFILES: Profiles = { standard: 1440, active: 720, high_interest: 360, event: 180 };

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
  /** Shortest interval that any watching customer's plan includes. Defaults to what they asked for. */
  planMinutes?: number;
  /** How far prices spread around their average over 90 days, in percent. */
  volatilityPct?: number;
  /** Size of the latest confirmed change in percent, and hours since it. */
  lastChangePct?: number | null;
  hoursSinceChange?: number | null;
  hoursSinceRestock?: number | null;
  /** Distance in percent between the price and the nearest customer's target. */
  nearestTargetPct?: number | null;
  promotion?: boolean;
  /** Share of capacity already waiting, where 1 is full. Includes the daily browser allowance. */
  load?: number;
  profiles?: Profiles;
}
export interface Plan { minutes: number; profile: ProfileCode; why: string }

/** Chooses how closely to watch one page, with the reason in words. */
export function chooseProfile(i: ScheduleInput): { profile: ProfileCode; why: string } {
  const recent = (h: number | null | undefined, max: number) => h != null && h >= 0 && h <= max;
  let p: ProfileCode = "standard", why = i.changes30d === 0 ? "price has been stable" : "no reason to check more often";
  if (recent(i.hoursSinceChange, 48) && Math.abs(i.lastChangePct ?? 0) >= 5) [p, why] = ["event", `price moved ${Math.abs(Math.round(i.lastChangePct!))}% in the last two days`];
  else if (recent(i.hoursSinceRestock, 24)) [p, why] = ["event", "back in stock in the last day"];
  else if (i.nearestTargetPct != null && i.nearestTargetPct <= 3) [p, why] = ["high_interest", "close to a customer's target price"];
  else if (i.promotion && i.changes30d >= 1) [p, why] = ["high_interest", "promotional period and a changing price"];
  else if (i.watchers >= 10 && i.changes30d >= 2) [p, why] = ["high_interest", "many customers and a changing price"];
  else if (i.promotion) [p, why] = ["active", "promotional period"];
  else if (i.changes30d >= 2 || (i.volatilityPct ?? 0) >= 5) [p, why] = ["active", "price changes often"];
  else if (i.watchers >= 5) [p, why] = ["active", "several customers watch it"];
  if ((i.load ?? 0) > 0.8 && p !== "standard") {
    const down = { event: "high_interest", high_interest: "active", active: "standard" } as const;
    return { profile: down[p], why: `${why}, eased because checks are near capacity` };
  }
  return { profile: p, why };
}

/** When to check next. Never sooner than the store or every customer's plan allows. */
export function planNextCheck(i: ScheduleInput, jitter: () => number = Math.random): Plan {
  const { profile, why } = chooseProfile(i), pr = i.profiles ?? DEFAULT_PROFILES;
  const asked = Math.max(i.requestedMinutes, i.policyMinutes);
  // Near capacity every page waits longer, so the tracker slows down evenly instead of falling behind.
  const ease = (i.load ?? 0) > 1 ? 4 : (i.load ?? 0) > 0.8 ? 2 : 1;
  const spread = (m: number) => Math.round(m * (0.95 + jitter() * 0.1));
  const say = (minutes: number, w = why): Plan => ({ minutes: Math.round(minutes), profile, why: w });
  if (i.reason === "rate_limited") return say(Math.max(asked, Math.ceil((i.retryAfterSeconds ?? 3600) / 60)) * 2 ** Math.min(i.consecutiveFailures, 4), "the store asked us to slow down");
  if (i.status === "blocked") return say(Math.max(asked, 1440), "the store refused, so we wait"); // After three refusals a person decides.
  if (i.needsRecheck) return say(Math.max(i.policyMinutes, 5), "an unusual price needs a second look");
  if (i.status === "extraction_failed" || i.status === "product_unavailable") return say(Math.min(7 * 1440, spread(asked * 2 ** Math.min(i.consecutiveFailures, 5))), i.status === "product_unavailable" ? "unavailable at the store" : "waiting longer after a failed check");
  // Faster than the customers asked, but only when something is happening, and never past their plan or the store's limit.
  const floor = Math.max(i.policyMinutes, Math.min(i.planMinutes ?? i.requestedMinutes, i.requestedMinutes));
  if (profile !== "standard") { const m = Math.max(floor, Math.min(asked, pr[profile])); return say(Math.max(floor, spread(m))); }
  return say(Math.max(asked * ease, spread(asked * ease)), ease > 1 ? `${why}, slowed because checks are near capacity` : why);
}
/** Minutes until the next check. Never shorter than the retailer allows. */
export const nextCheckMinutes = (i: ScheduleInput, jitter?: () => number) => planNextCheck(i, jitter).minutes;

/** Lower runs first. Previews are interactive; popular and volatile products go ahead of quiet ones. */
export function jobPriority(kind: "preview" | "recheck" | "monitor", watchers: number, changes30d: number, priorityPlan: boolean): number {
  if (kind === "preview") return 0;
  if (kind === "recheck") return 10;
  return 100 - Math.min(watchers, 20) - Math.min(changes30d, 10) - (priorityPlan ? 20 : 0);
}

const RETRYABLE: FailureReason[] = ["timeout", "network_error", "server_error", "browser_crash", "navigation_failed", "render_failed", "consent_required"];
export const isRetryable = (r: FailureReason | null) => r !== null && RETRYABLE.includes(r);
export const backoffSeconds = (attempt: number, jitter = Math.random()) => Math.round(Math.min(3600, 30 * 4 ** (attempt - 1)) * (0.8 + jitter * 0.4));
