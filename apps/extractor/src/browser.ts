import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { spawn, type ChildProcess } from "node:child_process";
import type { AdapterConfig, PageSnapshot, RenderedPrice } from "@ptp/engine";
import { assessAccess, DEFAULT_CONFIG } from "@ptp/engine";
import { failureOf, FetchError } from "./fetch";
import { acceptCookies, consentWall, lookAround, type CookieJar } from "./cookies";
import { waitForProduct, type Readiness } from "./ready";
import type { Recorder } from "./recorder";
import { treeUsage } from "./usage";

export interface RenderOptions { proxy: string; userAgent: string; timeoutMs?: number; allowNavigation: (url: string) => Promise<boolean>; config?: AdapterConfig; shot?: (p: PageSnapshot) => boolean; jar?: CookieJar; /** Another try after a page that didn't finish: allow it more time. */ patient?: boolean; /** Follows this visit for a diagnosis. */ record?: Recorder }
export interface Shot { data: string; width: number; height: number }
export interface Rendered { page: PageSnapshot; readiness: Readiness | null; browserMs: number; requests: number; bytes: number; shot: Shot | null; /** A cookie notice still covers the page. */ consentWall: boolean; /** The page is built by its own scripts. */ scripted: boolean }
export interface PoolOptions { max?: number; recycleAfter?: number; sandbox?: boolean; maxMb?: number; /** An installed browser to use instead of the one that comes with Playwright, such as msedge on Windows. */ channel?: string; /** For tests with a made-up certificate. No setting reaches this. */ extraArgs?: string[] }

export const VIEW = { width: 1366, height: 900 };
export const crashed = (message: string) => Object.assign(new Error(message), { crash: true });
export async function takeShot(page: Page): Promise<Shot | null> {
  // Chromium now and then refuses the first picture of a new window at once. A slow failure is not worth repeating.
  for (let i = 1; ; i++) {
    const started = Date.now();
    try { return { data: (await page.screenshot({ type: "jpeg", quality: 60, timeout: 8000 })).toString("base64"), ...(page.viewportSize() ?? VIEW) }; }
    catch (e) {
      console.error("no picture, try", i, (e as Error).message.split("\n").slice(0, 6).join(" | "));
      if (i === 3 || page.isClosed() || Date.now() - started > 3000) return null;
      await new Promise((r) => setTimeout(r, 300 * i));
    }
  }
}

/**
 * Keeps one hidden Chromium process, replaces it regularly or when it grows too large, and gives every page a new,
 * empty profile that is thrown away afterwards. A visible browser uses the same slots, so the limit covers both.
 */
export class BrowserPool {
  private browser: Promise<Browser> | null = null;
  private uses = 0;
  private active = 0;
  private waiting: (() => void)[] = [];
  private display: { proc: ChildProcess; name: string } | null = null;
  readonly max: number;
  private o: Required<Omit<PoolOptions, "channel">> & Pick<PoolOptions, "channel">;
  readonly stats = { launches: 0, crashes: 0, recycled: 0, pages: 0, failed: 0, busyMs: 0, failuresInARow: 0 };
  constructor(o: PoolOptions = {}) { this.o = { max: 2, recycleAfter: 50, sandbox: true, maxMb: 1400, extraArgs: [], ...o }; this.max = this.o.max; }
  get busy() { return this.active; }
  get queued() { return this.waiting.length; }

