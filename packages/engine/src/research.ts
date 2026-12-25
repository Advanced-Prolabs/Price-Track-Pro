import * as cheerio from "cheerio";
import { canonicalUrl } from "./url";
import { classifyContext } from "./classify";
import { conflicts, emptyIdentity, modelFromTitle, normaliseBrand, normaliseModel, titleSimilarity } from "./identity";
import { findMoney, normaliseCurrency, parsePriceValue } from "./money";
import { parseStock } from "./structured";
import type { Currency, StockStatus } from "./types";

/**
 * Finds a store's advertised price in search results, for a page we may not or could not open. Nothing here opens the
 * store. A search result shows what was advertised when the page was indexed, so it is never a confirmed price.
 */
export const EVIDENCE = ["DIRECT_CONFIRMED", "GOOGLE_SHOPPING_LISTED", "GOOGLE_INDEXED_PRICE", "MULTI_SOURCE_CORROBORATED", "INDICATIVE", "UNVERIFIED"] as const;
export type Evidence = (typeof EVIDENCE)[number];
/** What a search can end with. DIRECT_CONFIRMED never comes from here, and GOOGLE_SHOPPING_LISTED needs a permitted Shopping source, which there isn't today. */
export type SearchEvidence = Exclude<Evidence, "DIRECT_CONFIRMED">;
export type ResearchState = "FOUND" | "GOOGLE_SEARCH_UNAVAILABLE" | "NO_RELEVANT_RESULTS" | "NO_EXPLICIT_PRICE" | "PRODUCT_MISMATCH" | "CONFLICTING_PRICES" | "STALE_PRICE" | "RESEARCH_FAILED";

export interface SearchHit { url: string; title: string; snippet: string; /** When the search engine says the page was dated. Often missing. */ dated: Date | null; meta: Record<string, string>; offers: { price: string; currency: string | null; availability: string | null }[]; query: string }
export interface SearchTarget { url: string; retailer: string; name: string | null; brand: string | null; model: string | null; colour: string | null; size: string | null; /** The last price read directly from the store, if any. */ directCents: number | null }

const plain = (s: unknown) => (typeof s === "string" ? cheerio.load(s, null, false).text().replace(/\s+/g, " ").trim() : "");
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null) : []);
const text = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v).trim() || null : null);
const DAY = 86_400_000;
const MONTHS = "jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec";

/** Google puts a date before some descriptions: "3 days ago ..." or "12 Dec 2026 ...". */
export function snippetDate(s: string, now: Date): Date | null {
  const ago = /^(\d{1,3}) (minute|min|hour|day|week)s? ago\b/i.exec(s);
  if (ago) return new Date(now.getTime() - Number(ago[1]) * ({ minute: 60_000, min: 60_000, hour: 3_600_000, day: DAY, week: 7 * DAY })[ago[2]!.toLowerCase() as "min"]);
  const d = new RegExp(`^(?:(\\d{1,2}) (${MONTHS})[a-z]*|(${MONTHS})[a-z]* (\\d{1,2}),?) (20\\d\\d)\\b`, "i").exec(s); if (!d) return null;
  const at = Date.UTC(Number(d[5]), MONTHS.split("|").indexOf((d[2] ?? d[3])!.toLowerCase().slice(0, 3)), Number(d[1] ?? d[4]));
  return at <= now.getTime() + DAY ? new Date(at) : null;
}

