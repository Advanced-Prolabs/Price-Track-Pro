import type { ExtractionConfig, ExtractionOutcome, PriceCandidate } from "../domain/types.js";
import { extractJsonLdBlocks, extractFromJsonLd, extractFromMicrodata, extractFromMeta } from "./structured.js";
import { extractFromSelectors, extractGeneric, extractAvailability, extractRrpFromHtml, normalizeAvailability } from "./selectors.js";
import { selectPrice, dedupeCandidates, scoreCandidate } from "./select-price.js";
import { isKnownCurrency, isPlausiblePrice } from "./money.js";

/**
 * The extraction pipeline.
 *
 * Priority, highest first:
 *   1. Schema.org Product/Offer (JSON-LD)
 *   2. JSON-LD offers inside @graph / nested nodes
 *   3. Microdata (itemprop)
 *   4. Open Graph / meta product tags
 *   5. Retailer adapter selectors (domain specific)
 *   6. Configured monitor selectors
 *   7. Generic visible-price heuristics
 *
 * Every source contributes candidates; one confidence-ranked selection decides
 * the result. A source that produces an implausible or ineligible amount cannot
 * win, and when two convincing amounts compete the outcome is "ambiguous".
 */

export interface ExtractionInput {
  html: string;
  finalUrl: string;
  monitorCurrency: string;
  config: ExtractionConfig;
  /** Extra selectors supplied by a retailer adapter. */
  adapter?: {
    key: string;
    priceSelectors: string[];
    availabilitySelectors: string[];
    excludeSelectors: string[];
    currency: string | null;
  };
  /** HTTP status of the final response, recorded for diagnostics. */
  httpStatus?: number | null;
  productNameHint?: string | null;
}

interface CandidateSet {
  candidates: PriceCandidate[];
  availability: string | null;
  productName: string | null;
  rrp: number | null;
  sources: string[];
}

function normaliseCandidates(candidates: PriceCandidate[], monitorCurrency: string): PriceCandidate[] {
  return candidates
    .filter((candidate) => Number.isFinite(candidate.amount) && candidate.amount > 0)
    .map((candidate) => {
      let currency = candidate.currency;
      if (currency && !isKnownCurrency(currency)) currency = null;
      if (currency === null) currency = monitorCurrency;
      const plausible = isPlausiblePrice(candidate.amount, currency);
      return {
        ...candidate,
        currency,
        eligible: candidate.eligible && plausible,
        confidence: Math.max(0, Math.min(1, candidate.confidence)),
        reason: candidate.reason ?? (plausible ? undefined : "implausible_amount"),
      };
    });
}

/**
 * Currency guard: a page that reports a different currency than the monitor is
 * configured for is not silently accepted. The monitor currency is AUD in the
 * common case; a USD price on an AUD monitor is a mismatch worth reporting.
 */
function currencyMismatch(candidates: PriceCandidate[], monitorCurrency: string): boolean {
  const eligible = candidates.filter((candidate) => candidate.eligible && candidate.currency !== null);
  if (eligible.length === 0) return false;
  return eligible.every((candidate) => candidate.currency !== monitorCurrency);
}

