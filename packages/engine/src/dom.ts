import type { CheerioAPI, Cheerio } from "cheerio";
import type { AnyNode, Element } from "domhandler";
import { classifyAttributes, classifyContext } from "./classify";
import { findMoney } from "./money";
import type { PriceCandidate, RenderedPrice, StockStatus } from "./types";

const attrsOf = (el: Cheerio<AnyNode>) =>
  ["class", "id", "data-testid", "data-test", "data-automation-id", "itemprop"].map((a) => el.attr(a) ?? "").join(" ");

export interface DomData { candidates: PriceCandidate[]; stock: StockStatus; heading: string | null; hasBuyButton: boolean; sells: boolean }

/** Removes parts that are never the product offer and fixes "$1,299<sup>00</sup>". */
export function prepareDom($: CheerioAPI): void {
  $("script,style,noscript,template,svg,iframe,nav,footer,header nav,dialog").remove();
  $('[hidden],[style*="display:none"],[style*="display: none"]').remove();
  joinCents($);
}
export function joinCents($: CheerioAPI): void {
  $("sup").each((_, el) => {
    const e = $(el), t = e.text().trim();
    if (/^\d{2}$/.test(t)) e.replaceWith(`.${t}`);
  });
}

function around(el: Cheerio<AnyNode>, $: CheerioAPI): { before: string; after: string } {
  let before = "", after = "", node = el;
  for (let i = 0; i < 3 && (before.trim().length < 30 || after.trim().length < 15); i++) {
    const parent = node.parent();
    if (!parent.length || parent.is("body,main,h1")) break;
    let seen = false, b = "", a = "";
    parent.contents().each((_, c) => {
      if (c === node[0]) { seen = true; return; }
      const t = $(c).text();
      if (seen) a += ` ${t}`; else b += ` ${t}`;
    });
    before = `${b.slice(-160)} ${before}`; after = `${after} ${a.slice(0, 80)}`;
    node = parent;
  }
  return { before, after };
}

export function readDom($: CheerioAPI): DomData {
  const h1 = $("h1").first();
  const heading = h1.text().replace(/\s+/g, " ").trim() || null;
  // Grow outward from the heading until the area holds a usable price.
  let scope: Cheerio<AnyNode> = h1.length ? h1 : $("main").first();
  if (!scope.length) scope = $("body");
  for (let i = 0; i < 9 && scope.length; i++) {
    if (collect(scope, $).some((c) => ["current", "sale", "unknown"].includes(c.kind))) break;
    const up = scope.parent();
    if (!up.length || up.is("html")) break;
    scope = up;
  }
  const all = collect(scope, $);
  const text = scope.find("*").addBack().contents().filter((_, n) => n.type === "text").toArray().map((n) => $(n).text()).join(" ").replace(/\s+/g, " ").slice(0, 20_000);
  const buttons = (box: typeof scope) => box.find('button,input[type="submit"],a[role="button"],a.button').filter((_, el) =>
    /add to (cart|bag|trolley|basket)|buy now|pre-?order/i.test($(el).text() + ($(el).attr("value") ?? "") + ($(el).attr("aria-label") ?? "")));
  const usable = (b: typeof scope) => b.filter((_, el) => $(el).attr("disabled") === undefined && $(el).attr("aria-disabled") !== "true");
  const buy = buttons(scope), enabled = usable(buy);
  // The button can sit outside the part that holds the price. One or two nearby belong to this product; more are a list of others.
  let near = scope; while (!buttons(near).length && near.parent().length && !near.parent().is("html")) near = near.parent();
  const sells = usable(buttons(near)).length > 0 && buttons(near).length <= 2;
  let stock: StockStatus = "unknown";
  if (/\b(sold out|out of stock|currently unavailable|no longer available|temporarily unavailable|notify me when)\b/i.test(text) && !enabled.length) stock = "out_of_stock";
  else if (enabled.length) stock = /pre-?order/i.test(enabled.first().text()) ? "preorder" : "in_stock";
  return { candidates: all, stock, heading, hasBuyButton: buy.length > 0, sells };
}

function collect(scope: Cheerio<AnyNode>, $: CheerioAPI): PriceCandidate[] {
  const out: PriceCandidate[] = [];
  const els = [scope, ...scope.find("*").toArray().map((e) => $(e))].slice(0, 6000);
  for (const el of els) {
    if (!el[0] || el[0].type !== "tag") continue;
    const text = el.text();
    if (text.length > 400 || !/[$£€¥]|AUD|USD/.test(text)) continue;
    const found = findMoney(text);
    if (!found.length) continue;
    // Use the smallest element that holds each amount, so nothing is read twice.
    const childHits = el.children().toArray().flatMap((c) => findMoney($(c).text()).map((m) => m.cents));
    for (const m of found) {
      const i = childHits.indexOf(m.cents);
      if (i >= 0) { childHits.splice(i, 1); continue; }
      const ctx = around(el, $);
      const before = `${ctx.before} ${text.slice(0, m.index)}`, after = `${text.slice(m.index + m.raw.length)} ${ctx.after}`;
      const chain = [el, ...el.parents().toArray().slice(0, 6).map((p) => $(p))];
      let kind = classifyContext(before, after);
      if (chain.some((c) => classifyAttributes(attrsOf(c)) === "related")) kind = "related";
      else if (el.closest("s,del,strike").length) kind = "original";
      else if (kind === "unknown") {
        for (const c of chain.slice(0, 4)) { const k = classifyAttributes(attrsOf(c)); if (k !== "unknown") { kind = k; break; } }
      }
      const tag = (el[0] as Element).tagName;
      const cls = (el.attr("class") ?? "").split(/\s+/)[0];
      out.push({ amountCents: m.cents, currency: m.currency, kind, source: "dom", evidence: `${tag}${cls ? `.${cls}` : ""} "${m.raw.trim()}"`.slice(0, 120) });
    }
  }
  return out;
}

/** Turns measured, on-screen prices into candidates. The most prominent one near the heading leads. */
export function readRendered(items: RenderedPrice[]): PriceCandidate[] {
  const out: (PriceCandidate & { size: number })[] = [];
  for (const r of items) {
    const money = findMoney(r.text);
    if (money.length !== 1) continue;
    const m = money[0]!;
    const at = r.context.indexOf(r.text);
    const kind = r.struck ? "original" : classifyContext(at >= 0 ? r.context.slice(0, at) : "", at >= 0 ? r.context.slice(at + r.text.length) : "");
    out.push({ amountCents: m.cents, currency: m.currency, kind, source: "rendered", evidence: `on screen ${Math.round(r.fontSize)}px "${m.raw}"`, size: r.nearHeading ? r.fontSize : 0 });
  }
  const top = Math.max(0, ...out.filter((c) => ["unknown", "sale", "current"].includes(c.kind)).map((c) => c.size));
  return out.map(({ size, ...c }) => ({ ...c, kind: c.kind === "unknown" && top > 0 && size === top ? "current" : c.kind }));
}