/** Reads an answer of Google's Agent Search (website search over Google's own index). Anything malformed is left out. */
export function parseGoogle(body: unknown, query: string, now = new Date()): SearchHit[] {
  const out: SearchHit[] = [];
  for (const r of list((body as { results?: unknown } | null)?.results)) {
    const d = (r.document as { derivedStructData?: Record<string, unknown> } | undefined)?.derivedStructData, url = text(d?.link); if (!d || !url || !/^https?:\/\//i.test(url)) continue;
    const first = list(d.snippets)[0], snippet = plain(first?.htmlSnippet ?? first?.snippet), map = (typeof d.pagemap === "object" && d.pagemap !== null ? d.pagemap : {}) as Record<string, unknown>;
    const meta: Record<string, string> = {}; for (const m of list(map.metatags)) for (const [k, v] of Object.entries(m)) { const t = text(v); if (t && !(k.toLowerCase() in meta)) meta[k.toLowerCase()] = t.slice(0, 500); }
    const offers = [...list(map.offer), ...list(map.product)].flatMap((o) => { const price = text(o.price); return price ? [{ price, currency: text(o.pricecurrency), availability: text(o.availability) }] : []; });
    for (const p of ["product:price", "og:price"]) if (meta[`${p}:amount`]) offers.push({ price: meta[`${p}:amount`]!, currency: meta[`${p}:currency`] ?? null, availability: meta["product:availability"] ?? meta["og:availability"] ?? null });
    // Only a date that belongs to the page's content counts. The search itself says nothing about when the page was read.
    const stated = Date.parse(meta["product:modified_time"] ?? meta["og:updated_time"] ?? meta["article:modified_time"] ?? "");
    out.push({ url, title: plain(d.htmlTitle ?? d.title), snippet, meta, offers, query, dated: snippetDate(snippet, now) ?? (stated <= now.getTime() ? new Date(stated) : null) });
  }
  return out;
}

/** Several ways to ask for the same product, the most exact first. */
export function searchQueries(t: SearchTarget): string[] {
  const m = t.model, name = t.name?.replace(/["“”]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || null, brand = t.brand?.replace(/["“”]/g, "") ?? "";
  return [...new Set((m ? [`"${m}"`, `${brand} ${m} price`, `${m} ${t.retailer}`, `${m} price Australia`, `${brand} ${m} sale price`, name && `"${name}"`] : [name && `"${name}"`, name && `${name} price`, name && `${name} ${t.retailer}`]).filter((q): q is string => !!q).map((q) => q.trim()))];
}

/** The product a listing stands for. A page we never opened is known only by its address, which often holds the model number. */
export function targetFrom(o: { url: string; retailer: string; name?: string | null; brand?: string | null; model?: string | null; colour?: string | null; size?: string | null; directCents?: number | null }): SearchTarget {
  const slug = slugOf(o.url), slugModel = modelFromTitle(slug), nameModel = modelFromTitle(o.name ?? null);
  // A model number that a store publishes can be its own stock number, so one that the name or address also shows comes first.
  const own = o.model && normaliseModel(o.model) && /[a-z]/i.test(o.model) ? o.model : null;
  return { url: o.url, retailer: o.retailer, name: o.name || slug || null, brand: o.brand ?? null, model: own ?? nameModel ?? slugModel, colour: o.colour ?? null, size: o.size ?? null, directCents: o.directCents ?? null };
}
function slugOf(url: string) { try { return decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).pop() ?? "").replace(/\.(html?|aspx?|php)$/i, "").replace(/[-_+]+/g, " ").trim(); } catch { return ""; } }

