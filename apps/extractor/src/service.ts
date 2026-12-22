import robotsParser from "robots-parser";
import { adapterFor, emptyResult, extractFromPage, shouldRender, type ExtractionResult, type FailureReason, type PageSnapshot } from "@ptp/engine";
import { BrowserPool } from "./browser";
import { fetchPage, FetchError } from "./fetch";
import { checkUrl, EgressProxy, type EgressOptions } from "./net";

export interface ServiceOptions extends EgressOptions { contactUrl: string; browserSlots?: number; sandbox?: boolean }
export interface ExtractRequest { url: string; variantKey?: string | null; allowBrowser?: boolean }
export interface ExtractResponse { result: ExtractionResult; httpStatus: number | null; retryAfterSeconds: number | null }

const BOT = "PriceTrackPro";

export class ExtractionService {
  readonly userAgent: string;
  private egress: EgressProxy;
  private proxy = "";
  private pool: BrowserPool;
  private robots = new Map<string, { at: number; allowed: (u: string) => boolean }>();
  constructor(private o: ServiceOptions) {
    // Says plainly who is asking and where to complain. It never pretends to be a shopper.
    this.userAgent = `Mozilla/5.0 (compatible; ${BOT}/1.0; +${o.contactUrl})`;
    this.egress = new EgressProxy(o);
    this.pool = new BrowserPool(o.browserSlots ?? 2, 50, o.sandbox ?? true);
  }
  async start() { this.proxy = await this.egress.start(); }
  async stop() { await this.pool.close(); await this.egress.stop(); }

  private async robotsAllows(url: string): Promise<boolean> {
    const origin = new URL(url).origin;
    let r = this.robots.get(origin);
    if (!r || Date.now() - r.at > 86_400_000) {
      let allowed: (u: string) => boolean = () => false;
      try {
        const f = await fetchPage(`${origin}/robots.txt`, { proxy: this.proxy, userAgent: this.userAgent, allowHosts: this.o.allowHosts, timeoutMs: 10_000, maxBytes: 600_000, accept: "text/plain" });
        if (f.status === 200) { const p = robotsParser(`${origin}/robots.txt`, f.body); allowed = (u) => p.isAllowed(u, BOT) !== false; }
        else if (f.status === 404 || f.status === 410) allowed = () => true;
        else if (f.status >= 500 || f.status === 429) throw new FetchError("network_error", `robots.txt HTTP ${f.status}`); // Unknown rules mean wait, not proceed.
      } catch (e) {
        if (e instanceof FetchError && e.kind === "unsupported_content") allowed = () => true; else throw e;
      }
      r = { at: Date.now(), allowed };
      if (this.robots.size > 5000) this.robots.clear();
      this.robots.set(origin, r);
    }
    return r.allowed(url);
  }

  async extract(req: ExtractRequest): Promise<ExtractResponse> {
    const started = Date.now();
    const adapter = (() => { try { return adapterFor(req.url); } catch { return undefined; } })();
    const finish = (result: ExtractionResult, httpStatus: number | null = null, retryAfterSeconds: number | null = null): ExtractResponse =>
      ({ result: { ...result, url: req.url, durationMs: Date.now() - started }, httpStatus, retryAfterSeconds });
    const fail = (reason: FailureReason, note: string, extra: Partial<ExtractionResult> = {}) =>
      finish(emptyResult(adapter ? req.url : "https://invalid.invalid/", ["robots_disallowed"].includes(reason) ? "blocked" : "extraction_failed", reason, { notes: [note], ...extra }));
    let target: string;
    try { target = checkUrl(req.url, this.o.allowHosts).href; } catch (e) { return fail("unsafe_url", (e as Error).message); }

    class Disallowed extends Error {}
    const gate = async (u: string) => { if (!(await this.robotsAllows(u))) throw new Disallowed("robots.txt does not allow this page"); };
    let page: PageSnapshot | null = null, result: ExtractionResult | null = null;
    try {
      await gate(target);
      if (!adapter?.requiresBrowser) {
        const f = await fetchPage(target, { proxy: this.proxy, userAgent: this.userAgent, allowHosts: this.o.allowHosts, onHop: (u) => gate(u.href) });
        page = { url: target, finalUrl: f.finalUrl, status: f.status, headers: f.headers, html: f.body, networkJson: [], rendered: [], method: "static" };
        result = extractFromPage(page, { variantKey: req.variantKey });
      }
      if (req.allowBrowser !== false && (!result || shouldRender(result))) {
        const url = result && adapter?.variantUrl && req.variantKey ? adapter.variantUrl(new URL(page!.finalUrl), req.variantKey) : page?.finalUrl ?? target;
        let refused: unknown = null;
        try {
          page = await this.pool.render(url, { proxy: this.proxy, userAgent: this.userAgent, allowNavigation: async (u) => { try { checkUrl(u, this.o.allowHosts); await gate(u); return true; } catch (e) { refused = e; return false; } } });
          const rendered = extractFromPage(page, { variantKey: req.variantKey });
          // Keep the plain reading if rendering added nothing, but always respect a refusal.
          result = !result || rendered.status === "blocked" || rendered.confidence.score >= result.confidence.score || result.amountCents === null ? rendered : { ...result, notes: [...result.notes, "rendering did not improve the reading"] };
        } catch (e) {
          if (refused instanceof Disallowed) throw refused;
          if (!result || result.amountCents === null) throw e;
          result = { ...result, notes: [...result.notes, `rendering failed: ${(e as Error).message}`.slice(0, 200)] };
        }
      }
      const retry = Number(page?.headers["retry-after"]);
      return finish(result!, page?.status ?? null, Number.isFinite(retry) && retry > 0 ? retry : null);
    } catch (e) {
      if (e instanceof Disallowed) return fail("robots_disallowed", e.message);
      if (e instanceof FetchError) return fail(e.kind, e.message);
      if ((e as { crash?: boolean }).crash) return fail("browser_crash", (e as Error).message);
      return fail("network_error", (e as Error).message.slice(0, 200));
    }
  }
}
