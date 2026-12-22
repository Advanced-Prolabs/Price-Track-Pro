import robotsParser from "robots-parser";
import {
  adapterFor, assessAccess, canProposeFrom, emptyResult, extractFromPage, judgeTest, pageStructure, parseConfig, proposeConfig, shouldRender, withConfig,
  type AdapterConfig, type ExtractionResult, type FailureReason, type PageSnapshot, type PageStructure, type PageTest, type Proposal, type RetailerAdapter,
} from "@ptp/engine";
import { BrowserPool, type PoolOptions, type Shot } from "./browser";
import { fetchPage, FetchError } from "./fetch";
import { checkUrl, EgressProxy, type EgressOptions } from "./net";
import type { Readiness } from "./ready";
import { OperatorSessions, type Act, type OpenRequest, type View } from "./sessions";
import { packSnapshot, unpackSnapshot } from "./snapshot";
import { treeUsage } from "./usage";

export interface ServiceOptions extends EgressOptions { contactUrl: string; browserSlots?: number; sandbox?: boolean; browser?: PoolOptions }
export interface SavedConfig { config: unknown; revision: number; approved: boolean }
export interface ExtractRequest {
  url: string; variantKey?: string | null; allowBrowser?: boolean;
  /** Saved knowledge of this store. The tracker sends it, because this service has no database. */
  saved?: SavedConfig | null;
  /** The page source has not been enough at this store lately, so go straight to the browser. */
  preferBrowser?: boolean;
  /** check: an ordinary reading. discover: also suggest a configuration. test: compare with and without `saved`. */
  mode?: "check" | "discover" | "test";
  knownCents?: number | null;
  keepSnapshot?: boolean;
}
export interface Insight { structure: PageStructure | null; readiness: Readiness | null; browserMs: number; requests: number; bytes: number; shot: Shot | null; snapshot: string | null; proposal: Proposal | null; test: PageTest | null }
export interface ExtractResponse { result: ExtractionResult; httpStatus: number | null; retryAfterSeconds: number | null; insight?: Insight }
export interface ReplayRequest { snapshot: string; variantKey?: string | null; saved?: SavedConfig | null; knownCents?: number | null; picked?: string | null; propose?: boolean }
export interface ReplayResponse { result: ExtractionResult; test: PageTest | null; proposal: Proposal | null; structure: PageStructure }
export interface ReaderStats { slots: number; busy: number; queued: number; launches: number; crashes: number; recycled: number; pages: number; failed: number; busyMs: number; mb: number | null; cpuSeconds: number | null; processes: number | null; startedAt: string; session: string | null; healthy: boolean }

const BOT = "PriceTrackPro";
class Disallowed extends Error { constructor(message: string, readonly reason: FailureReason = "robots_disallowed") { super(message); } }

export class ExtractionService {
  readonly userAgent: string;
  readonly sessions: OperatorSessions;
  private egress: EgressProxy;
  private proxy = "";
  private pool: BrowserPool;
  private startedAt = new Date().toISOString();
  private robots = new Map<string, { at: number; allowed: (u: string) => boolean; refused: FailureReason | null }>();
  constructor(private o: ServiceOptions) {
    // Says plainly who is asking and where to complain. It never pretends to be a shopper.
    this.userAgent = `Mozilla/5.0 (compatible; ${BOT}/1.0; +${o.contactUrl})`;
    this.egress = new EgressProxy(o);
    this.pool = new BrowserPool({ max: o.browserSlots ?? 2, sandbox: o.sandbox ?? true, ...o.browser });
    this.sessions = new OperatorSessions(this.pool, { proxy: () => this.proxy, userAgent: this.userAgent, allow: async (u) => { checkUrl(u, o.allowHosts); await this.gate(u); } });
  }
  async start() { this.proxy = await this.egress.start(); }
  async stop() { await this.sessions.end("service_stopped"); await this.pool.close(); await this.egress.stop(); }
  /** False after several browsers in a row failed to start. The process should then be replaced. */
  get healthy() { return this.pool.stats.failuresInARow < 5; }
  stats(): ReaderStats { const u = treeUsage(), { failuresInARow: _, ...s } = this.pool.stats; return { slots: this.pool.max, busy: this.pool.busy, queued: this.pool.queued, ...s, mb: u?.mb ?? null, cpuSeconds: u?.cpuSeconds ?? null, processes: u?.processes ?? null, startedAt: this.startedAt, session: this.sessions.active, healthy: this.healthy }; }

