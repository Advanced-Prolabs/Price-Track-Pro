import type { Page, Request } from "playwright";
import { cleanRequest, cleanText, describeBrowser, keepUseful, sameSite, totalsOf, type BrowserTraits, type ConsoleLine, type VisitRequest, type VisitTiming, type VisitTotals } from "@ptp/engine";

/** The most of one JSON answer, and of all of them, that is looked into. Nothing of them is kept. */
const ONE = 2_000_000, ALL = 30;
interface Seen { url: string; type: string; method: string; started: number; status: number | null; ms: number | null; bytes: number | null; failed: string | null; json: boolean }

/**
 * Follows one visit for a diagnosis. Everything is cleaned before it leaves this class: no cookies, headers, parameter
 * values or answers. It only listens. It never sends a request again, and `forget` throws the list away when the store refused.
 */
export class Recorder {
  traits: BrowserTraits | null = null;
  timing: VisitTiming | null = null;
  /** GET answers from the store itself, held in memory until the product has been looked for in them. */
  answers: { url: string; body: unknown }[] = [];
  private seen = new Map<Request, Seen>();
  private lines = new Map<string, ConsoleLine>();
  private pending = new Set<Promise<void>>();
  private refused = false;
  constructor(private skipped: readonly string[]) {}

  /** Call on the new, empty page. The browser is measured there, so the store's page is never touched for it. */
  async attach(page: Page): Promise<void> {
    this.traits = await page.evaluate(describeBrowser).catch((e: Error) => { console.error("the browser could not be measured:", e.message.split("\n")[0]); return null; });
    page.on("request", (r) => { if (this.seen.size < 1500) this.seen.set(r, { url: r.url(), type: r.resourceType(), method: r.method(), started: Date.now(), status: null, ms: null, bytes: null, failed: null, json: false }); });
    page.on("response", (r) => {
      const q = r.request(), s = this.seen.get(q), type = r.headers()["content-type"] ?? ""; if (!s) return; s.status = r.status(); s.ms = Date.now() - s.started; s.json = /json/.test(type);
      if (!s.json || q.method() !== "GET" || !r.ok() || !["fetch", "xhr"].includes(q.resourceType()) || !sameSite(r.url(), page.url()) || this.answers.length >= ALL || Number(r.headers()["content-length"] ?? 0) > ONE) return;
      const p = r.text().then((t) => { if (t.length <= ONE && this.answers.length < ALL && !this.refused) this.answers.push({ url: r.url(), body: JSON.parse(t) }); }).catch(() => {}).finally(() => this.pending.delete(p)); this.pending.add(p);
    });
    page.on("requestfinished", (r) => { const s = this.seen.get(r); if (s) { s.ms = Date.now() - s.started; const p = r.sizes().then((z) => { s.bytes = z.responseBodySize + z.responseHeadersSize; }).catch(() => {}).finally(() => this.pending.delete(p)); this.pending.add(p); } });
    page.on("requestfailed", (r) => { const s = this.seen.get(r); if (s) { s.ms = Date.now() - s.started; s.failed = this.skipped.includes(r.resourceType()) ? "skipped" : r.failure()?.errorText ?? "failed"; } });
    page.on("console", (m) => { const t = m.type(); /* The browser's own note about a request adds nothing: the list of requests says which one, and which we left out. */ if ((t === "error" || t === "warning") && !/^Failed to load resource/.test(m.text())) this.line(t, m.text(), m.location().url || page.url(), page.url()); });
    page.on("pageerror", (e) => this.line("exception", `${e.name}: ${e.message}`, /https?:\/\/[^\s)]+/.exec(e.stack ?? "")?.[0] ?? page.url(), page.url()));
  }
  private line(kind: ConsoleLine["kind"], text: string, from: string, page: string) {
    const clean = cleanText(text), key = `${kind} ${clean}`, was = this.lines.get(key); if (was) { was.times++; return; }
    if (clean && this.lines.size < 60) this.lines.set(key, { kind, text: clean, own: sameSite(from, page), times: 1 });
  }
  /** Call before the page closes. */
  async finish(page: Page): Promise<void> {
    await Promise.race([Promise.all(this.pending), new Promise((r) => setTimeout(r, 1500))]);
    // No named function in here: a build tool may wrap one in a helper that the page doesn't have.
    const [firstByte, content, loaded] = (await page.evaluate(() => { const n = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined; return n ? [n.responseStart, n.domContentLoadedEventEnd, n.loadEventEnd].map((v) => (v > 0 ? Math.round(v) : null)) : []; }).catch(() => [])) as (number | null)[];
    this.timing = firstByte === undefined ? null : { firstByte, content: content ?? null, loaded: loaded ?? null };
  }
  forget() { this.refused = true; this.answers = []; this.lines.clear(); const first = [...this.seen].find(([, s]) => s.type === "document"); this.seen = new Map(first ? [first] : []); }
  report(page: string): { requests: VisitRequest[]; totals: VisitTotals; console: ConsoleLine[] } {
    const all = [...this.seen.values()].map((s) => cleanRequest(s.url, page, { ...s, failed: s.failed ?? (s.status === null ? "no answer yet" : null) })).filter((r): r is VisitRequest => !!r);
    return { requests: keepUseful(all), totals: totalsOf(all), console: [...this.lines.values()] };
  }
}
