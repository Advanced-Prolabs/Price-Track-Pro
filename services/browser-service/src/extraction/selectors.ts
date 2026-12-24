import * as cheerio from "cheerio";
import type { PriceCandidate } from "../domain/types.js";
import { parseMoney, ineligibleReason, detectCurrency, isPlausiblePrice } from "./money.js";

/**
 * A DOM node as cheerio hands it to `.each()` callbacks. cheerio's ESM build
 * does not re-export the node type, so it is described structurally: the only
 * thing this module reads off a node is its attribute map.
 */
type CheerioElement = unknown;

/**
 * Selector-based extraction.
 *
 * Configured selectors are tried first, then generic visible-price patterns.
 * Every selector hit becomes a candidate; nothing is believed until selection.
 * Elements that are hidden, or that sit in an excluded region (related products,
 * financing widgets, delivery notices), are skipped so they cannot win.
 */

export interface SelectorContext {
  priceSelectors: string[];
  availabilitySelectors: string[];
  excludeSelectors: string[];
  method: string;
  fallbackCurrency: string | null;
  /** Selector hits get higher confidence than generic heuristics. */
  baseConfidence?: number;
}

export interface SelectorExtraction {
  candidates: PriceCandidate[];
  availability: string | null;
  /** Elements removed because they matched an exclude selector. */
  excludedCount: number;
}

const AVAILABILITY_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /\b(in\s+stock|available\s+now|in\s+store|ready\s+to\s+ship|ships?\s+now)\b/i, label: "In stock" },
  { pattern: /\b(low\s+stock|limited\s+stock|limited\s+availability|few\s+left|only\s+\d+\s+left)\b/i, label: "Limited availability" },
  { pattern: /\b(out\s+of\s+stock|sold\s+out|unavailable|not\s+available|no\s+longer\s+available|currently\s+unavailable)\b/i, label: "Out of stock" },
  { pattern: /\b(pre-?order|coming\s+soon|pre-?sale)\b/i, label: "Pre-order" },
  { pattern: /\b(back\s?order|backordered)\b/i, label: "Backorder" },
  { pattern: /\b(discontinued)\b/i, label: "Discontinued" },
  { pattern: /\b(click\s*(&|and)\s*collect|available\s+for\s+pickup|pickup)\b/i, label: "Available for pickup" },
  { pattern: /\b(deliver(y|ed)?\s+only|online\s+only)\b/i, label: "Available online only" },
];

/** Maps a short piece of text (or a schema.org URL) to a canonical label. */
export function normalizeAvailability(text: string | null | undefined): string | null {
  if (!text) return null;
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) return null;
  const schema = cleaned.replace(/^https?:\/\/schema\.org\//, "");
  if (/^InStock$/i.test(schema)) return "In stock";
  if (/^OutOfStock$/i.test(schema)) return "Out of stock";
  if (/^PreOrder$/i.test(schema)) return "Pre-order";
  if (/^BackOrder$/i.test(schema)) return "Backorder";
  if (/^Discontinued$/i.test(schema)) return "Discontinued";
  if (/^LimitedAvailability$/i.test(schema)) return "Limited availability";
  if (/^OnlineOnly$/i.test(schema)) return "Available online only";
  if (/^InStoreOnly$/i.test(schema)) return "Available in store only";
  for (const { pattern, label } of AVAILABILITY_PATTERNS) {
    if (pattern.test(cleaned)) return label;
  }
  return cleaned.length <= 60 ? cleaned : null;
}

/**
 * Removes excluded regions from the document before reading prices. Cheerio
 * gives us a mutable tree, so the removed text cannot affect generic matching.
 */
export function stripExcludedSelectors(html: string, excludeSelectors: string[]): { html: string; excludedCount: number } {
  if (excludeSelectors.length === 0) return { html, excludedCount: 0 };
  const $ = cheerio.load(html);
  let excludedCount = 0;
  for (const selector of excludeSelectors) {
    try {
      const matches = $(selector);
      excludedCount += matches.length;
      matches.remove();
    } catch {
      // An invalid selector is ignored rather than failing the whole extraction.
    }
  }
  return { html: $.html(), excludedCount };
}