export interface ProductMatch { ok: boolean; samePage: boolean; exactModel: boolean; confidence: number; reasons: string[] }
const USED = /\b(refurb(ished)?|renewed|reconditioned|second[- ]?hand|pre[- ]?(owned|loved)|used|open[- ]box|ex[- ]?(demo|display)|factory seconds?)\b/i;
const PART = /\b(replacement|spare|parts?|accessor(y|ies)|compatible with|suits?|fits|filters?|descaler|cleaning (kit|tablets?)|cover|case|sleeve|screen protector|charger|adapter|remote control|gasket|seal|hose|warranty|bracket)\b/i;
const BUNDLE = /\b(bundles?|(value|twin|double|combo) pack|package deal|pack of \d+|\d+[- ]pack)\b/i;
const GENERATION = /\b(?:(\d)(?:st|nd|rd|th)[- ]gen(?:eration)?|gen(?:eration)?[- ]?(\d)|mark[- ]?(\d|i{1,3})|mk[- ]?(\d|i{1,3}))\b/gi;
const generations = (s: string) => [...s.matchAll(GENERATION)].map((m) => (m[1] ?? m[2] ?? m[3] ?? m[4])!.toLowerCase().replace(/^i+$/, (x) => String(x.length)));
/** The exact model number, however it is spaced or hyphenated, and never as part of a longer one. */
function hasModel(s: string, model: string) { const m = normaliseModel(model); return !!m && new RegExp(`(?<![A-Z0-9])${[...m].join("[^A-Z0-9]?")}(?![A-Z0-9])`).test(s.toUpperCase()); }
/** Whether a page's address shows the exact model number. */
export const modelInAddress = (url: string, model: string) => hasModel(slugOf(url), model);
/** Model numbers that start like this one but are other products, such as ECAM45086M beside ECAM45086T. */
function siblings(s: string, model: string) { const m = normaliseModel(model)!, stem = m.slice(0, Math.max(4, Math.ceil(m.length * 0.6))); return s.toUpperCase().split(/[^A-Z0-9-]+/).map((x) => x.replace(/-/g, "")).filter((x) => x.startsWith(stem) && x !== m && /\d/.test(x) && !x.startsWith(m)); }
const hostOf = (u: string) => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; } };
const pageKey = (u: string) => { try { const c = new URL(canonicalUrl(u).url); return `${hostOf(u)}${c.pathname.toLowerCase()}?${c.searchParams}`; } catch { return u; } };
export const atStore = (url: string, t: SearchTarget) => { const h = hostOf(url), s = hostOf(t.url); return !!s && (h === s || h.endsWith(`.${s}`)); };

/** Decides whether a result is this exact product. A similar name alone is never enough. */
export function matchHit(h: SearchHit, t: SearchTarget): ProductMatch {
  const samePage = pageKey(h.url) === pageKey(t.url), about = `${h.title} ${slugOf(h.url)}`, wanted = `${t.name ?? ""} ${slugOf(t.url)}`, exactModel = !!t.model && hasModel(about, t.model);
  const no = (...reasons: string[]): ProductMatch => ({ ok: false, samePage, exactModel, confidence: 0, reasons });
  if (USED.test(about) && !USED.test(wanted)) return no("not new"); if (BUNDLE.test(about) && !BUNDLE.test(wanted)) return no("a bundle"); if (!samePage && PART.test(about) && !PART.test(wanted)) return no("an accessory or part");
  const mine = { ...emptyIdentity(), name: t.name, colour: t.colour, size: t.size }, theirs = { ...emptyIdentity(), name: h.title }, clash = conflicts(mine, theirs); if (clash.length) return no(...clash);
  const a = generations(wanted), b = generations(about); if (a.length && b.length && !a.some((g) => b.includes(g))) return no(`generation:${a[0]}≠${b[0]}`);
  if (t.model) {
    const other = siblings(about, t.model); if (other.length) return no(`model:${other[0]}`);
    if (!exactModel) {
      const theirsModel = modelFromTitle(h.title); if (theirsModel) return no(`model:${theirsModel}`);
      return samePage ? { ok: true, samePage, exactModel, confidence: 85, reasons: ["the same page, whose title shows no model number"] } : no("no model number");
    }
    const brand = normaliseBrand(t.brand), named = !!brand && normaliseBrand(about)!.includes(brand);
    return { ok: true, samePage, exactModel, confidence: samePage ? 99 : named ? 97 : 93, reasons: ["exact model number", ...(samePage ? ["the same page"] : [])] };
  }
  if (samePage && titleSimilarity(mine, theirs) >= 0.5) return { ok: true, samePage, exactModel, confidence: 80, reasons: ["the same page and name"] };
  return no("no model number to compare");
}