  private async gate(url: string): Promise<void> {
    const origin = new URL(url).origin;
    let r = this.robots.get(origin);
    if (!r || Date.now() - r.at > 86_400_000) {
      let allowed: (u: string) => boolean = () => false, refused: FailureReason | null = null;
      try {
        const f = await fetchPage(`${origin}/robots.txt`, { proxy: this.proxy, userAgent: this.userAgent, allowHosts: this.o.allowHosts, timeoutMs: 10_000, maxBytes: 600_000, accept: "text/plain" });
        // A store that asks for a human check before showing its rules has refused us as clearly as on a product page.
        const v = assessAccess({ status: f.status, headers: f.headers, html: f.body, finalUrl: f.finalUrl });
        if (f.status === 404 || f.status === 410) allowed = () => true;
        else if (v.blocked && (v.reason === "challenge" || f.status !== 200 && f.status !== 429)) refused = /<title>/i.test(f.body) && assessAccess({ status: 200, headers: f.headers, html: f.body, finalUrl: f.finalUrl }).reason === "challenge" ? "challenge" : v.reason;
        else if (f.status === 200) { const p = robotsParser(`${origin}/robots.txt`, f.body); allowed = (u) => p.isAllowed(u, BOT) !== false; }
        else if (f.status >= 500 || f.status === 429) throw new FetchError("network_error", `robots.txt HTTP ${f.status}`); // Unknown rules mean wait, not proceed.
      } catch (e) {
        if (e instanceof FetchError && e.kind === "unsupported_content") allowed = () => true; else throw e;
      }
      r = { at: Date.now(), allowed, refused };
      if (this.robots.size > 5000) this.robots.clear();
      this.robots.set(origin, r);
    }
    if (r.refused) { this.robots.delete(origin); throw new Disallowed("the store asked for a human check, or refused, before showing its rules", r.refused); }
    if (!r.allowed(url)) throw new Disallowed("robots.txt does not allow this page");
  }

  private adapter(url: string, saved?: SavedConfig | null, approved?: boolean): { adapter: RetailerAdapter; config: AdapterConfig } {
    const base = adapterFor(url), { config, problems } = parseConfig(saved?.config ?? {});
    if (!saved || problems.length) return { adapter: base, config: parseConfig({}).config };
    return { adapter: withConfig(base, config, saved.revision, approved ?? saved.approved), config };
  }