export function extractPrice(input: ExtractionInput): ExtractionOutcome {
  const { html, finalUrl, monitorCurrency, config } = input;
  const adapter = input.adapter;

  const sources: string[] = [];
  const availabilitySources: string[] = [];

  // ---- 1 & 2. JSON-LD -------------------------------------------------------
  const jsonLdBlocks = extractJsonLdBlocks(html);
  const jsonLd = extractFromJsonLd(jsonLdBlocks, { fallbackCurrency: monitorCurrency, sourceUrl: finalUrl });
  if (jsonLd.candidates.length > 0) sources.push("json_ld");

  // ---- 3. Microdata ---------------------------------------------------------
  const microdata = extractFromMicrodata(html, { fallbackCurrency: monitorCurrency });
  if (microdata.candidates.length > 0) sources.push("microdata");

  // ---- 4. Open Graph / meta -------------------------------------------------
  const meta = extractFromMeta(html, { fallbackCurrency: monitorCurrency });
  if (meta.candidates.length > 0) sources.push("open_graph");

  // ---- 5. Retailer adapter selectors ---------------------------------------
  const excludeSelectors = [
    ...(config.excludeSelectors ?? []),
    ...(adapter?.excludeSelectors ?? []),
  ];
  let adapterCandidates: PriceCandidate[] = [];
  let adapterAvailability: string | null = null;
  if (adapter && adapter.priceSelectors.length > 0) {
    const result = extractFromSelectors(html, {
      priceSelectors: adapter.priceSelectors,
      availabilitySelectors: adapter.availabilitySelectors,
      excludeSelectors,
      method: `adapter:${adapter.key}`,
      fallbackCurrency: adapter.currency ?? monitorCurrency,
      baseConfidence: 0.86,
    });
    adapterCandidates = result.candidates;
    adapterAvailability = result.availability;
    if (adapterCandidates.length > 0) sources.push(`adapter:${adapter.key}`);
  }

  // ---- 6. Configured monitor selectors -------------------------------------
  let configuredCandidates: PriceCandidate[] = [];
  let configuredAvailability: string | null = null;
  const wantsSelectors = config.method !== "structured";
  if (wantsSelectors && config.priceSelectors.length > 0) {
    const result = extractFromSelectors(html, {
      priceSelectors: config.priceSelectors,
      availabilitySelectors: config.availabilitySelectors,
      excludeSelectors,
      method: "configured",
      fallbackCurrency: monitorCurrency,
      baseConfidence: 0.84,
    });
    configuredCandidates = result.candidates;
    configuredAvailability = result.availability;
    if (configuredCandidates.length > 0) sources.push("configured");
  }

  // ---- 7. Generic visible-price heuristics ---------------------------------
  // Only used when nothing stronger produced an eligible candidate, or when the
  // caller explicitly asked for "auto".
  const strongCandidates = [
    ...jsonLd.candidates,
    ...microdata.candidates,
    ...meta.candidates,
    ...adapterCandidates,
    ...configuredCandidates,
  ].filter((candidate) => candidate.eligible);

  let genericCandidates: PriceCandidate[] = [];
  let genericAvailability: string | null = null;
  if (config.method !== "structured" && (strongCandidates.length === 0 || config.method === "auto")) {
    const generic = extractGeneric(html, { fallbackCurrency: monitorCurrency, excludeSelectors });
    genericCandidates = generic.candidates;
    genericAvailability = generic.availability;
    if (genericCandidates.length > 0) sources.push("generic");
  }

  // ---- availability ---------------------------------------------------------
  const configuredAvailabilitySelectors = [
    ...config.availabilitySelectors,
    ...(adapter?.availabilitySelectors ?? []),
  ];
  const availability =
    adapterAvailability ??
    configuredAvailability ??
    jsonLd.availability ??
    microdata.availability ??
    meta.availability ??
    genericAvailability ??
    extractAvailability(html, configuredAvailabilitySelectors, excludeSelectors);

  if (availability) availabilitySources.push("availability");

  const productName = jsonLd.productName ?? microdata.productName ?? meta.productName ?? input.productNameHint ?? null;
  const rrp = jsonLd.rrp ?? microdata.rrp ?? extractRrpFromHtml(html, excludeSelectors);

  // ---- combine & score ------------------------------------------------------
  const all = normaliseCandidates(
    [...jsonLd.candidates, ...microdata.candidates, ...meta.candidates, ...adapterCandidates, ...configuredCandidates, ...genericCandidates],
    monitorCurrency,
  );
  const deduped = dedupeCandidates(all);
  const selection = selectPrice(deduped);

  const diagnostics = {
    sources,
    sourceUrl: finalUrl,
    httpStatus: input.httpStatus ?? null,
    candidateCount: deduped.length,
    candidates: deduped.slice(0, 25).map((candidate) => ({
      amount: candidate.amount,
      currency: candidate.currency,
      method: candidate.method,
      confidence: Math.round(scoreCandidate(candidate) * 1000) / 1000,
      eligible: candidate.eligible,
      priceType: candidate.priceType,
      reason: candidate.reason ?? null,
      raw: candidate.raw.slice(0, 120),
    })),
    selectionReason: selection.reason,
    ambiguous: selection.ambiguous,
    productName,
  };

  if (selection.ambiguous) {
    return {
      ok: false,
      errorCode: "PRICE_AMBIGUOUS",
      message: selection.reason,
      candidates: deduped,
      diagnostics,
    };
  }

  const chosen = selection.selected;
  if (!chosen) {
    return {
      ok: false,
      errorCode: "PRICE_NOT_FOUND",
      message: selection.reason,
      candidates: deduped,
      diagnostics,
    };
  }

  if (currencyMismatch([chosen], monitorCurrency)) {
    return {
      ok: false,
      errorCode: "CURRENCY_MISMATCH",
      message: `Page reports ${chosen.currency} but the monitor is configured for ${monitorCurrency}`,
      candidates: deduped,
      diagnostics,
    };
  }

  const currency = chosen.currency ?? monitorCurrency;
  const confidence = Math.round(scoreCandidate(chosen) * 1000) / 1000;

  // A promotional price is a legitimate observation, but it is labelled so the
  // receiving application can distinguish it from the usual selling price.
  const priceType: "current" | "promotional" =
    chosen.priceType === "promotional" ? "promotional" : "current";

  return {
    ok: true,
    price: Math.round(chosen.amount * 100) / 100,
    currency,
    extractionMethod: chosen.method,
    confidence,
    priceType,
    availability: normalizeAvailability(availability),
    productTitle: productName,
    rrp: rrp !== null && rrp > chosen.amount ? rrp : null,
    candidates: deduped,
    sourceUrl: finalUrl,
  };
}

export { selectPrice, scoreCandidate, dedupeCandidates };
export { extractJsonLdBlocks, extractFromJsonLd, extractFromMicrodata, extractFromMeta };
export { extractFromSelectors, extractGeneric, extractAvailability, normalizeAvailability };