export interface FoundPrice { cents: number; currency: Currency | null; originalCents: number | null; confidence: number; from: ("page_data" | "text")[]; stock: StockStatus }
const EXTRA_RANGE = /(from|starting at|starts at|as low as)\s*:?\s*$/i;
/** Reads one selling price from a result. Returns nothing when the amounts leave a doubt. */
export function priceOf(h: SearchHit, au: boolean): { price: FoundPrice | null; why: "none" | "ambiguous" | null } {
  const written = `${h.title}. ${h.snippet}`, selling: { cents: number; currency: Currency | null; said: boolean }[] = [], original: number[] = [];
  for (const m of findMoney(written)) {
    const before = written.slice(Math.max(0, m.index - 90), m.index), after = written.slice(m.index + m.raw.length, m.index + m.raw.length + 40), kind = classifyContext(before, after);
    if (kind === "original") original.push(m.cents); else if (["current", "sale", "unknown"].includes(kind) && !EXTRA_RANGE.test(before)) selling.push({ cents: m.cents, currency: m.currency, said: kind !== "unknown" });
  }
  const said = selling.filter((s) => s.said), texts = said.length ? said : selling, seen = [...new Set(texts.map((s) => s.cents))];
  const data = h.offers.map((o) => ({ cents: parsePriceValue(o.price), currency: normaliseCurrency(o.currency) })).filter((o): o is { cents: number; currency: Currency | null } => o.cents !== null), dataSeen = [...new Set(data.map((o) => o.cents))];
  if (seen.length > 1 || dataSeen.length > 1) return { price: null, why: "ambiguous" };
  let cents = seen[0] ?? dataSeen[0]; if (!cents) return { price: null, why: "none" };
  const from: FoundPrice["from"] = []; if (dataSeen.length) from.push("page_data"); if (seen.length) from.push("text");
  let confidence = said.length ? 85 : seen.length ? 70 : 90;
  if (seen.length && dataSeen.length) {
    if (seen[0] === dataSeen[0]) confidence = 97;
    // Page data often keeps the full price during a sale. That is clear only when the text says which is which.
    else if (said.length && (original.includes(dataSeen[0]!) || dataSeen[0]! > seen[0]!)) { cents = seen[0]!; original.push(dataSeen[0]!); from.shift(); confidence = 80; } else return { price: null, why: "ambiguous" };
  }
  const stated = texts.find((s) => s.currency)?.currency ?? data.find((s) => s.currency)?.currency ?? null, was = original.filter((o) => o > cents).sort((a, b) => a - b)[0] ?? null;
  const av = h.offers.find((o) => o.availability)?.availability ?? null, stock = av ? parseStock(av) : /\b(out of stock|sold out|unavailable)\b/i.test(h.snippet) ? "out_of_stock" : /\bin stock\b/i.test(h.snippet) ? "in_stock" : "unknown";
  return { price: { cents, currency: stated ?? (au ? "AUD" : null), originalCents: was, confidence, from, stock }, why: null };
}

/** An offer that has ended, such as "ends 20 December". */
export function offerEnded(s: string, now: Date): boolean {
  const m = new RegExp(`\\b(?:ends?|until|valid (?:to|until)|expires?)\\s+(?:on\\s+)?(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTHS})[a-z]*(?:\\s+(20\\d\\d))?`, "i").exec(s); if (!m) return false;
  const month = MONTHS.split("|").indexOf(m[2]!.toLowerCase()), day = Number(m[1]), year = m[3] ? Number(m[3]) : now.getUTCFullYear(); let end = Date.UTC(year, month, day + 1);
  // Without a year, a date many months back means next year's.
  if (!m[3] && now.getTime() - end > 180 * DAY) end = Date.UTC(year + 1, month, day + 1);
  return end < now.getTime();
}

export interface Candidate {
  url: string; title: string; snippet: string; query: string; dated: string | null;
  cents: number | null; currency: Currency | null; originalCents: number | null; stock: StockStatus; from: FoundPrice["from"];
  match: number; matchReasons: string[]; samePage: boolean; priceConfidence: number;
  score: number; parts: Record<"model" | "store" | "price" | "variant" | "recency" | "corroboration", number>;
  /** Why it was not used, or null. */
  rejected: "other_store" | "mismatch" | "no_price" | "ambiguous" | "stale" | "currency" | null;
}
export interface Research { state: ResearchState; best: (Candidate & { cents: number }) | null; evidence: SearchEvidence | null; candidates: Candidate[]; notes: string[] }
export interface Limits { /** Below this a price is kept for review and never shown. */ show: number; strong: number; staleDays: number }
export const RESEARCH_LIMITS: Limits = { show: 60, strong: 80, staleDays: 30 };

