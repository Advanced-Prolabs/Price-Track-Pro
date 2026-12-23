import * as cheerio from "cheerio";
import { assessAccess } from "./access";
import { adapterFor, runSelectors, type RetailerAdapter } from "./adapters";
import { decidePrice, THRESHOLDS, type Weights } from "./consensus";
import { joinCents, prepareDom, readDom, readRendered } from "./dom";
import { embeddedJson, readEmbedded } from "./embedded";
import { coloursOf, capacitiesOf, emptyIdentity, mergeIdentity, modelFromTitle } from "./identity";
import { discountPct } from "./money";
import { readJsonLd, readMeta, readMicrodata } from "./structured";
import { pathLabel } from "./visit";
import type { Currency, ExtractionMethod, ExtractionResult, FailureReason, ObservationStatus, PageSnapshot, PriceCandidate } from "./types";

export interface ExtractOptions {
  adapter?: RetailerAdapter;
  variantKey?: string | null;
  weights?: Weights;
  now?: Date;
}

export function emptyResult(url: string, status: ObservationStatus, reason: FailureReason | null, extra: Partial<ExtractionResult> = {}): ExtractionResult {
  const a = adapterFor(url);
  return {
    status, reason, method: null, adapterId: a.id, adapterVersion: a.version, url, finalUrl: url, product: emptyIdentity(), variants: [], variantKey: null,
    amountCents: null, currency: null, originalCents: null, discountPct: null, memberCents: null, deliveryCents: null, seller: null, stock: "unknown",
    confidence: { score: 0, signals: [], agreement: 0, penalties: [] }, candidates: [], notes: [], selectors: { tried: 0, matched: 0 }, durationMs: 0, ...extra,
  };
}

/** Raise this when a change can alter how a saved page is read. Every store's rules in use are then replayed on its saved pages. */
export const RULES_VERSION = 2;

/** A request path with its changing parts replaced, so that one name fits every product. */
export const labelOf = (url: string) => pathLabel(new URL(url).pathname);

