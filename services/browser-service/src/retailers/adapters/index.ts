import type { RetailerAdapter } from "../adapter.js";
import { commonExcludeSelectors } from "../adapter.js";

/**
 * Built-in retailer adapters.
 *
 * These are starting points, not guarantees: retailer markup changes. Each
 * adapter only lists selectors that are stable enough to be worth trying first,
 * and every extraction is still scored and validated. Operators can add or
 * override selectors per domain through the extraction_rules table without
 * touching this file.
 */

const AU_EXCLUDE = [
  ...commonExcludeSelectors(),
  ".product-tile",
  ".product-card",
  ".product-grid",
  ".shelf",
  ".carousel",
];

export const BUILT_IN_ADAPTERS: RetailerAdapter[] = [
  {
    key: "jbhifi",
    name: "JB Hi-Fi",
    domains: ["jbhifi.com.au"],
    currency: "AUD",
    priceSelectors: [
      '[data-testid="product-price"]',
      ".product-price",
      ".js-price-value",
      '[class*="price"] [class*="value"]',
      'meta[itemprop="price"]',
    ],
    availabilitySelectors: [".availability", ".stock-status", '[data-testid="availability"]'],
    excludeSelectors: [...AU_EXCLUDE, ".trade-in", ".bonus-offer", ".promo-banner"],
    notes: ["Price is rendered client-side; wait for the price node before reading."],
  },
  {
    key: "thegoodguys",
    name: "The Good Guys",
    domains: ["thegoodguys.com.au"],
    currency: "AUD",
    priceSelectors: [
      '[data-testid="price"]',
      ".price-value",
      ".product-price",
      ".price",
      ".current-price",
    ],
    availabilitySelectors: [".fulfilment", ".stock-status", ".availability", ".delivery-status"],
    excludeSelectors: [...AU_EXCLUDE, ".finance", ".interest-free", ".calculators"],
    notes: ["Fulfilment block shows delivery vs pickup stock; availability selectors cover both."],
  },
  {
    key: "harveynorman",
    name: "Harvey Norman",
    domains: ["harveynorman.com.au"],
    currency: "AUD",
    priceSelectors: [
      ".price-current",
      ".product-price",
      ".price",
      '[itemprop="price"]',
      ".price__current",
    ],
    availabilitySelectors: [".availability", ".stock-availability", ".stock-status"],
    excludeSelectors: [...AU_EXCLUDE, ".monthly-repayment", ".instalment", ".interest-free"],
    notes: ["Monthly repayment figures are common on this retailer; they are excluded."],
  },
  {
    key: "bing_lee",
    name: "Bing Lee",
    domains: ["bing-lee.com.au", "bing-lee.com"],
    currency: "AUD",
    priceSelectors: [".product-price", ".price", '[itemprop="price"]', ".special-price"],
    availabilitySelectors: [".availability", ".stock-status"],
    excludeSelectors: [...AU_EXCLUDE, ".instalments", ".afterpay"],
    notes: [],
  },
  {
    key: "theiconic",
    name: "THE ICONIC",
    domains: ["theiconic.com.au"],
    currency: "AUD",
    priceSelectors: [
      '[data-testid="product-price"]',
      ".product-price",
      ".price",
      '[class*="price"]',
    ],
    availabilitySelectors: [".availability", ".stock-status"],
    excludeSelectors: [...AU_EXCLUDE],
    notes: ["Fashion retailer; sizes are separate SKUs, so one URL usually has one price."],
  },
  {
    key: "amazon_au",
    name: "Amazon Australia",
    domains: ["amazon.com.au"],
    currency: "AUD",
    priceSelectors: [
      ".a-price .a-offscreen",
      "#priceblock_ourprice",
      "#priceblock_dealprice",
      ".apexPriceToPay .a-offscreen",
      '[data-a-color="price"] .a-offscreen',
    ],
    availabilitySelectors: ["#availability", ".availability", "#availability_feature_div"],
    excludeSelectors: [
      ...AU_EXCLUDE,
      "#sponsoredProducts_feature_div",
      ".a-carousel-container",
      "#sims-fbt",
      ".cross-sell",
      ".deliveryBlockMessage",
    ],
    notes: [
      "Amazon uses a visually hidden .a-offscreen node for the true price text.",
      "Availability text lives in #availability; 'In stock' is usually present.",
      "Amazon may return a CAPTCHA page; the engine detects it and falls back.",
    ],
  },
  {
    key: "kogan",
    name: "Kogan",
    domains: ["kogan.com"],
    currency: "AUD",
    priceSelectors: [".price", '[class*="price"]', '[itemprop="price"]', "[data-price]"],
    availabilitySelectors: [".availability", ".stock-status"],
    excludeSelectors: [...AU_EXCLUDE, ".was-price", ".rrp", ".savings"],
    notes: ["Kogan shows a strikethrough RRP next to the selling price; the RRP is excluded."],
  },
  {
    key: "mwave",
    name: "Mwave",
    domains: ["mwave.com.au"],
    currency: "AUD",
    priceSelectors: [".price", ".product-price", '[itemprop="price"]', ".product-price-value"],
    availabilitySelectors: [".availability", ".stock-status"],
    excludeSelectors: [...AU_EXCLUDE],
    notes: [],
  },
  {
    key: "officeworks",
    name: "Officeworks",
    domains: ["officeworks.com.au"],
    currency: "AUD",
    priceSelectors: [".price", '[data-testid="price"]', ".product-price", ".price-value"],
    availabilitySelectors: [".stock-status", ".availability", ".delivery-availability"],
    excludeSelectors: [...AU_EXCLUDE, ".finance", ".instalments"],
    notes: [],
  },
  {
    key: "bunnings",
    name: "Bunnings",
    domains: ["bunnings.com.au"],
    currency: "AUD",
    priceSelectors: [".price", '[data-testid="price"]', ".product-price", ".price-value"],
    availabilitySelectors: [".stock-status", ".availability", ".fulfilment"],
    excludeSelectors: [...AU_EXCLUDE],
    notes: [],
  },
  {
    key: "myer",
    name: "Myer",
    domains: ["myer.com.au"],
    currency: "AUD",
    priceSelectors: [".price", ".product-price", '[itemprop="price"]', ".price-value"],
    availabilitySelectors: [".availability", ".stock-status"],
    excludeSelectors: [...AU_EXCLUDE, ".was-price", ".rrp"],
    notes: [],
  },
  {
    key: "david_jones",
    name: "David Jones",
    domains: ["davidjones.com"],
    currency: "AUD",
    priceSelectors: [".price", ".product-price", '[itemprop="price"]', ".price-value"],
    availabilitySelectors: [".availability", ".stock-status"],
    excludeSelectors: [...AU_EXCLUDE, ".was-price", ".rrp"],
    notes: [],
  },
  {
    key: "petbarn",
    name: "Petbarn",
    domains: ["petbarn.com.au"],
    currency: "AUD",
    priceSelectors: [".price", ".product-price", '[itemprop="price"]'],
    availabilitySelectors: [".availability", ".stock-status"],
    excludeSelectors: [...AU_EXCLUDE],
    notes: [],
  },
];

export function allAdapters(): RetailerAdapter[] {
  return BUILT_IN_ADAPTERS;
}

export function adapterByKey(key: string): RetailerAdapter | null {
  return BUILT_IN_ADAPTERS.find((adapter) => adapter.key === key) ?? null;
}
