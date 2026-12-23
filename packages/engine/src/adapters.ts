import type { CheerioAPI } from "cheerio";
import { classifyContext } from "./classify";
import { findMoney, parsePriceValue } from "./money";
import { valuesAt } from "./data";
import type { AdapterConfig } from "./config";
import type { PriceCandidate, PriceKind, ProductIdentity } from "./types";

/**
 * A retailer adapter is data plus small pure functions. It cannot run code supplied by an
 * administrator: the admin area can only switch an adapter on or off and change its limits.
 */
export interface RetailerAdapter {
  id: string;
  version: string;
  name: string;
  domains: string[];
  /** Recognises a product page from its address. Null means "decide from the page". */
  isProductUrl: ((url: URL) => boolean) | null;
  /** Skip the plain request when the retailer is known to need JavaScript. */
  requiresBrowser: boolean;
  selectors: { kind: Extract<PriceKind, "current" | "sale" | "original" | "member">; css: string }[];
  /**
   * Set only after the selectors were checked against the live retailer, with the date.
   * Until then they carry reduced weight and cannot confirm a price alone.
   */
  validatedOn: string | null;
  /** Reads the chosen variant from the address. */
  variantFromUrl: ((url: URL) => string | null) | null;
  /** Builds the address that opens a chosen variant. */
  variantUrl: ((url: URL, key: string) => string) | null;
  knownIssues: string[];
  /** Saved, tested knowledge of this store. Added by withConfig. */
  config?: AdapterConfig;
}

const shopifyVariant = {
  variantFromUrl: (u: URL) => u.searchParams.get("variant"),
  variantUrl: (u: URL, key: string) => { const n = new URL(u); n.searchParams.set("variant", key); return n.href; },
};

const base = (a: Partial<RetailerAdapter> & Pick<RetailerAdapter, "id" | "name" | "domains">): RetailerAdapter => ({
  version: "1.0.0", isProductUrl: null, requiresBrowser: false, selectors: [], validatedOn: null,
  variantFromUrl: null, variantUrl: null, knownIssues: ["Not yet checked against the live site"], ...a,
});

export const genericAdapter: RetailerAdapter = base({ id: "generic", name: "Generic", domains: [], ...shopifyVariant, knownIssues: [] });

export const ADAPTERS: RetailerAdapter[] = [
  base({ id: "jbhifi", name: "JB Hi-Fi", domains: ["jbhifi.com.au"], knownIssues: ["Its published rules ask for signed requests, which we do not send, so it is never opened"], isProductUrl: (u) => /^\/products\/[^/]+/.test(u.pathname), ...shopifyVariant }),
  base({ id: "thegoodguys", name: "The Good Guys", domains: ["thegoodguys.com.au"], version: "1.1.0", knownIssues: ["One page was read live on 23 December 2026. Some of our connections were refused the day before"] }),
  base({ id: "harveynorman", name: "Harvey Norman", domains: ["harveynorman.com.au"], knownIssues: ["Asked for a human check on 22 December 2026"] }),
  base({ id: "binglee", name: "Bing Lee", domains: ["binglee.com.au"], knownIssues: ["Refused our first request on 22 December 2026"], isProductUrl: (u) => /^\/products\/[^/]+/.test(u.pathname), ...shopifyVariant }),
  base({ id: "appliancesonline", name: "Appliances Online", domains: ["appliancesonline.com.au"], version: "1.1.0", isProductUrl: (u) => /^\/product\/[^/]+/.test(u.pathname), knownIssues: ["Its data can say sold out while the page still sells the product", "Its product data answer at /api/v2/product/slug/* held the right price on four pages on 23 December 2026"] }),
  base({ id: "myer", name: "Myer", domains: ["myer.com.au"], isProductUrl: (u) => /^\/p\/[^/]+/.test(u.pathname), knownIssues: ["One page was read live on 23 December 2026"] }),
];

export function adapterFor(url: string | URL, adapters = ADAPTERS): RetailerAdapter {
  const host = new URL(url).hostname.toLowerCase();
  return adapters.find((a) => a.domains.some((d) => host === d || host.endsWith(`.${d}`))) ?? genericAdapter;
}

export interface AdapterHits { candidates: PriceCandidate[]; tried: number; matched: number }
export function runSelectors($: CheerioAPI, adapter: RetailerAdapter, blobs: { label: string; body: unknown }[] = [], product: ProductIdentity | null = null): AdapterHits {
  const out: PriceCandidate[] = [];
  const validated = adapter.validatedOn !== null;
  for (const s of adapter.selectors) {
    const el = $(s.css);
    if (el.length !== 1) continue; // Zero or many matches means the layout is not the one we know.
    const text = el.attr("content") ?? el.text();
    const money = findMoney(text);
    const cents = money.length === 1 ? money[0]!.cents : parsePriceValue(text.trim());
    if (!cents) continue;
    const ctx = money[0] ? classifyContext(text.slice(0, money[0].index), text.slice(money[0].index + money[0].raw.length)) : "unknown";
    if (s.kind !== "original" && !["unknown", "current", "sale"].includes(ctx)) continue;
    out.push({ amountCents: cents, currency: money[0]?.currency ?? null, kind: s.kind, source: "adapter", evidence: `${adapter.id}:${s.css}`.slice(0, 120), validated });
  }
  const paths = adapter.config?.dataPaths ?? [];
  for (const d of paths) {
    const found = new Set(blobs.filter((b) => b.label === d.label).flatMap((b) => valuesAt(b.body, d.path, product)).map((v) => cents(v, d.unit)).filter((c) => c !== null));
    if (found.size === 1) out.push({ amountCents: [...found][0]!, currency: null, kind: d.kind, source: "adapter", evidence: `${adapter.id}:${d.label}:${d.path}`.slice(0, 120), validated });
  }
  // A was-price is only there during a sale, so its absence says nothing about the page.
  const needed = [...adapter.selectors, ...paths].filter((x) => x.kind === "current"), got = out.filter((c) => c.kind === "current").length;
  return { candidates: out, tried: needed.length, matched: got };
}

const cents = (v: unknown, unit: "dollars" | "cents") => unit === "dollars" ? parsePriceValue(v) : typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null;
