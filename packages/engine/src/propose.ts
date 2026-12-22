import * as cheerio from "cheerio";
import type { AnyNode } from "domhandler";
import { DEFAULT_CONFIG, safeSelector, type AdapterConfig, type ConfigKind } from "./config";
import { joinCents } from "./dom";
import { embeddedJson } from "./embedded";
import { labelOf } from "./extract";
import { findMoney, parsePriceValue } from "./money";
import { classifyAttributes } from "./classify";
import { stableName } from "./structure";
import type { ExtractionResult, PageSnapshot } from "./types";

type Api = cheerio.CheerioAPI;
type El = cheerio.Cheerio<AnyNode>;

/** Names for one element, most dependable first, using only names a person would have chosen. */
function namesFor(el: El): string[] {
  const n = el[0]; if (!n || n.type !== "tag") return [];
  const out: string[] = [], tag = n.tagName;
  for (const a of ["itemprop", "data-testid", "data-test", "data-test-id", "data-automation-id", "data-qa", "data-role", "data-price-type"]) { const v = el.attr(a); if (v && /^[A-Za-z][\w-]{1,60}$/.test(v) && !/\d{3,}/.test(v)) out.push(`[${a}="${v}"]`); }
  const id = el.attr("id"); if (id && stableName(id)) out.push(`#${id}`);
  const cls = (el.attr("class") ?? "").split(/\s+/).filter(stableName);
  // Classes that describe layout change often. One that speaks of price is the best name there is.
  const good = [...cls.filter((c) => /price|amount|cost/i.test(c)), ...cls.filter((c) => !/price|amount|cost/i.test(c) && !/^(d|p|m|w|h|text|font|flex|grid|col|row|bg|mt|mb|pt|pb|is|has)-?/.test(c))];
  if (good[0]) out.push(`${tag}.${good[0]}`); if (good[1]) out.push(`${tag}.${good[0]}.${good[1]}`);
  if (tag.includes("-")) out.push(tag);
  return out;
}
/** A selector that finds exactly this element on the page, or null when nothing dependable does. */
export function selectorFor($: Api, el: El): string | null {
  const own = namesFor(el), only = (css: string) => safeSelector(css) && $(css).length === 1 && $(css)[0] === el[0];
  for (const s of own) if (only(s)) return s;
  const tag = el[0]?.type === "tag" ? el[0].tagName : null; if (!tag) return null;
  for (const p of el.parents().toArray().slice(0, 6)) for (const up of namesFor($(p))) for (const s of [...own, tag]) if (only(`${up} ${s}`)) return `${up} ${s}`;
  return null;
}

/** The smallest elements whose whole text is one amount, equal to `cents`. */
function elementsShowing($: Api, cents: number): El[] {
  const out: El[] = [];
  $("body *").each((_, n) => {
    if (n.type !== "tag" || /^(script|style|noscript|template)$/.test(n.tagName)) return;
    const el = $(n), raw = el.attr("content") ?? el.text(); if (raw.length > 40) return;
    const m = findMoney(raw), v = m.length === 1 && raw.replace(m[0]!.raw, "").trim().length < 12 ? m[0]!.cents : el.attr("itemprop") === "price" ? parsePriceValue(raw) : null;
    if (v !== cents || el.children().toArray().some((c) => findMoney($(c).text())[0]?.cents === cents)) return;
    if ([el, ...el.parents().toArray().slice(0, 6).map((p) => $(p))].some((x) => ["related", "instalment", "delivery"].includes(classifyAttributes(`${x.attr("class") ?? ""} ${x.attr("id") ?? ""}`)))) return;
    out.push(el);
  });
  return out;
}

const PRICE_KEY = /price|amount|cost|sell|now/i, NOT_PRICE = /was|rrp|list|old|compare|save|saving|delivery|shipping|from|min|max|week|month|instal|member/i;
function pathsTo(body: unknown, cents: number): { path: string; unit: "dollars" | "cents" }[] {
  const out: { path: string; unit: "dollars" | "cents" }[] = [], stack: [unknown, string, number][] = [[body, "", 0]]; let seen = 0;
  while (stack.length && seen++ < 20_000 && out.length < 3) {
    const [v, p, d] = stack.pop()!;
    // Lists are skipped: a position in a list is not a dependable address.
    if (typeof v !== "object" || v === null || Array.isArray(v) || d > 10) continue;
    for (const [k, x] of Object.entries(v)) {
      if (!/^[\w$-]+$/.test(k)) continue; const path = p ? `${p}.${k}` : k;
      if (typeof x === "object") stack.push([x, path, d + 1]);
      else if (PRICE_KEY.test(k) && !NOT_PRICE.test(path)) { if (typeof x === "number" && Number.isInteger(x) && x === cents) out.push({ path, unit: "cents" }); else if (parsePriceValue(x) === cents) out.push({ path, unit: "dollars" }); }
    }
  }
  return out;
}

