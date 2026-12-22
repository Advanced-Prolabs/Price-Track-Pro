import type { Page } from "playwright";
import { looksLikeChallenge } from "@ptp/engine";

export interface Readiness { outcome: "ready" | "price_unstable" | "no_price_seen" | "no_product_seen" | "challenge"; ms: number; signals: string[] }
interface Look { state: string; heading: string; prices: string; own: string; data: boolean; title: string; text: string }

/**
 * Waits for the product, not for the network. A page is ready when its heading and a price are on screen, the price
 * has stopped changing, and no request that could still change it is open. Analytics and adverts are never waited for.
 */
export async function waitForProduct(page: Page, o: { selector: string | null; settleMs: number; timeoutMs: number }, openRequests: () => number): Promise<Readiness> {
  const start = Date.now(), end = start + o.timeoutMs;
  let last = "", since = Date.now(), changes = 0, scrolled = false, seen: Look | null = null;
  const done = (outcome: Readiness["outcome"]): Readiness => ({ outcome, ms: Date.now() - start, signals: seen ? [seen.state !== "loading" && "page built", seen.heading && "product heading", seen.data && "product data", seen.own && "saved price location", seen.prices && "visible price", changes > 1 && `price changed ${changes - 1} times while loading`].filter((x): x is string => !!x) : [] });
  while (Date.now() < end) {
    const look = await page.evaluate(lookAtPage, o.selector).catch(() => null); // A redirect can interrupt a look.
    if (look) {
      seen = look;
      if (looksLikeChallenge(look.title, look.text)) return done("challenge");
      const now = `${look.own}|${look.prices}`;
      if (now !== last) { last = now; since = Date.now(); if (look.prices || look.own) changes++; }
      const priced = o.selector ? !!look.own || (!!look.prices && Date.now() - start > o.timeoutMs / 2) : !!look.prices;
      if (look.state !== "loading" && look.heading && priced && Date.now() - since >= o.settleMs && (openRequests() === 0 || Date.now() - since >= Math.max(3000, o.settleMs))) return done("ready");
      // Some shops load the price area only once it is scrolled into view.
      if (!scrolled && !priced && Date.now() - start > 1500) { scrolled = true; await page.evaluate(() => { window.scrollTo(0, 700); setTimeout(() => window.scrollTo(0, 0), 250); }).catch(() => {}); }
    }
    await page.waitForTimeout(120);
  }
  return done(!seen?.heading ? "no_product_seen" : last.length > 1 ? "price_unstable" : "no_price_seen");
}

/** Runs inside the page and only reads. */
function lookAtPage(selector: string | null): Look {
  const h1 = [...document.querySelectorAll<HTMLElement>("h1")].find((h) => h.innerText.trim()), top = h1 ? h1.getBoundingClientRect().top + scrollY : 0, prices: string[] = [];
  const walk = document.createTreeWalker(document.querySelector("main") ?? document.body ?? document.documentElement, NodeFilter.SHOW_TEXT);
  for (let n = 0; walk.nextNode() && n < 20_000 && prices.length < 12; n++) {
    const t = walk.currentNode.textContent ?? ""; if (!/[$]|AUD/.test(t)) continue;
    let el = walk.currentNode.parentElement; for (let i = 0; i < 3 && el && !/\d/.test(el.innerText ?? ""); i++) el = el.parentElement;
    const text = (el?.innerText ?? "").replace(/\s+/g, " ").trim(); if (!el || !/\d/.test(text) || text.length > 60) continue;
    const b = el.getBoundingClientRect(); if (b.width < 2 || b.height < 2 || Math.abs(b.top + scrollY - top) > 1200) continue;
    if (el.closest("header,footer,nav,aside,[class*=related i],[class*=recommend i],[class*=carousel i]")) continue;
    prices.push(text);
  }
  let own = ""; try { own = selector ? (document.querySelector<HTMLElement>(selector)?.innerText ?? "").trim() : ""; } catch { /* checked before it is saved */ }
  return { state: document.readyState, heading: (h1?.innerText ?? "").trim().slice(0, 200), prices: prices.join("~"), own: /\d/.test(own) ? own : "", title: document.title, text: (document.body?.innerText ?? "").slice(0, 1600), data: [...document.querySelectorAll('script[type*="ld+json"]')].some((s) => /"price"/.test(s.textContent ?? "")) };
}

/** Closes a cookie banner by declining or dismissing it. It never agrees to anything on anyone's behalf. */
export async function declineConsent(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const box = document.querySelectorAll<HTMLElement>('[role=dialog],dialog,[id*=cookie i],[class*=cookie i],[id*=consent i],[class*=consent i],[id*=onetrust i],[aria-label*=cookie i]');
    for (const b of box) {
      if (!/cookie|consent|privacy/i.test(b.innerText ?? "")) continue;
      for (const x of b.querySelectorAll<HTMLElement>("button,[role=button],a")) {
        const t = (x.innerText || x.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim(), r = x.getBoundingClientRect();
        if (r.width > 1 && r.height > 1 && /^(reject( all)?( cookies)?|decline( all)?( cookies)?|(use |accept |allow )?(only )?(strictly )?(necessary|essential)( cookies)?( only)?|continue without (accepting|agreeing)|no,? thanks)$/i.test(t)) { x.click(); return t; }
      }
    }
    return null;
  }).catch(() => null);
}
