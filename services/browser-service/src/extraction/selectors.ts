import * as cheerio from "cheerio";
import type { PriceCandidate } from "../domain/types.js";
import { parseMoney, ineligibleReason, detectCurrency, isPlausiblePrice } from "./money.js";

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

      // Nearby text carries the context needed to reject RRP, delivery and
      // instalment amounts.
      const parentText = node.parent().text().replace(/\s+/g, " ").trim().slice(0, 240);
      const contextText = `${parentText} ${rawText}`;
      const ineligible = ineligibleReason(contextText);
      const eligible = ineligible === null && isPlausiblePrice(parsed.amount, parsed.currency);

      candidates.push({
        amount: parsed.amount,
        currency: parsed.currency,
        method: `${context.method}:${selector}`,
        raw: rawText.slice(0, 200),
        confidence: eligible ? baseConfidence - index * 0.06 : 0.15,
        priceType: ineligible === "rrp" || ineligible === "was_price" || ineligible === "list_price" ? "rrp" : "current",
        eligible,
        reason: ineligible ?? undefined,
      });
    });
  }

  return { candidates, availability: extractAvailability(html, context.availabilitySelectors, context.excludeSelectors), excludedCount };
}

/** A generic, visible price pattern. Lower confidence than a configured selector. */
const GENERIC_PATTERNS: Array<{ selector: string; method: string; confidence: number }> = [
  { selector: "[itemprop='price']", method: "generic_itemprop_price", confidence: 0.85 },
  { selector: ".price .amount, .amount.price", method: "generic_amount", confidence: 0.68 },
  { selector: ".product-price, .price--main, .price-current, .current-price", method: "generic_product_price", confidence: 0.7 },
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

  for (const { selector, method, confidence } of GENERIC_PATTERNS) {
    const nodes = $(selector);
    if (nodes.length === 0) continue;
    nodes.slice(0, 20).each((index, element) => {
      const node = $(element);
      const rawText = node.text().replace(/\s+/g, " ").trim() || node.attr("content") || "";
      if (rawText === "" || rawText.length > 200) return;
      const parsed = parseMoney(rawText, context.fallbackCurrency);
      if (!parsed) return;

      const parentText = node.parent().text().replace(/\s+/g, " ").trim().slice(0, 240);
      const contextText = `${parentText} ${rawText}`;
      const ineligible = ineligibleReason(contextText);
      const eligible = ineligible === null && isPlausiblePrice(parsed.amount, parsed.currency);

      candidates.push({
        amount: parsed.amount,
        currency: parsed.currency ?? detectCurrency(contextText, context.fallbackCurrency),
        method: `${method}#${index}`,
        raw: rawText.slice(0, 200),
        confidence: eligible ? confidence - index * 0.03 : 0.1,
        priceType: ineligible === "rrp" || ineligible === "was_price" ? "rrp" : "current",
        eligible,
        reason: ineligible ?? undefined,
      });
    });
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