  /** Both kinds of browser start here, with the same protections. */
  async launch(headless: boolean): Promise<Browser> {
    try {
      const b = await chromium.launch({
        headless, chromiumSandbox: this.o.sandbox, channel: this.o.channel,
        // Loopback goes through the proxy as well, where it is refused. WebRTC may not go around it.
        args: ["--proxy-bypass-list=<-loopback>", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--disable-quic", "--disable-background-networking", "--disable-dev-shm-usage", "--js-flags=--max-old-space-size=512", ...this.o.extraArgs, ...(headless ? [] : [`--window-size=${VIEW.width},${VIEW.height + 90}`])],
        proxy: { server: "http://per-context" }, ...(headless || process.platform !== "linux" ? {} : { env: { ...process.env, DISPLAY: await this.screen() } as Record<string, string> }),
      });
      this.stats.launches++; this.stats.failuresInARow = 0; return b;
    } catch (e) { this.stats.failuresInARow++; throw crashed(`browser did not start: ${(e as Error).message.slice(0, 200)}`); }
  }
  /** A visible browser needs a screen. This one exists only in memory and nothing outside can connect to it. */
  private async screen(): Promise<string> {
    if (this.display && this.display.proc.exitCode === null) return this.display.name;
    const proc = spawn("Xvfb", ["-displayfd", "3", "-screen", "0", `${VIEW.width}x${VIEW.height + 90}x24`, "-nolisten", "tcp"], { stdio: ["ignore", "ignore", "ignore", "pipe"] });
    const name = await new Promise<string>((ok, no) => {
      const t = setTimeout(() => { proc.kill(); no(new Error("the virtual screen did not start")); }, 8000);
      proc.once("error", () => { clearTimeout(t); no(new Error("no virtual screen (Xvfb) on this machine")); }); proc.once("exit", () => { clearTimeout(t); no(new Error("the virtual screen stopped")); });
      (proc.stdio[3] as NodeJS.ReadableStream).once("data", (d: Buffer) => { clearTimeout(t); ok(`:${String(d).trim()}`); });
    });
    this.display = { proc, name }; return name;
  }
  closeScreen() { this.display?.proc.kill(); this.display = null; }

  private async get(): Promise<Browser> {
    if (this.browser && this.active <= 1 && (this.uses >= this.o.recycleAfter || (this.uses > 0 && this.uses % 5 === 0 && (treeUsage()?.mb ?? 0) > this.o.maxMb))) { const old = this.browser; this.browser = null; this.uses = 0; this.stats.recycled++; await old.then((b) => b.close()).catch(() => {}); }
    this.browser ??= this.launch(true).then((b) => { b.on("disconnected", () => { this.browser = null; this.uses = 0; }); return b; }).catch((e) => { this.browser = null; throw e; });
    this.uses++;
    return this.browser;
  }
  async close() { const b = this.browser; this.browser = null; await b?.then((x) => x.close()).catch(() => {}); this.closeScreen(); }

  /** Takes a slot. Without `wait`, a full pool answers null at once. */
  async acquire(wait = true): Promise<(() => void) | null> {
    if (this.active >= this.max) { if (!wait) return null; await new Promise<void>((r) => this.waiting.push(r)); } else this.active++;
    let held = true;
    // A waiting page takes this slot over directly, so nobody can slip in between.
    return () => { if (!held) return; held = false; const next = this.waiting.shift(); if (next) next(); else this.active--; };
  }
  newContext(browser: Browser, o: Pick<RenderOptions, "proxy" | "userAgent">, b = DEFAULT_CONFIG.browser): Promise<BrowserContext> {
    return browser.newContext({ proxy: { server: o.proxy }, userAgent: o.userAgent, locale: b.locale, timezoneId: b.timezone, viewport: { width: b.width, height: b.height }, serviceWorkers: "block", acceptDownloads: false, permissions: [] });
  }

  async render(url: string, o: RenderOptions): Promise<Rendered> {
    const release = (await this.acquire())!, t = Date.now();
    try { const r = await this.run(url, o); this.stats.pages++; return r; }
    catch (e) { this.stats.failed++; if ((e as { crash?: boolean }).crash) this.stats.crashes++; throw e; }
    finally { this.stats.busyMs += Date.now() - t; release(); }
  }

  private async run(url: string, o: RenderOptions): Promise<Rendered> {
    const timeout = o.timeoutMs ?? 30_000, cfg = o.config ?? DEFAULT_CONFIG, started = Date.now();
    // A visible window is opened for this page alone. Everything after this line is the same for both.
    const own = cfg.browser.visible ? await this.launch(false) : null;
    const ctx = await (own ? Promise.resolve(own) : this.get()).then((b) => this.newContext(b, o, cfg.browser)).catch((e) => { throw (e as { crash?: boolean }).crash ? e : crashed("browser stopped"); });
    let hard: NodeJS.Timeout | undefined;
    try {
      await o.jar?.fill(ctx, url);
      const page = await ctx.newPage(); await o.record?.attach(page);
      const watch = watchPage(page, o.allowNavigation, cfg.block);
      const work = (async (): Promise<Rendered> => {
        await watch.ready; await guardRedirects(page, o.allowNavigation, watch);
        const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout }).catch((e: Error) => {
          if (watch.refused()) throw new FetchError("unsafe_url", "redirect was not allowed");
          throw new FetchError(/timeout/i.test(e.message) ? "timeout" : failureOf(e.message), e.message.split("\n")[0]!.slice(0, 200));
        });
        const status = res?.status() ?? 0;
        let readiness: Readiness | null = null;
        // Asked before every click and movement. A page that refuses us, asks for a human check, or can't be read yet is left alone.
        const headers = res?.headers() ?? {}, refusal = async () => { const html = await page.content().catch(() => null); return html === null ? null : assessAccess({ status, headers, html, finalUrl: page.url() }); };
        const clear = async () => { const v = await refusal(); return !!v && !v.blocked; }, accept = async () => ((await clear()) ? acceptCookies(page) : null);
        const first = status < 400 ? await refusal() : null, stopped = !!first?.blocked;
        if (first?.reason === "challenge") readiness = { outcome: "challenge", ms: 0, signals: [] };
        if (status < 400 && !stopped) {
          // A banner can come late, and some shops show no price before it is answered. So it is looked for until the page is ready.
          let answered = await accept(), looking = true;
          const banner = (async () => { for (let i = 0; looking && !answered && i < 25; i++) { await page.waitForTimeout(400); answered = await accept(); } })().catch(() => {});
          await lookAround(page, clear); readiness = await waitForProduct(page, o.patient ? { ...cfg.ready, timeoutMs: Math.min(cfg.ready.timeoutMs * 2, 40_000) } : cfg.ready, watch.open); looking = false; await banner;
        }
        const wall = status < 400 && !!readiness && readiness.outcome !== "ready" && (await consentWall(page)), scripted = status < 400 && (await page.evaluate(() => document.scripts.length > 0 && (document.body?.innerText ?? "").trim().length < 400).catch(() => false));
        const snapshot = await capture(page, url, status, headers, watch);
        if (status < 400 && (await clear())) await o.jar?.keep(ctx, url);
        await o.record?.finish(page);
        return { page: snapshot, readiness, browserMs: Date.now() - started, requests: watch.count(), bytes: watch.bytes(), shot: o.shot?.(snapshot) ? await takeShot(page) : null, consentWall: wall, scripted };
      })();
      const crash = new Promise<never>((_, rej) => page.on("crash", () => rej(crashed("the page crashed the browser"))));
      const guard = new Promise<never>((_, rej) => { hard = setTimeout(() => rej(new FetchError("timeout", "page never settled")), timeout + 30_000); });
      work.catch(() => {});
      return await Promise.race([work, guard, crash]);
    } catch (e) {
      if (!(e instanceof FetchError) && /crash|closed|disconnected/i.test((e as Error).message)) throw crashed("browser stopped");
      throw e;
    } finally { clearTimeout(hard); await ctx.close().catch(() => {}); await own?.close().catch(() => {}); }
  }
}

