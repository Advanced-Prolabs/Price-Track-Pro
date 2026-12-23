/**
 * The ways a price can be obtained, in the order they are preferred.
 * feed: the store's own API or product feed, used with permission. page: data in the page's source.
 * public_data: the public product address that some shop systems offer. browser: the page as a shopper sees it.
 * adapter: tested reading rules for this store, used on the page source or in the browser.
 * provider: a product data company. human: a person looked.
 */
export const SOURCE_METHODS = ["feed", "page", "public_data", "browser", "adapter", "provider", "human"] as const;
export type SourceMethod = (typeof SOURCE_METHODS)[number];
/** Sources that open the store's website. */
export type VisitMethod = Extract<SourceMethod, "public_data" | "page" | "browser">;

export interface SourceStats {
  method: SourceMethod;
  /** Switched off by an administrator, or known not to work at this store. */
  off?: boolean;
  runs: number; ok: number; avgMs: number;
  /** The last time it gave the same price as the browser, and the last time it didn't. */
  agreedAt: Date | null; disagreedAt: Date | null;
  lastTriedAt: Date | null;
}
export interface SourceQuestion {
  /** The store's rules and our settings allow a visit now. */
  mayVisit: boolean; allowBrowser: boolean; needsBrowser?: boolean;
  hasFeed: boolean; hasProvider: boolean; hasPublicData: boolean;
  stats: SourceStats[];
  now?: Date;
}
export interface SourcePlan { order: SourceMethod[]; /** Read with the cheap source and the browser, and compare. */ compare: boolean; why: string }

/** Rough cost of one use, in milliseconds of our own work. A provider charges money, so it comes after everything of ours. */
export const BASE_COST: Record<SourceMethod, number> = { feed: 1, public_data: 400, page: 900, adapter: 900, browser: 8000, provider: 60_000, human: 600_000 };
const DAY = 86_400_000;
export const reliability = (s: Pick<SourceStats, "runs" | "ok">) => (s.ok + 1) / (s.runs + 2);
const unreliable = (s: SourceStats | undefined) => !!s && s.runs >= 4 && reliability(s) < 0.6;

/**
 * Chooses the cheapest reliable source that is permitted. A cheap source is trusted for a day after it agreed with the
 * browser. A disagreement sends it to the back for a week.
 */
export function planSources(q: SourceQuestion): SourcePlan {
  const now = (q.now ?? new Date()).getTime(), of = (m: SourceMethod) => q.stats.find((s) => s.method === m), within = (d: Date | null | undefined, ms: number) => !!d && now - d.getTime() < ms;
  const outside: SourceMethod[] = q.hasProvider && !of("provider")?.off ? ["provider"] : [], feed: SourceMethod[] = q.hasFeed && !of("feed")?.off ? ["feed"] : [];
  if (!q.mayVisit) return { order: [...feed, ...outside], compare: false, why: feed.length ? "the store may not be visited, but a permitted feed covers it" : outside.length ? "the store may not be visited, but a data provider covers it" : "the store may not be visited and there is no other permitted source" };
  const browser = q.allowBrowser && !of("browser")?.off, cost = (m: SourceMethod) => { const s = of(m); return s && s.runs >= 3 && s.avgMs > 0 ? s.avgMs : BASE_COST[m]; };
  const cheap = (["public_data", "page"] as const).filter((m) => !of(m)?.off && (m !== "public_data" || q.hasPublicData) && !(m === "page" && q.needsBrowser))
    // One that keeps failing is tried again once a day, in case the store has changed.
    .filter((m) => !browser || !unreliable(of(m)) || !within(of(m)!.lastTriedAt, DAY)).sort((a, b) => cost(a) - cost(b));
  const usable = cheap.filter((m) => !within(of(m)?.disagreedAt, 7 * DAY)), trusted = usable.filter((m) => within(of(m)?.agreedAt, DAY));
  if (!browser) return { order: [...feed, ...(usable.length ? usable : cheap), ...outside], compare: false, why: "the browser is off for this store" };
  if (trusted.length) return { order: [...feed, ...trusted, "browser", ...outside], compare: false, why: `${LABEL[trusted[0]!]} matched the browser in the last day and costs less` };
  if (usable.length) return { order: [...feed, usable[0]!, "browser", ...outside], compare: true, why: `${LABEL[usable[0]!]} is being compared with the browser` };
  return { order: [...feed, "browser", ...outside], compare: false, why: cheap.length ? "the cheaper sources gave a different price lately" : "only the browser reads this store reliably" };
}
const LABEL: Record<SourceMethod, string> = { feed: "the store's feed", page: "the page's own data", public_data: "the store's public product data", browser: "the browser", adapter: "the store's reading rules", provider: "the data provider", human: "a person" };
export const sourceName = (m: SourceMethod) => LABEL[m];
