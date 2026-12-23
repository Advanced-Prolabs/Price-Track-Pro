import * as cheerio from "cheerio";
import type { Browser, BrowserContext, Page } from "playwright";
import { assessAccess, extractFromPage, findMoney, selectorFor, type AdapterConfig, type Currency, type ExtractionResult, type PageSnapshot, type RetailerAdapter } from "@ptp/engine";
import { capture, crashed, guardRedirects, takeShot, VIEW, watchPage, type BrowserPool, type Shot, type Watch } from "./browser";
import { waitForProduct } from "./ready";
import { packSnapshot } from "./snapshot";

/** What an operator may do. There is no typing, so nobody can sign in, answer a challenge or fill in a form. */
export type Act = { kind: "click" | "pick"; x: number; y: number } | { kind: "scroll"; dy: number } | { kind: "back" | "reload" | "look" | "read" };
export interface Pick { text: string; cents: number | null; currency: Currency | null; selector: string | null; box: { x: number; y: number; width: number; height: number } }
export interface View {
  url: string; title: string; width: number; height: number; scrollY: number; pageHeight: number; shot: Shot | null; note: string | null;
  /** Set when the session is over, with the reason. */
  ended: string | null;
  result?: ExtractionResult; pick?: Pick | null; snapshot?: string | null;
}
export interface OpenRequest { id: string; url: string; variantKey?: string | null; minutes?: number; idleMinutes?: number; minDelaySeconds?: number }
interface Session { id: string; browser: Browser; ctx: BrowserContext; page: Page; watch: Watch; status: number; headers: Record<string, string>; adapter: RetailerAdapter; variantKey: string | null; release: () => void; timer: NodeJS.Timeout; idle: NodeJS.Timeout; idleMs: number; lastVisit: number; gapMs: number; queue: Promise<unknown>; ended: string | null }

const NOT_HERE = /\b(add to (cart|bag|trolley|basket)|buy now|check ?out|pay now|place order|sign ?in|log ?in|sign ?up|register|subscribe|submit)\b/i;

/**
 * One visible browser for an authorised person to look at a page the automatic reader couldn't settle. It keeps to
 * the same rules as the automatic one: our own name, robots.txt, the store's spacing, one site, and an end as soon as
 * the store asks for a human check, a sign-in, or refuses. Everything is thrown away when it closes.
 */
export class OperatorSessions {
  private s: Session | null = null;
  private opening = false;
  constructor(private pool: BrowserPool, private o: { proxy: () => string; userAgent: string; allow: (url: string) => Promise<void> }) {}
  get active() { return this.s?.id ?? null; }