/** Playwright does not report a redirect until it has been followed, so the rules are checked on the answer itself. */
export async function guardRedirects(page: Page, allow: (url: string) => Promise<boolean>, watch: Watch): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  cdp.on("Fetch.requestPaused", async (e) => {
    const to = e.responseHeaders?.find((h) => h.name.toLowerCase() === "location")?.value, moved = [301, 302, 303, 307, 308].includes(e.responseStatusCode ?? 0);
    let ok = true; if (moved && to) { try { ok = await allow(new URL(to, e.request.url).href); } catch { ok = false; } }
    if (!ok) watch.refuse(to!);
    await (ok ? cdp.send("Fetch.continueRequest", { requestId: e.requestId }) : cdp.send("Fetch.failRequest", { requestId: e.requestId, errorReason: "BlockedByClient" })).catch(() => {});
  });
  await cdp.send("Fetch.enable", { patterns: [{ resourceType: "Document", requestStage: "Response" }] });
}

export interface Watch { ready: Promise<void>; json: PageSnapshot["networkJson"]; settle: () => Promise<void>; open: () => number; count: () => number; bytes: () => number; refused: () => string | null; refuse: (url: string) => void }
/** Follows what a page asks for: refuses navigation the rules forbid, and keeps the JSON it loads. */
export function watchPage(page: Page, allow: (url: string) => Promise<boolean>, block: readonly string[]): Watch {
  const json: PageSnapshot["networkJson"] = [], pending = new Set<Promise<void>>(), open = new Map<object, number>();
  let refused: string | null = null, count = 0, bytes = 0;
  page.on("dialog", (d) => void d.dismiss().catch(() => {}));
  page.on("popup", (p) => void p.close().catch(() => {}));
  const site = (u: string) => { try { return new URL(u).hostname.split(".").slice(-3).join("."); } catch { return ""; } };
  const ready = Promise.resolve(page.route("**/*", async (route) => {
    const req = route.request();
    if (block.includes(req.resourceType())) return route.abort().catch(() => {});
    if (req.isNavigationRequest() && req.frame() === page.mainFrame() && !(await allow(req.url()))) { refused = req.url(); return route.abort().catch(() => {}); }
    count++;
    // Only the store's own data requests can still change the price. Trackers are not waited for.
    if (["fetch", "xhr"].includes(req.resourceType()) && site(req.url()) === site(page.url())) open.set(req, Date.now());
    return route.continue().catch(() => {});
  })).then(() => {});
  page.on("requestfailed", (r) => open.delete(r));
  page.on("requestfinished", (r) => { open.delete(r); void r.sizes().then((s) => { bytes += s.responseBodySize + s.responseHeadersSize; }).catch(() => {}); });
  page.on("response", (r) => {
    if (json.length >= 30 || !["fetch", "xhr"].includes(r.request().resourceType()) || !/json/.test(r.headers()["content-type"] ?? "")) return;
    if (Number(r.headers()["content-length"] ?? 0) > 2_000_000) return;
    const p = r.text().then((t) => { if (t.length < 2_000_000) json.push({ url: r.url(), body: JSON.parse(t) }); }).catch(() => {}).finally(() => pending.delete(p));
    pending.add(p);
  });
  return {
    ready, json, refused: () => refused, refuse: (u) => { refused = u; }, count: () => count, bytes: () => bytes,
    open: () => [...open.values()].filter((t) => Date.now() - t < 5000).length,
    settle: async () => { await Promise.race([Promise.all(pending), new Promise((r) => setTimeout(r, 1000))]); },
  };
}
export async function capture(page: Page, url: string, status: number, headers: Record<string, string>, watch: Watch): Promise<PageSnapshot> {
  await watch.settle();
  const rendered = status < 400 ? await page.evaluate(measurePrices).catch(() => []) : [];
  return { url, finalUrl: page.url(), status, headers, html: (await page.content()).slice(0, 8_000_000), networkJson: watch.json.slice(), rendered, method: "browser" };
}