  async extract(req: ExtractRequest): Promise<ExtractResponse> {
    const started = Date.now(), mode = req.mode ?? "check";
    const insight: Insight = { structure: null, readiness: null, browserMs: 0, requests: 0, bytes: 0, shot: null, snapshot: null, proposal: null, test: null };
    let valid = true; try { adapterFor(req.url); } catch { valid = false; }
    const finish = (result: ExtractionResult, httpStatus: number | null = null, retryAfterSeconds: number | null = null): ExtractResponse =>
      ({ result: { ...result, url: req.url, durationMs: Date.now() - started }, httpStatus, retryAfterSeconds, insight });
    const fail = (reason: FailureReason, note: string) =>
      finish(emptyResult(valid ? req.url : "https://invalid.invalid/", ["robots_disallowed", "challenge", "access_denied", "login_required"].includes(reason) ? "blocked" : "extraction_failed", reason, { notes: [note] }));
    let target: string;
    try { target = checkUrl(req.url, this.o.allowHosts).href; } catch (e) { return fail("unsafe_url", (e as Error).message); }

    // During a test the new configuration is read as if it were approved, and compared with a reading made without it.
    const { adapter, config } = this.adapter(target, req.saved, mode === "test" ? true : undefined);
    const read = (p: PageSnapshot) => extractFromPage(p, { variantKey: req.variantKey, adapter: sameStore(target, p.finalUrl) ? adapter : undefined });
    let page: PageSnapshot | null = null, result: ExtractionResult | null = null, plain: ExtractionResult | null = null;
    try {
      await this.gate(target);
      if (!adapter.requiresBrowser && !(req.preferBrowser && mode === "check" && req.allowBrowser !== false)) {
        const f = await fetchPage(target, { proxy: this.proxy, userAgent: this.userAgent, allowHosts: this.o.allowHosts, onHop: (u) => this.gate(u.href) });
        page = { url: target, finalUrl: f.finalUrl, status: f.status, headers: f.headers, html: f.body, networkJson: [], rendered: [], method: "static" };
        insight.requests++; insight.bytes += f.body.length;
        plain = result = read(page);
      }
      const refusedAlready = result?.status === "blocked" || result?.reason === "not_found";
      const render = req.allowBrowser !== false && !refusedAlready && (!result || (mode === "discover" ? true : mode === "test" ? config.method !== "static" && shouldRender(result) : shouldRender(result)));
      if (render) {
        const url = result && adapter.variantUrl && req.variantKey ? adapter.variantUrl(new URL(page!.finalUrl), req.variantKey) : page?.finalUrl ?? target;
        let refused: unknown = null, rendered: ExtractionResult | null = null;
        try {
          const r = await this.pool.render(url, {
            proxy: this.proxy, userAgent: this.userAgent, config, shot: (p) => (rendered = read(p)).status !== "confirmed",
            allowNavigation: async (u) => { try { checkUrl(u, this.o.allowHosts); await this.gate(u); return true; } catch (e) { refused = e; return false; } },
          });
          Object.assign(insight, { readiness: r.readiness, browserMs: r.browserMs, shot: r.shot }); insight.requests += r.requests; insight.bytes += r.bytes;
          const got = rendered ?? read(r.page);
          if (r.readiness?.outcome === "price_unstable" && got.status === "confirmed") Object.assign(got, { status: "probable", notes: [...got.notes, "the price was still changing when the page was read"] });
          // Keep the plain reading if rendering added nothing, but always respect a refusal.
          if (!result || got.status === "blocked" || got.confidence.score >= result.confidence.score || result.amountCents === null) { result = got; page = r.page; } else result = { ...result, notes: [...result.notes, "rendering did not improve the reading"] };
        } catch (e) {
          if (refused instanceof Disallowed) throw refused;
          if (!result || result.amountCents === null) throw e;
          result = { ...result, notes: [...result.notes, `rendering failed: ${(e as Error).message}`.slice(0, 200)] };
        }
      } else if (!result) return fail("policy_restricted", "this store needs a browser, and browsers are switched off for it");
      const retry = Number(page?.headers["retry-after"]);
      if (page && result!.status !== "blocked" && page.status < 400) {
        insight.structure = pageStructure(page);
        if (req.keepSnapshot) insight.snapshot = packSnapshot(page);
        if (mode === "discover" && canProposeFrom(result!, req.knownCents ?? null)) insight.proposal = proposeConfig(page, result!, { staticEnough: plain?.status === "confirmed" && plain.amountCents === result!.amountCents, readyMs: insight.readiness?.ms ?? null, knownCents: req.knownCents });
      }
      if (mode === "test" && page) insight.test = judgeTest(result!, extractFromPage(page, { variantKey: req.variantKey }), req.knownCents ?? null);
      return finish(result!, page?.status ?? null, Number.isFinite(retry) && retry > 0 ? retry : null);
    } catch (e) {
      if (e instanceof Disallowed) return fail(e.reason, e.message);
      if (e instanceof FetchError) return fail(e.kind, e.message);
      if ((e as { crash?: boolean }).crash) return fail("browser_crash", (e as Error).message);
      return fail("network_error", (e as Error).message.slice(0, 200));
    }
  }

  /** Reads a saved copy of a page again. Nothing is fetched. */
  replay(q: ReplayRequest): ReplayResponse {
    const page = unpackSnapshot(q.snapshot), { adapter } = this.adapter(page.finalUrl, q.saved, true), known = q.knownCents ?? null;
    const result = extractFromPage(page, { adapter, variantKey: q.variantKey }), without = q.saved ? extractFromPage(page, { variantKey: q.variantKey }) : result;
    return {
      result, structure: pageStructure(page), test: q.saved ? judgeTest(result, without, known) : null,
      proposal: q.propose ? proposeConfig(page, result, { staticEnough: page.method === "static" && result.status === "confirmed", knownCents: known, picked: q.picked }) : null,
    };
  }

  async openSession(q: OpenRequest & { saved?: SavedConfig | null }): Promise<View> {
    const url = checkUrl(q.url, this.o.allowHosts).href, { adapter, config } = this.adapter(url, q.saved);
    try { await this.gate(url); } catch (e) { throw e instanceof Disallowed ? new Error("page_not_allowed") : e; }
    return this.sessions.open({ ...q, url }, adapter, config);
  }
  act(id: string, a: Act): Promise<View> { return this.sessions.act(id, a); }
}
const sameStore = (a: string, b: string) => { const h = (u: string) => new URL(u).host.replace(/^www\./, ""); return h(a) === h(b) || h(b).endsWith(`.${h(a)}`) || h(a).endsWith(`.${h(b)}`); };