/** Weighs every result and picks a price only when the evidence points one way. The score is about this evidence, not about the price at the checkout. */
export function analyse(hits: SearchHit[], t: SearchTarget, now = new Date(), limits = RESEARCH_LIMITS): Research {
  // The same page found by two searches is one piece of evidence.
  const pages = [...new Map([...hits].reverse().map((h) => [pageKey(h.url), h])).values()].reverse(), au = hostOf(t.url).endsWith(".au"), notes: string[] = [];
  const all: Candidate[] = pages.map((h) => {
    const m = matchHit(h, t), read = priceOf(h, au), p = read.price, age = h.dated ? (now.getTime() - h.dated.getTime()) / DAY : null;
    const rejected = !atStore(h.url, t) ? "other_store" : !m.ok ? "mismatch" : read.why === "ambiguous" ? "ambiguous" : !p ? "no_price" : p.currency !== "AUD" ? "currency" : (age !== null && age > limits.staleDays) || offerEnded(h.snippet, now) ? "stale" : null;
    const productPage = m.samePage || (t.model ? hasModel(slugOf(h.url), t.model) : false);
    const parts = { model: m.exactModel ? 35 : m.ok ? 28 : 0, store: atStore(h.url, t) ? (productPage ? 20 : 12) : 0, price: p ? Math.round((15 * p.confidence) / 100) : 0, variant: m.ok ? 10 : 0, recency: age === null ? 3 : age <= 3 ? 10 : age <= 14 ? 7 : 4, corroboration: 0 };
    return { url: h.url, title: h.title.slice(0, 300), snippet: h.snippet.slice(0, 500), query: h.query, dated: h.dated?.toISOString() ?? null, cents: p?.cents ?? null, currency: p?.currency ?? null, originalCents: p?.originalCents ?? null, stock: p?.stock ?? "unknown", from: p?.from ?? [], match: m.confidence, matchReasons: m.reasons, samePage: m.samePage, priceConfidence: p?.confidence ?? 0, score: 0, parts, rejected };
  });
  const good = all.filter((c): c is Candidate & { cents: number } => !c.rejected && c.cents !== null);
  for (const c of good) c.parts.corroboration = good.some((o) => o !== c && o.cents === c.cents) ? 10 : c.from.length > 1 ? 5 : 0;
  for (const c of all) c.score = c.rejected ? 0 : Math.min(100, Object.values(c.parts).reduce((x, y) => x + y, 0));
  // A price far from the one last read at the store itself needs a second look, however good the match.
  for (const c of good) if (t.directCents && (c.cents < t.directCents * 0.6 || c.cents > t.directCents * 1.6)) { c.score = Math.min(c.score, limits.strong - 1); notes.push("far from the last price read at the store"); }
  good.sort((a, b) => Number(b.samePage) - Number(a.samePage) || b.score - a.score);
  const end = (state: ResearchState, best: Research["best"] = null, evidence: Research["evidence"] = null): Research => ({ state, best, evidence, candidates: all, notes });
  const best = good[0];
  if (!best) {
    const why = (r: Candidate["rejected"]) => all.some((c) => c.rejected === r);
    return end(why("stale") ? "STALE_PRICE" : why("no_price") || why("ambiguous") || why("currency") ? "NO_EXPLICIT_PRICE" : why("mismatch") ? "PRODUCT_MISMATCH" : "NO_RELEVANT_RESULTS");
  }
  const against = good.filter((c) => c.cents !== best.cents && c.score >= limits.show);
  if (against.length) {
    notes.push(`${against.length} other ${against.length === 1 ? "result shows" : "results show"} a different price`);
    // The product's own page outweighs another page of the store. Two equal ones leave no answer.
    if (!best.samePage || best.score < limits.show) return end("CONFLICTING_PRICES");
    best.score = Math.min(best.score, limits.strong - 1);
  }
  const corroborated = best.parts.corroboration === 10 && !against.length;
  return end("FOUND", best, best.score < limits.show ? "UNVERIFIED" : best.score < limits.strong ? "INDICATIVE" : corroborated ? "MULTI_SOURCE_CORROBORATED" : "GOOGLE_INDEXED_PRICE");
}