/** Runs inside the page. Measures the text a shopper can see; changes nothing. */
export function measurePrices(): RenderedPrice[] {
  const out: RenderedPrice[] = [];
  const h1 = document.querySelector("h1")?.getBoundingClientRect();
  const walker = document.createTreeWalker(document.querySelector("main") ?? document.body, NodeFilter.SHOW_TEXT);
  const seen = new Set<Element>();
  while (walker.nextNode() && out.length < 60) {
    if (!/[$]|AUD/.test(walker.currentNode.textContent ?? "")) continue;
    let el = walker.currentNode.parentElement;
    for (let i = 0; i < 3 && el && !/\d/.test(el.innerText ?? ""); i++) el = el.parentElement;
    if (!el || seen.has(el)) continue;
    seen.add(el);
    const box = el.getBoundingClientRect(), css = getComputedStyle(el), text = (el.innerText ?? "").replace(/\s+/g, " ").trim();
    if (!text || text.length > 60 || box.width < 2 || box.height < 2 || css.visibility === "hidden" || Number(css.opacity) === 0) continue;
    if (el.closest("header,footer,nav,aside,[class*=related i],[class*=recommend i],[class*=carousel i]")) continue;
    let struck = false;
    for (let p: Element | null = el, i = 0; p && i < 4; p = p.parentElement, i++) if (getComputedStyle(p).textDecorationLine.includes("line-through")) struck = true;
    let ctx = el.parentElement;
    for (let i = 0; i < 2 && ctx && (ctx.innerText ?? "").length < text.length + 12; i++) ctx = ctx.parentElement;
    const top = box.top + scrollY;
    out.push({ text, context: (ctx?.innerText ?? text).replace(/\s+/g, " ").slice(0, 220), fontSize: Math.max(...[el, ...el.querySelectorAll("*")].map((e) => parseFloat(getComputedStyle(e).fontSize) || 0)), top, struck, nearHeading: h1 ? Math.abs(top - (h1.top + scrollY)) < 900 : top < 1200 });
  }
  return out;
}