export interface Proposal { config: AdapterConfig; basis: string[]; priceCents: number | null }
/**
 * Suggests how to read a store from one page whose price is already known: confirmed by agreeing signals, or by a
 * person. It is only a suggestion. It is tested on other products and approved by a person before it is used.
 */
export function proposeConfig(page: PageSnapshot, r: ExtractionResult, o: { staticEnough: boolean; readyMs?: number | null; knownCents?: number | null; picked?: string | null }): Proposal {
  const c = structuredClone(DEFAULT_CONFIG), basis: string[] = [];
  const price = o.knownCents ?? (r.status === "confirmed" ? r.amountCents : null);
  c.method = o.staticEnough ? "static" : page.method === "browser" ? "browser" : "auto";
  basis.push(o.staticEnough ? "the page source alone gives a confirmed price" : "the page has to be opened in a browser");
  const seg = new URL(page.finalUrl).pathname.split("/").filter(Boolean);
  if (seg.length >= 2 && /^(products?|p|item|shop|buy|dp)$/i.test(seg[0]!)) { c.productPaths = [`/${seg[0]}/${seg.slice(1).map(() => "*").join("/")}`]; basis.push(`product pages start with /${seg[0]}/`); }
  if (new URL(page.finalUrl).searchParams.has("variant") || r.variants.length > 1 && /\/products\//.test(page.finalUrl)) c.variantParam = "variant";
  if (r.currency) c.currency = r.currency;
  if (price !== null) {
    const $ = cheerio.load(page.html); joinCents($);
    const add = (kind: ConfigKind, cents: number) => { for (const el of elementsShowing($, cents)) { const css = selectorFor($, el); if (css) { c.selectors.push({ kind, css }); basis.push(`${kind === "original" ? "old price" : "price"} found at ${css}`); return; } } };
    if (o.picked && safeSelector(o.picked)) { c.selectors.push({ kind: "current", css: o.picked }); basis.push(`a person pointed at the price: ${o.picked}`); } else add("current", price);
    if (r.originalCents) add("original", r.originalCents);
    const blobs = [...embeddedJson($), ...page.networkJson.map((n) => ({ label: labelOf(n.url), body: n.body }))];
    for (const b of blobs) { if (c.dataPaths.length >= 2 || !/^[\w$.\-/*]{1,80}$/.test(b.label)) continue; const p = pathsTo(b.body, price)[0]; if (p) { c.dataPaths.push({ kind: "current", label: b.label, ...p }); basis.push(`price found in page data at ${b.label}: ${p.path}`); } }
    if (page.method === "browser") c.ready.selector = c.selectors.find((s) => s.kind === "current")?.css ?? null;
  }
  // Allow twice what this page took, within limits.
  if (o.readyMs) c.ready.timeoutMs = Math.min(20_000, Math.max(6000, Math.round(o.readyMs * 2 / 1000) * 1000));
  return { config: c, basis, priceCents: price };
}

export interface PageTest { passed: boolean | null; reason: string; cents: number | null; expected: number | null }
/**
 * Judges one test page. `known` is a price a person confirmed. Without one, the reading made without the new
 * configuration has to be confirmed by itself, and both have to agree. No proof is not a pass.
 */
export function judgeTest(withIt: ExtractionResult, without: ExtractionResult, known: number | null): PageTest {
  const expected = known ?? (without.status === "confirmed" ? without.amountCents : null), cents = withIt.amountCents;
  const no = (reason: string): PageTest => ({ passed: false, reason, cents, expected });
  if (withIt.status === "blocked") return { passed: null, reason: "the store refused the visit", cents, expected };
  if (withIt.selectors.tried > 0 && withIt.selectors.matched === 0) return no("the saved price location was not found");
  if (expected === null) return { passed: null, reason: "no confirmed price to compare with", cents, expected };
  if (cents === null) return no("no price was read");
  if (cents !== expected) return no("read a different price");
  if (withIt.status !== "confirmed") return no("the right price, but without enough proof to confirm it");
  if (withIt.confidence.penalties.some((p) => p.reason.startsWith("adapter"))) return no("the saved location shows a different price");
  return { passed: true, reason: known !== null ? "matches the price a person confirmed" : "matches the price other signals confirm", cents, expected };
}
export const TEST_PAGES_NEEDED = 3;
/** A page helps discovery only when its price is known for certain, or when it at least shows how the page loads. */
export const canProposeFrom = (r: ExtractionResult, known: number | null) => known !== null || r.status === "confirmed";