  async open(q: OpenRequest, adapter: RetailerAdapter, config: AdapterConfig): Promise<View> {
    if (this.s || this.opening) throw new Error("session_busy");
    this.opening = true;
    const release = await this.pool.acquire(false); if (!release) { this.opening = false; throw new Error("no_free_browser"); }
    let browser: Browser | null = null;
    try {
      const home = new URL(q.url).hostname.replace(/^www\./, "");
      const allow = async (u: string) => {
        const h = new URL(u).hostname; if (h.replace(/^www\./, "") !== home && !h.endsWith(`.${home}`)) return false;
        if (/\/(cart|checkout|account|login|signin|sign-in|register)(\/|$)/i.test(new URL(u).pathname)) return false;
        try { await this.o.allow(u); } catch { return false; }
        const s = this.s; if (s) { const wait = s.lastVisit + s.gapMs - Date.now(); if (wait > 0) await new Promise((r) => setTimeout(r, Math.min(wait, 20_000))); s.lastVisit = Date.now(); }
        return true;
      };
      browser = await this.pool.launch(false);
      const ctx = await this.pool.newContext(browser, { proxy: this.o.proxy(), userAgent: this.o.userAgent }), page = await ctx.newPage();
      const watch = watchPage(page, allow, ["media"]); await watch.ready; await guardRedirects(page, allow, watch); // A person needs to see the pictures.
      const minutes = Math.min(Math.max(q.minutes ?? 15, 1), 60), idleMs = Math.min(Math.max(q.idleMinutes ?? 4, 1), 30) * 60_000;
      const s: Session = { id: q.id, browser, ctx, page, watch, status: 0, headers: {}, adapter, variantKey: q.variantKey ?? null, release, lastVisit: 0, gapMs: Math.min(q.minDelaySeconds ?? 10, 20) * 1000, queue: Promise.resolve(), ended: null, idleMs,
        timer: setTimeout(() => void this.end("time_limit"), minutes * 60_000), idle: setTimeout(() => void this.end("idle"), idleMs) };
      page.on("response", (r) => { if (r.request().isNavigationRequest() && r.frame() === page.mainFrame() && ![301, 302, 303, 307, 308].includes(r.status())) { s.status = r.status(); s.headers = r.headers(); } });
      browser.on("disconnected", () => { if (this.s === s) void this.end("browser_stopped"); });
      this.s = s;
      await page.goto(q.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await waitForProduct(page, config.ready, watch.open);
      return await this.view(s, null, true);
    } catch (e) {
      const refused = this.s?.watch.refused(); this.finish(); if (!this.s) release(); await browser?.close().catch(() => {}); this.s = null;
      if ((e as { crash?: boolean }).crash) throw e; throw new Error(refused ? "page_not_allowed" : /timeout/i.test((e as Error).message) ? "timeout" : "page_did_not_open", { cause: e });
    } finally { this.opening = false; }
  }

  /** Runs one step at a time, in order. */
  act(id: string, a: Act): Promise<View> {
    const s = this.s; if (!s || s.id !== id) return Promise.reject(new Error("session_over"));
    clearTimeout(s.idle); s.idle = setTimeout(() => void this.end("idle"), s.idleMs);
    const run = s.queue.then(() => this.step(s, a)); s.queue = run.catch(() => {}); return run;
  }
  private async step(s: Session, a: Act): Promise<View> {
    if (this.s !== s) throw new Error("session_over");
    const { page } = s; let note: string | null = null, pick: Pick | null | undefined;
    try {
      if (a.kind === "scroll") { await page.mouse.wheel(0, Math.max(-3000, Math.min(3000, a.dy))); await page.waitForTimeout(350); }
      else if (a.kind === "back" || a.kind === "reload") { await (a.kind === "back" ? page.goBack({ waitUntil: "domcontentloaded", timeout: 20_000 }) : page.reload({ waitUntil: "domcontentloaded", timeout: 20_000 })); await page.waitForTimeout(1200); }
      else if (a.kind === "click") {
        const under = await page.evaluate(describePoint, [a.x, a.y] as const);
        if (under.frame) note = "That part belongs to another site, so it can't be used here."; else if (under.field || NOT_HERE.test(under.label)) note = "Buttons for buying, signing in or sending details are switched off here.";
        else { const before = page.url(); await page.mouse.click(a.x, a.y); await page.waitForTimeout(700); if (page.url() !== before) await waitForProduct(page, { selector: null, settleMs: 500, timeoutMs: 8000 }, s.watch.open); }
      } else if (a.kind === "pick") pick = await this.pick(s, a.x, a.y);
    } catch (e) { if (/crash|closed|disconnected/i.test((e as Error).message)) { await this.end("browser_stopped"); throw crashed("browser stopped"); } console.error("operator step failed", a.kind, (e as Error).message.slice(0, 300)); note = "That didn't work. The page may still be loading."; }
    return this.view(s, note, a.kind === "read" || a.kind === "pick", pick);
  }
  private async pick(s: Session, x: number, y: number): Promise<Pick | null> {
    const p = await s.page.evaluate(markPrice, [x, y] as const); if (!p) return null;
    const $ = cheerio.load(await s.page.content()), el = $("[data-ptp-pick]"); await s.page.evaluate(() => document.querySelector("[data-ptp-pick]")?.removeAttribute("data-ptp-pick"));
    el.removeAttr("data-ptp-pick"); const m = findMoney(p.text);
    return { text: p.text, box: p.box, cents: m.length === 1 ? m[0]!.cents : null, currency: m[0]?.currency ?? null, selector: el.length === 1 ? selectorFor($, el) : null };
  }

  private async view(s: Session, note: string | null, read: boolean, pick?: Pick | null): Promise<View> {
    const { page } = s, shot = await takeShot(page), html = await page.content().catch(() => "");
    const at = await page.evaluate(() => ({ y: scrollY, h: document.documentElement.scrollHeight })).catch(() => ({ y: 0, h: VIEW.height }));
    const v: View = { url: page.url(), title: (await page.title().catch(() => "")).slice(0, 200), width: VIEW.width, height: VIEW.height, scrollY: at.y, pageHeight: at.h, shot, note, ended: null, ...(pick !== undefined ? { pick } : {}) };
    // The store said no. The operator is told, and nothing more is done on this page by anyone.
    const verdict = assessAccess({ status: s.status, headers: s.headers, html, finalUrl: page.url() });
    if (verdict.blocked) { v.ended = `store_refused:${verdict.reason}`; await this.end(v.ended); return v; }
    if (read) {
      const snap: PageSnapshot = await capture(page, page.url(), s.status || 200, s.headers, s.watch);
      v.result = extractFromPage(snap, { adapter: s.adapter, variantKey: s.variantKey }); v.snapshot = packSnapshot(snap);
    }
    return v;
  }

  async close(id: string) { if (this.s?.id === id) await this.end("closed"); }
  private finish() { const s = this.s; if (!s) return; clearTimeout(s.timer); clearTimeout(s.idle); s.release(); }
  async end(reason: string) { const s = this.s; if (!s) return; s.ended = reason; this.finish(); this.s = null; await s.ctx.close().catch(() => {}); await s.browser.close().catch(() => {}); this.pool.closeScreen(); }
}

/** Runs inside the page: what is under the pointer. */
function describePoint([x, y]: readonly [number, number]) {
  const el = document.elementFromPoint(x, y) as HTMLElement | null, ctl = el?.closest<HTMLElement>("button,a,input,select,textarea,[role=button],label");
  return { frame: el?.tagName === "IFRAME" || el?.tagName === "FRAME", field: !!ctl && (/^(TEXTAREA)$/.test(ctl.tagName) || ctl.tagName === "INPUT" && !["radio", "checkbox", "button"].includes((ctl as HTMLInputElement).type)), label: `${ctl?.innerText ?? ""} ${ctl?.getAttribute("aria-label") ?? ""} ${(ctl as HTMLInputElement | null)?.value ?? ""}`.slice(0, 200) };
}
/** Runs inside the page: finds the whole price around a point and marks it for a moment. It names no inner functions, because some build tools add a helper to those that the page doesn't have. */
function markPrice([x, y]: readonly [number, number]) {
  let el = document.elementFromPoint(x, y) as HTMLElement | null, text = "";
  for (let i = 0; el && i < 6; i++, el = el.parentElement) { text = (el.innerText ?? "").replace(/\s+/g, " ").trim(); if (/([$]|AUD)\s?\d/.test(text)) break; }
  if (!el || !/([$]|AUD)\s?\d/.test(text) || text.length > 60) return null;
  el.setAttribute("data-ptp-pick", "1"); const b = el.getBoundingClientRect();
  return { text, box: { x: b.x, y: b.y, width: b.width, height: b.height } };
}
