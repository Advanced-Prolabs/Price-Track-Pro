import type { BrowserContext, Page } from "playwright";

type Cookie = Awaited<ReturnType<BrowserContext["cookies"]>>[number];
/** Set by services that decide whether a visitor is a robot. Each visit earns its own, so none is carried over. */
const BOT_CHECK = /^(cf_|__cf|_abck$|ak_|bm_|datadome$|incap_|visid_incap|nlbi_|reese84$|_px|aws-waf)/i;

/**
 * Remembers what each store set for an anonymous visitor, such as an answered cookie banner or a chosen region, so the
 * next visit continues from there. Kept in memory only, for a day at most, and never tied to a customer: nobody signs in here.
 */
export class CookieJar {
  private stores = new Map<string, { until: number; cookies: Cookie[] }>();
  constructor(private hours = 24, private max = 500) {}
  private key = (url: string) => new URL(url).hostname.replace(/^www\./, "");
  get size() { return this.stores.size; }
  async fill(ctx: BrowserContext, url: string): Promise<number> {
    const s = this.stores.get(this.key(url)); if (!s) return 0;
    if (s.until < Date.now()) { this.stores.delete(this.key(url)); return 0; }
    await ctx.addCookies(s.cookies).catch(() => {}); return s.cookies.length;
  }
  async keep(ctx: BrowserContext, url: string): Promise<void> {
    const k = this.key(url), cookies = (await ctx.cookies().catch(() => [])).filter((c) => !BOT_CHECK.test(c.name)).slice(0, 80); if (!cookies.length) return;
    // The day is counted from the first visit, so nothing lives on by being used.
    const until = this.stores.get(k)?.until ?? Date.now() + this.hours * 3_600_000;
    this.stores.delete(k); this.stores.set(k, { until, cookies }); if (this.stores.size > this.max) this.stores.delete(this.stores.keys().next().value!);
  }
  forget(url: string) { this.stores.delete(this.key(url)); }
}

/** Accepts the store's cookie banner, wherever it is drawn. If there is nothing to accept, it closes the banner. */
export async function acceptCookies(page: Page): Promise<string | null> {
  for (const f of page.frames().slice(0, 12)) { const said = await f.evaluate(pressAccept).catch(() => null); if (said) return said; }
  return null;
}
/** Runs inside the page. It names no inner functions, because some build tools add a helper to those that the page doesn't have. */
function pressAccept(): string | null {
  const roots: (Document | ShadowRoot)[] = [document], hosts = "#usercentrics-root,#cmpwrapper,[id*=cookie i],[id*=consent i],[class*=cookie i],[class*=consent i]"; for (const h of document.querySelectorAll(hosts)) if (h.shadowRoot) roots.push(h.shadowRoot);
  const framed = window !== window.top && /cookie|consent|privacy/i.test(`${location.href} ${document.title}`);
  for (const want of [/^(yes,? )?(i )?(accept|allow|agree( to)?)( (and|&) (continue|close|proceed))?( all)?( (the )?(cookies|optional cookies))?( (and|&) (continue|close|proceed))?$/i, /^(ok(ay)?|got it|i understand|understood|continue|close|dismiss|no,? thanks|reject( all)?( cookies)?|decline( all)?( cookies)?)[.!]?$/i])
    for (const root of roots) for (const box of framed || root !== document ? [root] : root.querySelectorAll<HTMLElement>("[role=dialog],[role=alertdialog],dialog,[role=region][aria-label*=cookie i],[id*=cookie i],[class*=cookie i],[id*=consent i],[class*=consent i],[id*=onetrust i],[aria-label*=cookie i],[id*=gdpr i],[class*=gdpr i]")) {
      if (!framed && !/cookie|consent|privacy/i.test((box as HTMLElement).innerText ?? box.textContent ?? "")) continue;
      for (const x of box.querySelectorAll<HTMLElement>("button,[role=button],a,input[type=button],input[type=submit]")) {
        const t = (x.innerText || (x as HTMLInputElement).value || x.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim(), r = x.getBoundingClientRect();
        if (r.width > 1 && r.height > 1 && want.test(t) && !(x instanceof HTMLAnchorElement && x.pathname !== location.pathname)) { x.click(); return t; }
      }
    }
  return null;
}

/** Whether a cookie notice that couldn't be answered still covers the middle of the page. */
export const consentWall = (page: Page): Promise<boolean> => page.evaluate(() => {
  for (let e: Element | null = document.elementFromPoint(innerWidth / 2, innerHeight / 2); e && e !== document.body; e = e.parentElement) {
    const r = e.getBoundingClientRect(), fixed = getComputedStyle(e).position === "fixed" || e.tagName === "DIALOG" || e.getAttribute("role") === "dialog";
    if (fixed && r.width > innerWidth * 0.25 && r.height > innerHeight * 0.2) return e.tagName === "IFRAME" ? /consent|cookie|privacy/i.test(`${(e as HTMLIFrameElement).src} ${e.id}`) : /cookies?\b|consent/i.test((e as HTMLElement).innerText ?? "");
  }
  return false;
}).catch(() => false);

/**
 * Reads down the page the way a shopper does: the pointer goes to the product's name, the wheel moves down and back up.
 * Many shops load prices, options and pictures only then. This makes pages load. It doesn't hide what we are: the
 * browser gives our own name, and a store's refusal still ends the visit. `clear` is asked before every movement: a page
 * that asks for a human check is never touched.
 */
export async function lookAround(page: Page, clear: () => Promise<boolean>): Promise<void> {
  try {
    const h = await page.locator("h1").first().boundingBox({ timeout: 1500 }).catch(() => null);
    if (!(await clear())) return;
    if (h) await page.mouse.move(Math.min(h.x + h.width / 2, 1200), Math.max(5, Math.min(h.y + h.height / 2, 850)), { steps: 12 }); else await page.mouse.move(640, 420, { steps: 12 });
    for (let i = 0; i < 3; i++) { if (!(await clear())) return; await page.mouse.wheel(0, 450); await page.waitForTimeout(150); }
    if (!(await clear())) return;
    await page.mouse.wheel(0, -1350); await page.waitForTimeout(150);
    await page.evaluate(() => window.scrollTo(0, 0));
  } catch { /* A page that moves on while we look is read as it is. */ }
}