function loadClean(html: string, excludeSelectors: string[]): { $: cheerio.CheerioAPI; excludedCount: number } {
  const stripped = stripExcludedSelectors(html, excludeSelectors);
  return { $: cheerio.load(stripped.html), excludedCount: stripped.excludedCount };
}

/** Reads availability from configured selectors, then common patterns. */
export function extractAvailability(
  html: string,
  availabilitySelectors: string[],
  excludeSelectors: string[] = [],
): string | null {
  const { $ } = loadClean(html, excludeSelectors);

  for (const selector of availabilitySelectors) {
    try {
      const node = $(selector).first();
      if (node.length === 0) continue;
      const raw = node.attr("href") ?? node.attr("content") ?? node.attr("data-availability") ?? node.text();
      const label = normalizeAvailability(raw);
      if (label) return label;
    } catch {
      // Invalid selector: skip it.
    }
  }

  // Fall back to elements that commonly carry stock state.
  const genericSelectors = [
    '[itemprop="availability"]',
    '[data-availability]',
    ".stock-status",
    ".availability",
    ".stock",
    ".product-availability",
    "#availability",
    ".woocommerce-stock-availability",
  ];
  for (const selector of genericSelectors) {
    const node = $(selector).first();
    if (node.length === 0) continue;
    const raw = node.attr("href") ?? node.attr("content") ?? node.attr("data-availability") ?? node.text();
    const label = normalizeAvailability(raw);
    if (label) return label;
  }
  return null;
}

/**
 * Class / id naming that identifies an amount's role.
 *
 * Retailers put the role in the class name far more reliably than in the
 * surrounding text: a "price cluster" holds the RRP, the selling price and a
 * savings line as siblings, so a parent's text would happily tell you that a
 * perfectly good selling price is a "Save $300".
 */
const RRP_CLASS_HINT = /\b(rrp|was|was[-_]?price|old|old[-_]?price|strike|strikethrough|strike[-_]?through|line[-_]?through|linethrough|compare[-_]?at|regular|regular[-_]?price|list[-_]?price|before[-_]?discount)\b/;
const DISCOUNT_CLASS_HINT = /\b(savings?|discount|you[-_]?save|save)\b/;
const PROMO_CLASS_HINT = /\b(sale|special|promo|clearance|deal|offer)\b/;
/**
 * Class names that state the amount IS the selling price. When the node says so
 * itself, a neighbouring "Was $X" element cannot override it — on a price
 * cluster the RRP is a sibling, and its text reads like a label.
 */
const CURRENT_PRICE_CLASS_HINT = /\b(now[\s_-]?price|sale[\s_-]?price|final[\s_-]?price|actual[\s_-]?price|current[\s_-]?price|today[\s_-]?price|special[\s_-]?price|our[\s_-]?price|product[\s_-]?price)\b/;

