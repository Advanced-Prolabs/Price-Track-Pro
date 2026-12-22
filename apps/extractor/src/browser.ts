import { chromium, type Browser } from "playwright";
import type { PageSnapshot, RenderedPrice } from "@ptp/engine";
import { FetchError } from "./fetch";

export interface RenderOptions { proxy: string; userAgent: string; timeoutMs?: number; allowNavigation: (url: string) => Promise<boolean> }

/** Keeps one Chromium process, replaces it regularly, and gives every page a new, empty profile. */
export class BrowserPool {
  private browser: Promise<Browser> | null = null;
  private uses = 0;
  private active = 0;
  private waiting: (() => void)[] = [];
  constructor(private max = 2, private recycleAfter = 50, private sandbox = true) {}

  private async get(): Promise<Browser> {
    if (this.browser && this.uses >= this.recycleAfter && this.active <= 1) { const old = this.browser; this.browser = null; this.uses = 0; void old.then((b) => b.close()).catch(() => {}); }
    this.browser ??= chromium.launch({
      headless: true, chromiumSandbox: this.sandbox,
      // Loopback goes through the proxy as well, where it is refused. WebRTC may not go around it.
      args: ["--proxy-bypass-list=<-loopback>", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--disable-quic", "--disable-background-networking", "--disable-dev-shm-usage"],
      proxy: { server: "http://per-context" },
    }).then((b) => { b.on("disconnected", () => { this.browser = null; this.uses = 0; }); return b; }).catch((e) => { this.browser = null; throw e; });
    this.uses++;
    return this.browser;
  }
  async close() { const b = this.browser; this.browser = null; await b?.then((x) => x.close()).catch(() => {}); }

  async render(url: string, o: RenderOptions): Promise<PageSnapshot> {
    if (this.active >= this.max) await new Promise<void>((r) => this.waiting.push(r));
    this.active++;
    try { return await this.run(url, o); } finally { this.active--; this.waiting.shift()?.(); }
  }

  private async run(url: string, o: RenderOptions): Promise<PageSnapshot> {
    const timeout = o.timeoutMs ?? 30_000;
    let browser: Browser;
    try { browser = await this.get(); } catch (e) { throw Object.assign(new Error(`browser did not start: ${(e as Error).message.slice(0, 200)}`), { crash: true }); }
    const ctx = await browser.newContext({
      proxy: { server: o.proxy }, userAgent: o.userAgent, locale: "en-AU", timezoneId: "Australia/Sydney", viewport: { width: 1366, height: 900 },
      serviceWorkers: "block", acceptDownloads: false, permissions: [],
    });
    let hard: NodeJS.Timeout | undefined;
    try {
      const page = await ctx.newPage();
      const networkJson: PageSnapshot["networkJson"] = [];
      const pending = new Set<Promise<void>>();
      let blockedNav: string | null = null;
      page.on("dialog", (d) => void d.dismiss().catch(() => {}));
      page.on("popup", (p) => void p.close().catch(() => {}));
      await page.route("**/*", async (route) => {
        const req = route.request();
        if (["image", "media", "font"].includes(req.resourceType())) return route.abort();
        if (req.isNavigationRequest() && req.frame() === page.mainFrame() && !(await o.allowNavigation(req.url()))) { blockedNav = req.url(); return route.abort(); }
        return route.continue();
      });
      page.on("response", (r) => {
        if (networkJson.length >= 30 || !["fetch", "xhr"].includes(r.request().resourceType()) || !/json/.test(r.headers()["content-type"] ?? "")) return;
        if (Number(r.headers()["content-length"] ?? 0) > 2_000_000) return;
        const p = r.text().then((t) => { if (t.length < 2_000_000) networkJson.push({ url: r.url(), body: JSON.parse(t) }); }).catch(() => {}).finally(() => pending.delete(p));
        pending.add(p);
      });
      const work = (async () => {
        const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout }).catch((e: Error) => {
          if (blockedNav) throw new FetchError("unsafe_url", "redirect was not allowed");
          throw new FetchError(/timeout/i.test(e.message) ? "timeout" : "network_error", e.message.split("\n")[0]!.slice(0, 200));
        });
        const status = res?.status() ?? 0;
        if (status < 400) {
          await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
          await page.waitForFunction(() => /(\$|AUD)\s?\d/.test((document.querySelector("main") ?? document.body)?.innerText ?? ""), null, { timeout: 5000 }).catch(() => {});
          await page.evaluate(() => window.scrollTo(0, 600)).catch(() => {});
          await page.waitForTimeout(300);
        }
        await Promise.race([Promise.all(pending), new Promise((r) => setTimeout(r, 1000))]);
        const rendered = status < 400 ? await page.evaluate(measurePrices).catch(() => []) : [];
        return { url, finalUrl: page.url(), status, headers: res?.headers() ?? {}, html: (await page.content()).slice(0, 8_000_000), networkJson, rendered, method: "browser" as const };
      })();
      const guard = new Promise<never>((_, rej) => { hard = setTimeout(() => rej(new FetchError("timeout", "page never settled")), timeout + 20_000); });
      return await Promise.race([work, guard]);
    } catch (e) {
      if (!(e instanceof FetchError) && /crash|closed|disconnected/i.test((e as Error).message)) throw Object.assign(new Error("browser stopped"), { crash: true });
      throw e;
    } finally { clearTimeout(hard); await ctx.close().catch(() => {}); }
  }
}

/** Runs inside the page. Measures the text a shopper can see; changes nothing. */
function measurePrices(): RenderedPrice[] {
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
