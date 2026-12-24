import type { ExtractionConfig } from "../domain/types.js";

/**
 * Retailer adapter framework.
 *
 * An adapter describes one retailer: which domains it covers, which selectors
 * it knows, which regions of the page are noise, and how its currency is
 * handled. The browser engine calls `adapterFor(url)` and never contains any
 * retailer-specific logic itself, so adding an Australian retailer is a matter
 * of adding one object (and an optional database row).
 */

export interface RetailerAdapter {
  /** Stable key, also stored as retailer_profiles.adapter_key. */
  key: string;
  /** Human readable retailer name. */
  name: string;
  /** Hostnames (and suffixes) this adapter applies to. */
  domains: string[];
  /** Currency the retailer normally quotes in. */
  currency: string | null;
  /** Selectors known to work on this retailer's product pages. */
  priceSelectors: string[];
  availabilitySelectors: string[];
  /** Regions that must never contribute a price (related products, promo bars). */
  excludeSelectors: string[];
  /** Known page variations, for diagnostics and future selector switches. */
  notes?: string[];
  /** Optional per-retailer currency overrides. */
  currencySelectors?: string[];
}

export interface AdapterContext {
  /** Domain from the monitor configuration. */
  domain: string;
  /** Extra selectors from the monitor's own extraction config. */
  config: ExtractionConfig;
  /** Merchants configured in the retailer_profiles table. */
  profile?: {
    adapterKey: string;
    settings: Record<string, unknown>;
    defaultCurrency: string;
  } | null;
  /** Extra selectors from extraction_rules. */
  rules?: Array<{
    priceSelectors: string[];
    availabilitySelectors: string[];
    excludeSelectors: string[];
    currencyHint: string | null;
  }>;
}

export interface ResolvedAdapter {
  key: string;
  name: string;
  currency: string | null;
  priceSelectors: string[];
  availabilitySelectors: string[];
  excludeSelectors: string[];
  notes: string[];
}

const EXCLUDE_COMMON = [
  ".related-products",
  ".related",
  ".recommendations",
  ".upsell",
  ".cross-sell",
  ".you-may-also-like",
  ".also-bought",
  ".accessories",
  ".add-ons",
  ".financing",
  ".instalments",
  ".installments",
  ".afterpay",
  ".zip-pay",
  ".payment-options",
  ".delivery-info",
  ".shipping-info",
  ".reviews",
  ".review",
  ".testimonials",
  ".breadcrumb",
  ".breadcrumbs",
  ".header",
  ".footer",
  ".nav",
  "header",
  "footer",
  "nav",
];

export function commonExcludeSelectors(): string[] {
  return [...EXCLUDE_COMMON];
}

/** Normalises a hostname so "www.example.com.au" and "example.com.au" match. */
export function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
}

/** Host equality or subdomain match. */
export function hostMatchesDomain(hostname: string, domain: string): boolean {
  const host = normalizeHost(hostname);
  const target = normalizeHost(domain);
  return host === target || host.endsWith(`.${target}`);
}

export function adapterForDomain(domain: string, adapters: RetailerAdapter[]): RetailerAdapter | null {
  for (const adapter of adapters) {
    for (const candidate of adapter.domains) {
      if (hostMatchesDomain(domain, candidate)) return adapter;
    }
  }
  return null;
}

function dedupe(values: string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))];
}

/**
 * Combines, in order of specificity:
 *   1. the adapter's own selectors
 *   2. extraction_rules rows from the database
 *   3. the monitor's configured selectors
 *   4. the shared exclude list
 * The adapter never overrides a monitor's explicit configuration; it prepends
 * to it, because the operator knows the page they registered.
 */
export function resolveAdapter(
  domain: string,
  adapters: RetailerAdapter[],
  context: AdapterContext,
): ResolvedAdapter {
  const adapter = adapterForDomain(domain, adapters);
  const profileAdapter = context.profile ? adapters.find((item) => item.key === context.profile?.adapterKey) : undefined;
  const effective = adapter ?? profileAdapter ?? null;

  const rules = context.rules ?? [];
  const rulePriceSelectors = rules.flatMap((rule) => rule.priceSelectors);
  const ruleAvailabilitySelectors = rules.flatMap((rule) => rule.availabilitySelectors);
  const ruleExcludeSelectors = rules.flatMap((rule) => rule.excludeSelectors);
  const ruleCurrency = rules.find((rule) => rule.currencyHint !== null)?.currencyHint ?? null;

  const priceSelectors = dedupe([
    ...(effective?.priceSelectors ?? []),
    ...rulePriceSelectors,
    ...context.config.priceSelectors,
  ]);

  const availabilitySelectors = dedupe([
    ...(effective?.availabilitySelectors ?? []),
    ...ruleAvailabilitySelectors,
    ...context.config.availabilitySelectors,
  ]);

  const excludeSelectors = dedupe([
    ...(effective?.excludeSelectors ?? []),
    ...ruleExcludeSelectors,
    ...(context.config.excludeSelectors ?? []),
    ...EXCLUDE_COMMON,
  ]);

  const currency =
    effective?.currency ??
    context.profile?.defaultCurrency ??
    ruleCurrency ??
    null;

  return {
    key: effective?.key ?? "generic",
    name: effective?.name ?? "Generic retailer",
    currency,
    priceSelectors,
    availabilitySelectors,
    excludeSelectors,
    notes: effective?.notes ?? [],
  };
}
