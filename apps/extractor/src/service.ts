import robotsParser from "robots-parser";
import {
  adapterFor, assessAccess, canProposeFrom, detectPublicData, emptyResult, extractFromPage, judgeTest, pageStructure, parseConfig, proposeConfig, publicDataUrl, readPublicData, shouldRender, withConfig,
  type AdapterConfig, type ExtractionResult, type FailureReason, type PageSnapshot, type PageStructure, type PageTest, type Proposal, type PublicData, type RetailerAdapter, type VisitMethod,
} from "@ptp/engine";
import { BrowserPool, type PoolOptions, type Shot } from "./browser";
import { fetchPage, FetchError } from "./fetch";
import { checkUrl, EgressProxy, type EgressOptions } from "./net";
import type { Readiness } from "./ready";
import { CookieJar } from "./cookies";
import { OperatorSessions, type Act, type OpenRequest, type View } from "./sessions";
import { packSnapshot, unpackSnapshot } from "./snapshot";
import { treeUsage } from "./usage";

export interface ServiceOptions extends EgressOptions { contactUrl: string; browserSlots?: number; sandbox?: boolean; browser?: PoolOptions; /** Milliseconds in one second of a store's published wait. Tests shorten it. */ waitUnitMs?: number }
export interface SavedConfig { config: unknown; revision: number; approved: boolean }
export interface ExtractRequest {
  url: string; variantKey?: string | null; allowBrowser?: boolean;
  /** Saved knowledge of this store. The tracker sends it, because this service has no database. */
  saved?: SavedConfig | null;
  /** The methods to use, cheapest first. The tracker chooses them from what has worked at this store. */
  order?: VisitMethod[];
  /** Read with the first method and the browser, and say whether they agree. The browser's answer is used. */
  compare?: boolean;
  /** The last confirmed price. A cheap source that shows a different one is checked in the browser before it is believed. */
  currentCents?: number | null;
  publicData?: PublicData | null;
  /** Another try after a page that didn't finish: give it more time. */
  patient?: boolean;
  /** check: an ordinary reading. discover: also suggest a configuration. test: compare with and without `saved`. */
  mode?: "check" | "discover" | "test";
  knownCents?: number | null;
  keepSnapshot?: boolean;
}
/** One method, tried once. `agreed` is set only when it was compared with the browser. */
export interface Attempt { method: VisitMethod | "adapter"; ok: boolean; reason: string | null; cents: number | null; confidence: number; ms: number; agreed: boolean | null }
export interface Insight { /** The method behind the answer. */ channel: Attempt["method"] | null; attempts: Attempt[]; publicData: PublicData | null; structure: PageStructure | null; readiness: Readiness | null; browserMs: number; requests: number; bytes: number; shot: Shot | null; snapshot: string | null; proposal: Proposal | null; test: PageTest | null; /** Seconds between visits that the store asks for in robots.txt. */ crawlDelay: number | null }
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
  private jar = new CookieJar();
  private robots = new Map<string, { at: number; allowed: (u: string) => boolean; refused: FailureReason | null; delay: number | null }>();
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
      let allowed: (u: string) => boolean = () => false, refused: FailureReason | null = null, delay: number | null = null;
      try {
        const f = await fetchPage(`${origin}/robots.txt`, { proxy: this.proxy, userAgent: this.userAgent, allowHosts: this.o.allowHosts, timeoutMs: 10_000, maxBytes: 600_000, accept: "text/plain" });
        // A store that asks for a human check before showing its rules has refused us as clearly as on a product page.
        const v = assessAccess({ status: f.status, headers: f.headers, html: f.body, finalUrl: f.finalUrl });
        if (f.status === 404 || f.status === 410) allowed = () => true;
        else if (v.blocked && (v.reason === "challenge" || f.status !== 200 && f.status !== 429)) refused = /<title>/i.test(f.body) && assessAccess({ status: 200, headers: f.headers, html: f.body, finalUrl: f.finalUrl }).reason === "challenge" ? "challenge" : v.reason;
        else if (f.status === 200) { const p = robotsParser(`${origin}/robots.txt`, f.body); allowed = (u) => p.isAllowed(u, BOT) !== false; const d = Number(p.getCrawlDelay(BOT)); delay = d > 0 ? Math.min(Math.ceil(d), 3600) : null; }
        else if (f.status >= 500 || f.status === 429) throw new FetchError("network_error", `robots.txt HTTP ${f.status}`); // Unknown rules mean wait, not proceed.
      } catch (e) {
        if (e instanceof FetchError && e.kind === "unsupported_content") allowed = () => true; else throw e;
      }
      r = { at: Date.now(), allowed, refused, delay };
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
    const insight: Insight = { channel: null, attempts: [], publicData: null, structure: null, readiness: null, browserMs: 0, requests: 0, bytes: 0, shot: null, snapshot: null, proposal: null, test: null, crawlDelay: null };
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
    const asked = mode === "check" ? req.order ?? ["page", "browser"] : ["page", "browser"], order = asked.filter((m) => (m !== "browser" || req.allowBrowser !== false) && !(m === "page" && adapter.requiresBrowser)) as VisitMethod[];
    const compare = mode === "check" && req.compare === true && order.includes("browser");
    let page: PageSnapshot | null = null, result: ExtractionResult | null = null, plain: ExtractionResult | null = null, cheap: { method: VisitMethod; r: ExtractionResult } | null = null;
    const note = (method: VisitMethod, r: ExtractionResult, since: number) => {
      const one = { ok: r.status === "confirmed", reason: r.reason, cents: r.amountCents, confidence: r.confidence.score, ms: Date.now() - since, agreed: null };
      insight.attempts.push({ method, ...one });
      // The store's own reading rules are counted by themselves, whichever way the page was opened.
      if (r.selectors.tried > 0) insight.attempts.push({ ...one, method: "adapter", ok: one.ok && r.selectors.matched > 0, reason: r.selectors.matched ? r.reason : "no_price" });
    };
    const settled = () => result?.status === "confirmed" && !compare && (req.currentCents == null || req.currentCents === result.amountCents);
    try {
      await this.gate(target); insight.crawlDelay = this.robots.get(new URL(target).origin)?.delay ?? null;
      if (order.includes("public_data") && req.publicData) {
        const dataUrl = publicDataUrl(target, req.publicData.platform), since = Date.now();
        if (dataUrl) try {
          await this.gate(dataUrl);
          const f = await fetchPage(dataUrl, { proxy: this.proxy, userAgent: this.userAgent, allowHosts: this.o.allowHosts, accept: "application/json", onHop: (u) => this.gate(u.href) }); insight.requests++; insight.bytes += f.body.length;
          const no = assessAccess({ status: f.status, headers: f.headers, html: f.body, finalUrl: f.finalUrl });
          let r: ExtractionResult; if (no.blocked) r = emptyResult(target, "blocked", no.reason, { notes: [no.detail] }); else { let body: unknown = null; try { body = JSON.parse(f.body); } catch { /* not product data */ } r = readPublicData(f.status === 200 ? body : null, { url: target, dataUrl, ...req.publicData, variantKey: req.variantKey }); }
          note("public_data", r, since); result = r; cheap = { method: "public_data", r }; insight.channel = "public_data";
          if (r.status === "blocked") { page = { url: target, finalUrl: f.finalUrl, status: f.status, headers: f.headers, html: "", networkJson: [], rendered: [], method: "static" }; }
        } catch (e) {
          // The store's rules keep this address out. The page itself may still be open to us.
          insight.attempts.push({ method: "public_data", ok: false, reason: e instanceof Disallowed ? e.reason : e instanceof FetchError ? e.kind : "network_error", cents: null, confidence: 0, ms: Date.now() - since, agreed: null });
        }
      }
      if (order.includes("page") && result?.status !== "blocked" && result?.status !== "confirmed") {
        const since = Date.now(), f = await fetchPage(target, { proxy: this.proxy, userAgent: this.userAgent, allowHosts: this.o.allowHosts, onHop: (u) => this.gate(u.href), timeoutMs: req.patient ? 40_000 : undefined });
        page = { url: target, finalUrl: f.finalUrl, status: f.status, headers: f.headers, html: f.body, networkJson: [], rendered: [], method: "static" };
        insight.requests++; insight.bytes += f.body.length; insight.publicData = detectPublicData(f.body);
        plain = result = read(page); note("page", plain, since); cheap = { method: "page", r: plain }; insight.channel = "page";
      }
      const refusedAlready = result?.status === "blocked" || result?.reason === "not_found";
      const render = order.includes("browser") && !refusedAlready && (!result || (mode === "discover" ? true : mode === "test" ? config.method !== "static" && shouldRender(result) : !settled()));
      if (render) {
        // A store that publishes a wait between visits gets it here too.
        if (page && insight.crawlDelay) await new Promise((r) => setTimeout(r, Math.min(insight.crawlDelay!, 30) * (this.o.waitUnitMs ?? 1000)));
        const url = result && adapter.variantUrl && req.variantKey ? adapter.variantUrl(new URL(page?.finalUrl ?? target), req.variantKey) : page?.finalUrl ?? target, since = Date.now();
        let refused: unknown = null, rendered: ExtractionResult | null = null;
        try {
          const r = await this.pool.render(url, {
            proxy: this.proxy, userAgent: this.userAgent, config, jar: this.jar, patient: req.patient, shot: (p) => (rendered = read(p)).status !== "confirmed",
            allowNavigation: async (u) => { try { checkUrl(u, this.o.allowHosts); await this.gate(u); return true; } catch (e) { refused = e; return false; } },
          });
          Object.assign(insight, { readiness: r.readiness, browserMs: r.browserMs, shot: r.shot }); insight.requests += r.requests; insight.bytes += r.bytes; insight.publicData ??= detectPublicData(r.page.html);
          const got = rendered ?? read(r.page); if (got.status === "blocked") this.jar.forget(url);
          if (r.readiness?.outcome === "price_unstable" && got.status === "confirmed") Object.assign(got, { status: "probable", notes: [...got.notes, "the price was still changing when the page was read"] });
          if (got.amountCents === null && ["no_price", "not_a_product_page"].includes(got.reason ?? "")) {
            if (r.consentWall) got.reason = "consent_required"; else if (r.readiness?.outcome === "no_product_seen" && got.reason === "not_a_product_page" && r.scripted) got.reason = "render_failed";
          }
          note("browser", got, since);
          if (cheap && cheap.r.amountCents !== null && got.status === "confirmed") for (const a of insight.attempts) if (a.method === cheap.method) a.agreed = cheap.r.amountCents === got.amountCents && cheap.r.currency === got.currency;
          // Keep the plain reading if rendering added nothing, but always respect a refusal. When two confirmed readings differ, the page a shopper sees wins.
          if (!result || got.status === "blocked" || got.status === "confirmed" || result.amountCents === null || (result.status !== "confirmed" && got.confidence.score >= result.confidence.score)) { result = got; page = r.page; insight.channel = "browser"; }
          else if (got.amountCents !== null && got.amountCents !== result.amountCents) result = { ...result, status: "probable", reason: "ambiguous_price", notes: [...result.notes, `the browser showed ${got.amountCents} cents`] };
          else result = { ...result, notes: [...result.notes, "rendering did not improve the reading"] };
        } catch (e) {
          if (refused instanceof Disallowed) throw refused;
          insight.attempts.push({ method: "browser", ok: false, reason: e instanceof FetchError ? e.kind : (e as { crash?: boolean }).crash ? "browser_crash" : "network_error", cents: null, confidence: 0, ms: Date.now() - since, agreed: null });
          if (!result || result.amountCents === null) throw e;
          result = { ...result, notes: [...result.notes, `rendering failed: ${(e as Error).message}`.slice(0, 200)] };
        }
      } else if (!result) return fail("policy_restricted", "this store needs a browser, and browsers are switched off for it");
      if (insight.channel && result!.selectors.matched > 0 && result!.status === "confirmed") insight.channel = "adapter";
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

  /** Fetches a feed or a data provider's answer. An administrator set up the address and recorded why it may be used. */
  async download(q: { url: string; header: string; secret: string | null; maxBytes: number }): Promise<{ status: number; body: string }> {
    const f = await fetchPage(q.url, { proxy: this.proxy, userAgent: this.userAgent, allowHosts: this.o.allowHosts, accept: "*/*", anyType: true, timeoutMs: 90_000, maxBytes: Math.min(q.maxBytes, 40_000_000), headers: q.secret ? { [q.header]: q.secret } : undefined });
    return { status: f.status, body: f.body };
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