function classHintOf(element: CheerioElement): string {
  // Only the node's own naming is considered — never an ancestor's, because an
  // ancestor such as ".price-cluster" describes the whole cluster.
  const node = element as unknown as { attribs?: Record<string, string> };
  const attribs = node.attribs ?? {};
  return `${attribs.class ?? ""} ${attribs.id ?? ""} ${attribs["data-testid"] ?? ""} ${attribs["data-price-type"] ?? ""}`
    .toLowerCase()
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** The text of the element immediately before this one, if it is short and label-like. */
function precedingLabel($: cheerio.CheerioAPI, element: CheerioElement): string {
  let sibling = $(element as never).prev();
  let guard = 0;
  while (sibling.length > 0 && guard < 3) {
    const text = sibling.text().replace(/\s+/g, " ").trim();
    if (text.length > 0 && text.length <= 60) return text;
    sibling = sibling.prev();
    guard += 1;
  }
  return "";
}

/**
 * Decides whether an amount is disqualified as the current selling price.
 *
 * The evidence is taken from the amount's own node, in order of reliability:
 *   1. the node's own text ("Save $300", "$100 per month")
 *   2. the node's own class / id / data attributes (".rrp", ".was-price")
 *   3. the immediately preceding short label ("RRP" / "Was")
 *
 * A sibling's or ancestor's text is deliberately not consulted: on a real
 * price cluster that is how a valid selling price gets discarded.
 */
export function candidateIneligibility(
  $: cheerio.CheerioAPI,
  element: CheerioElement,
  ownText: string,
): string | null {
  const own = ineligibleReason(ownText);
  if (own) return own;

  const hint = classHintOf(element);
  if (hint.length > 0) {
    if (DISCOUNT_CLASS_HINT.test(hint)) return "discount_amount";
    if (RRP_CLASS_HINT.test(hint)) return "rrp";
    // The node itself says it is the selling price, so it is eligible: the
    // preceding sibling is usually the struck-through RRP ("Was $8,499"),
    // whose text would otherwise read as a disqualifying label.
    if (CURRENT_PRICE_CLASS_HINT.test(hint)) return null;
    // A class such as ".sale-price" means the amount is a promotional price,
    // which is still a real, usable price — so it is deliberately not
    // disqualified here.
  }

  const label = precedingLabel($, element);
  if (label.length > 0) {
    const fromLabel = ineligibleReason(label);
    if (fromLabel) return fromLabel;
  }
  return null;
}

/** Extracts price candidates for configured selectors. */
export function extractFromSelectors(html: string, context: SelectorContext): SelectorExtraction {
  const { $, excludedCount } = loadClean(html, context.excludeSelectors);
  const candidates: PriceCandidate[] = [];
  const baseConfidence = context.baseConfidence ?? 0.82;

  for (const selector of context.priceSelectors) {
    let nodes: cheerio.Cheerio<never> | null = null;
    try {
      nodes = $(selector) as unknown as cheerio.Cheerio<never>;
    } catch {
      continue;
    }
    if (!nodes || nodes.length === 0) continue;

    nodes.each((index, element) => {
      const node = $(element);
      // Prefer machine-readable attributes over rendered text.
      const attributes = ["content", "data-price", "data-product-price", "data-value", "value"];
      let rawText = "";
      for (const attribute of attributes) {
        const value = node.attr(attribute);
        if (value && parseMoney(value, context.fallbackCurrency)) {
          rawText = value;
          break;
        }
      }
      if (rawText === "") rawText = node.text().replace(/\s+/g, " ").trim();
      if (rawText === "") return;

      const parsed = parseMoney(rawText, context.fallbackCurrency);
      if (!parsed) return;

      const ineligible = candidateIneligibility($, element, rawText);
      const eligible = ineligible === null && isPlausiblePrice(parsed.amount, parsed.currency);
      const hint = classHintOf(element);

      candidates.push({
        amount: parsed.amount,
        currency: parsed.currency,
        method: `${context.method}:${selector}`,
        raw: rawText.slice(0, 200),
        confidence: eligible ? baseConfidence - index * 0.06 : 0.15,
        priceType: ineligible === "rrp" || ineligible === "was_price" || ineligible === "list_price" ? "rrp" : "current",
        eligible,
        reason: ineligible ?? (eligible && PROMO_CLASS_HINT.test(hint) ? undefined : undefined),
      });
    });
  }

  return { candidates, availability: extractAvailability(html, context.availabilitySelectors, context.excludeSelectors), excludedCount };
}

/** A generic, visible price pattern. Lower confidence than a configured selector. */
const GENERIC_PATTERNS: Array<{ selector: string; method: string; confidence: number }> = [
  { selector: "[itemprop='price']", method: "generic_itemprop_price", confidence: 0.85 },
  { selector: ".price .amount, .amount.price", method: "generic_amount", confidence: 0.68 },
  {
    selector: ".product-price, .price--main, .price-current, .current-price",
    method: "generic_product_price",
    confidence: 0.7,
  },
  // "Was $X / Now $Y" clusters name the selling price ".now-price" or ".sale-price"
  // while the struck-through RRP is ".was-price". The selling price must still be
  // found when no other pattern matches, and the RRP class keeps it out of contention.
  {
    selector:
      ".now-price, .sale-price, .final-price, .actual-price, .today-price, .special-price, [data-testid='now-price']",
    method: "generic_current_price",
    confidence: 0.68,
  },
  { selector: "[data-price], [data-product-price]", method: "generic_data_price", confidence: 0.6 },
  { selector: ".woocommerce-Price-amount", method: "generic_woocommerce_price", confidence: 0.72 },
  { selector: ".price", method: "generic_price", confidence: 0.55 },
];

export interface GenericExtraction {
  candidates: PriceCandidate[];
  availability: string | null;
}

/**
 * Generic visible-price extraction. Only considered when structured data and
 * configured selectors produced nothing usable. Confidence stays below the
 * configured-selector range so it can never outrank a known-good source.
 */
export function extractGeneric(html: string, context: { fallbackCurrency: string | null; excludeSelectors?: string[] }): GenericExtraction {
  const { $ } = loadClean(html, context.excludeSelectors ?? []);
  const candidates: PriceCandidate[] = [];

  const collect = (selector: string, method: string, confidence: number, maxNodes = 20): void => {
    const nodes = $(selector);
    if (nodes.length === 0) return;
    nodes.slice(0, maxNodes).each((index, element) => {
      const node = $(element);
      const rawText = node.text().replace(/\s+/g, " ").trim() || node.attr("content") || "";
      if (rawText === "" || rawText.length > 200) return;
      const parsed = parseMoney(rawText, context.fallbackCurrency);
      if (!parsed) return;

      const ineligible = candidateIneligibility($, element, rawText);
      const eligible = ineligible === null && isPlausiblePrice(parsed.amount, parsed.currency);

      candidates.push({
        amount: parsed.amount,
        currency: parsed.currency ?? detectCurrency(rawText, context.fallbackCurrency),
        method: `${method}#${index}`,
        raw: rawText.slice(0, 200),
        confidence: eligible ? confidence - index * 0.03 : 0.1,
        priceType: ineligible === "rrp" || ineligible === "was_price" || ineligible === "list_price" ? "rrp" : "current",
        eligible,
        reason: ineligible ?? undefined,
      });
    });
  };

  // RRP / strikethrough amounts are collected first, purely as ineligible
  // context. They never compete for selection, but keeping them makes the
  // diagnostics show what was rejected and why.
  collect(
    ".rrp, .was-price, .old-price, .regular-price, .strike-price, .compare-at-price, del, s, [data-price-type='oldPrice']",
    "generic_rrp",
    0.3,
    5,
  );

  for (const { selector, method, confidence } of GENERIC_PATTERNS) {
    collect(selector, method, confidence);
    if (candidates.some((candidate) => candidate.eligible)) break;
  }

  const availability = extractAvailability(html, [], context.excludeSelectors ?? []);
  return { candidates, availability };
}

/** Finds RRP / strikethrough amounts visible in the markup. */
export function extractRrpFromHtml(html: string, excludeSelectors: string[] = []): number | null {
  const { $ } = loadClean(html, excludeSelectors);
  const rrpSelectors = [
    ".rrp",
    ".was-price",
    ".old-price",
    ".regular-price",
    ".strike-price",
    "del",
    "s",
    '[data-price-type="oldPrice"]',
  ];
  for (const selector of rrpSelectors) {
    const node = $(selector).first();
    if (node.length === 0) continue;
    const parsed = parseMoney(node.text().replace(/\s+/g, " ").trim(), null);
    if (parsed) return parsed.amount;
  }
  return null;
}