/** Only an Australian site that never names another currency may be read as AUD. */
function siteCurrency(page: PageSnapshot, seen: PriceCandidate[]): Currency | null {
  const stated = new Set(seen.map((c) => c.currency).filter((c): c is Currency => !!c));
  if (stated.size === 1) return [...stated][0]!;
  if (stated.size > 1) return null;
  const host = new URL(page.finalUrl).hostname;
  return host.endsWith(".au") || /<html[^>]+lang=["']en-AU/i.test(page.html) ? "AUD" : null;
}

/** Reads one fetched page. Pure: no network, no clock beyond `now`, no page scripts executed. */
export function extractFromPage(page: PageSnapshot, opts: ExtractOptions = {}): ExtractionResult {
  const adapter = opts.adapter ?? adapterFor(page.finalUrl);
  const done = (status: ObservationStatus, reason: FailureReason | null, extra: Partial<ExtractionResult> = {}) =>
    emptyResult(page.url, status, reason, { method: page.method, adapterId: adapter.id, adapterVersion: adapter.version, finalUrl: page.finalUrl, ...extra });

  const access = assessAccess(page);
  if (access.blocked) return done("blocked", access.reason, { notes: [access.detail] });
  if (page.status === 404 || page.status === 410) return done("product_unavailable", "not_found");
  if (page.status >= 500) return done("extraction_failed", "server_error", { notes: [`HTTP ${page.status}`] });
  if (page.status >= 400) return done("extraction_failed", "network_error", { notes: [`HTTP ${page.status}`] });

  const $ = cheerio.load(page.html);
  const ld = readJsonLd($, opts.now), micro = readMicrodata($), meta = readMeta($);
  const blobs = embeddedJson($);
  const network0 = page.networkJson.map((n) => ({ label: labelOf(n.url), body: n.body }));
  joinCents($);
  const described = [ld, micro, meta].reduce((id, s) => mergeIdentity(id, s.identity), emptyIdentity()), h1 = $("h1").first().text().trim();
  const hits = runSelectors($, adapter, [...blobs, ...network0], h1 ? mergeIdentity(described, { name: h1 }) : described), adapterHits = hits.candidates;
  for (const css of adapter.config?.ignore ?? []) $(css).not("script,html,head,body,main").remove();
  prepareDom($);
  const dom = readDom($);
  const rendered = readRendered(page.rendered);

  let product = described;
  if (dom.heading) product = mergeIdentity(product, { name: dom.heading });
  const embedded = readEmbedded(blobs, product, "embedded");
  const network = readEmbedded(network0, product, "network");
  for (const id of [embedded.identity, network.identity]) if (id) product = mergeIdentity(product, id);
  product.model ??= modelFromTitle(product.name);
  product.colour ??= coloursOf(product)[0] ?? null;
  product.size ??= capacitiesOf(product)[0] ?? null;

  const url = new URL(page.finalUrl);
  const looksLikeProduct = ld.found || micro.found || meta.found || !!embedded.identity || (adapter.isProductUrl?.(url) ?? false) || dom.hasBuyButton;
  if (!looksLikeProduct) {
    if (/\b(page not found|product not found|no longer (available|exists))\b/i.test(`${$("title").text()} ${dom.heading ?? ""}`)) return done("product_unavailable", "not_found", { product });
    return done("extraction_failed", "not_a_product_page", { product });
  }

  let candidates = [...ld.candidates, ...micro.candidates, ...meta.candidates, ...adapterHits, ...embedded.candidates, ...network.candidates, ...dom.candidates, ...rendered];
  const variants = [ld.variants, embedded.variants, network.variants].sort((a, b) => b.length - a.length)[0]!;
  const notes = [...ld.notes];

  // Variants. A price that belongs to another variant is removed before any decision is made.
  const wanted = opts.variantKey ?? adapter.variantFromUrl?.(url) ?? null;
  const priced = new Set(variants.map((v) => v.amountCents).filter((c) => c !== null));
  let variantKey: string | null = null;
  let variantProblem: FailureReason | null = null;
  if (variants.length && wanted) {
    const v = variants.find((x) => x.key === wanted);
    if (!v) variantProblem = "variant_not_found";
    else {
      variantKey = v.key;
      const same = candidates.filter((c) => c.variantKey === v.key).map((c) => c.amountCents);
      candidates = candidates.filter((c) => c.variantKey == null || c.variantKey === v.key || (same.includes(c.amountCents) && c.variantKey != null));
    }
  } else if (variants.length > 1 && priced.size > 1) {
    // Prices differ and nobody chose. The page's own price can be shown, but not confirmed.
    variantProblem = "variant_required";
    const onPage = new Set(candidates.filter((c) => c.variantKey == null && ["current", "sale", "unknown"].includes(c.kind)).map((c) => c.amountCents));
    candidates = candidates.filter((c) => c.variantKey == null || onPage.has(c.amountCents));
  }
  if (variantProblem === "variant_not_found") return done("extraction_failed", variantProblem, { product, variants, notes: [...notes, `variant ${wanted} is not on the page`] });

  const currency = siteCurrency(page, candidates) ?? (candidates.some((x) => x.currency) ? null : adapter.config?.currency ?? null);
  const c = decidePrice(candidates, currency, opts.weights);
  notes.push(...c.notes);
  const variantStock = variantKey ? variants.find((v) => v.key === variantKey)?.stock : undefined;
  const stated = [variantStock, ld.stock, micro.stock, meta.stock].find((s) => s && s !== "unknown");
  // Some stores label a product as sold out in their data while the page still sells it. Then we don't know, and say so.
  const stock = stated === "out_of_stock" && !variantStock && dom.sells ? "unknown" : stated ?? dom.stock;
  const cents = (kind: PriceCandidate["kind"]) => candidates.filter((x) => x.kind === kind).map((x) => x.amountCents);
  const kept = candidates.filter((x) => x.kind !== "related").slice(0, 40);
  const common: Partial<ExtractionResult> = {
    product, variants, variantKey, stock, confidence: c.confidence, candidates: kept,
    deliveryCents: ld.deliveryCents ?? cents("delivery")[0] ?? null, notes, selectors: { tried: hits.tried, matched: hits.matched },
  };
  if (c.amountCents === null) {
    if (c.ambiguous) return done("unverified", "ambiguous_price", common);
    return stock === "out_of_stock" ? done("product_unavailable", "no_price", common) : done("extraction_failed", "no_price", common);
  }

  const above = cents("original").filter((o) => o > c.amountCents! && o < c.amountCents! * 10);
  const originalCents = above.length ? mostCommon(above) : null;
  const member = cents("member").filter((m) => m < c.amountCents!);
  let status: ObservationStatus = "unverified";
  let reason: FailureReason | null = null;
  if (c.confidence.score >= THRESHOLDS.confirmed && (c.groups >= 2 || c.confidence.signals.some((s) => s.source === "api"))) status = "confirmed";
  else if (c.confidence.score >= THRESHOLDS.probable) status = "probable";
  else reason = c.ambiguous ? "ambiguous_price" : null;
  if (variantProblem) { reason = variantProblem; if (status === "confirmed") status = "probable"; }
  if (!c.currency) { status = "unverified"; notes.push("currency could not be determined"); }
  return done(status, reason, {
    ...common, amountCents: c.amountCents, currency: c.currency, originalCents, discountPct: discountPct(c.amountCents, originalCents),
    memberCents: member.length ? Math.min(...member) : null, seller: candidates.find((x) => x.amountCents === c.amountCents && x.seller)?.seller ?? null,
  });
}

function mostCommon(xs: number[]): number {
  const n = new Map<number, number>();
  for (const x of xs) n.set(x, (n.get(x) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]![0];
}

const FINAL: (FailureReason | null)[] = ["access_denied", "challenge", "login_required", "rate_limited", "robots_disallowed", "policy_restricted", "not_found", "unsafe_url"];

/** Whether opening the page in a browser could help. A refusal is final and is never retried that way. */
export function shouldRender(r: ExtractionResult, method: ExtractionMethod = "static"): boolean {
  if (method !== "static" || r.status === "blocked" || r.status === "confirmed") return false;
  return !FINAL.includes(r.reason);
}
