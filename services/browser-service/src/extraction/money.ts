/**
 * Money parsing.
 *
 * Retailer pages mix selling prices with RRP, delivery fees, monthly
 * instalments and financing amounts. This module extracts a numeric amount and
 * currency from a short piece of text, and separately classifies the text so
 * the caller can discount amounts that are not the current selling price.
 */

export interface ParsedMoney {
  amount: number;
  currency: string | null;
  /** The text the amount came from. */
  raw: string;
}

const CURRENCY_SYMBOLS: Record<string, string> = {
  $: "AUD", // Default: AUD is the operator's primary market. A page currency overrides this.
  "A$": "AUD",
  "AU$": "AUD",
  AUD: "AUD",
  "US$": "USD",
  USD: "USD",
  "£": "GBP",
  GBP: "GBP",
  "€": "EUR",
  EUR: "EUR",
  "¥": "JPY",
  JPY: "JPY",
  "NZ$": "NZD",
  NZD: "NZD",
  "C$": "CAD",
  CAD: "CAD",
  "₹": "INR",
  INR: "INR",
};

const CURRENCY_CODE = /\b(AUD|USD|GBP|EUR|JPY|NZD|CAD|SGD|INR|CHF)\b/i;

/** Text that means the amount is not the price of the product itself. */
const NON_PRICE_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\b(per\s+month|p\/m|\/\s*month|monthly|a\s+month|weekly|fortnight|per\s+week)\b/i, reason: "instalment" },
  { pattern: /\b(instal?ments?|repayments?|finance|financing|interest[- ]free|afterpay|zip\s*(pay|money)?|humm|latitude|klarna|paypal\s+pay\s+in\s+4|lay-?by)\b/i, reason: "financing" },
  { pattern: /\b(delivery|shipping|postage|freight|handling|install(ation)?\s+fee|assembly)\b/i, reason: "delivery" },
  { pattern: /\b(extended\s+warranty|protection\s+plan|care\s+plan|gift\s+card|voucher)\b/i, reason: "accessory" },
  { pattern: /\b(save|saving|savings|you\s+save|discount\s+of|off\b|was\b|rrp|recommended\s+retail)\b/i, reason: "promotional" },
  { pattern: /\b(bundle|add-?on|accessor(y|ies)|spare\s+part|replacement)\b/i, reason: "accessory" },
];

export type PriceContext = "current" | "promotional" | "rrp" | "financing" | "delivery" | "accessory" | "unknown";

/** Classifies the surrounding text without needing the amount. */
export function classifyPriceContext(text: string): PriceContext {
  const lower = text.toLowerCase();

  if (/\b(rrp|recommended\s+retail|was\s+\$|was\s+now|list\s+price|before\s+discount)\b/.test(lower)) return "rrp";
  if (/\b(instal?ments?|repayments?|per\s+month|p\/m|\/\s*month|monthly|finance|afterpay|zip\s*pay|klarna|humm|latitude)\b/.test(lower)) {
    return "financing";
  }
  if (/\b(delivery|shipping|postage|freight)\b/.test(lower)) return "delivery";
  if (/\b(warranty|accessor(y|ies)|spare\s+part|gift\s+card|bundle)\b/.test(lower)) return "accessory";
  if (/\b(save|saving|savings|discount|off\b|sale|special|clearance|deal)\b/.test(lower)) return "promotional";
  if (/\b(price|now|today|our\s+price|current)\b/.test(lower)) return "current";
  return "unknown";
}

/** Reasons an amount is not the current selling price, or null when eligible. */
export function ineligibleReason(text: string): string | null {
  for (const { pattern, reason } of NON_PRICE_PATTERNS) {
    if (pattern.test(text)) {
      // "save $200" and "off" describe a discount, not the price.
      if (reason === "promotional" && /\b(save|saving|savings|you\s+save|discount)\b/i.test(text)) return "discount_amount";
      if (reason === "promotional" && /\brrp\b/i.test(text)) return "rrp";
      if (reason === "promotional" && /\bwas\b/i.test(text)) return "was_price";
      if (reason === "promotional" && /\boff\b/i.test(text)) return "discount_amount";
      return reason;
    }
  }
  return null;
}

/** True when the text looks like a delivery cost or fee line. */
export function isDeliveryLine(text: string): boolean {
  return /\b(delivery|shipping|postage|freight)\b/i.test(text) && /\bfree\b/i.test(text) === false;
}

const AMOUNT_PATTERN = /(?:A\$|AU\$|US\$|NZ\$|C\$|[$£€¥₹]|\b[A-Z]{3}\s?)\s?([0-9][0-9,]*(?:\.[0-9]{1,2})?)|(?:^|\s)([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s?(?=$|\s?(?:[A-Z]{3}\b))/;

function normalizeAmount(raw: string): number | null {
  const cleaned = raw.replace(/,/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const value = Number.parseFloat(cleaned);
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.round(value * 100) / 100;
}

/**
 * Multi-character prefixes must be tested before the bare "$", because "A$10"
 * also contains "$". Ordered longest-first.
 */
const MULTI_CHAR_SYMBOLS: Array<[string, string]> = [
  ["au$", "AUD"],
  ["a$", "AUD"],
  ["us$", "USD"],
  ["nz$", "NZD"],
  ["ca$", "CAD"],
  ["c$", "CAD"],
  ["sg$", "SGD"],
  ["s$", "SGD"],
];

const SINGLE_CHAR_SYMBOLS: Array<[string, string]> = [
  ["$", "AUD"], // Default market is Australia; an explicit code or prefix overrides this.
  ["£", "GBP"],
  ["€", "EUR"],
  ["¥", "JPY"],
  ["₹", "INR"],
];

/** Extracts currency from a text fragment, preferring an explicit code or symbol. */
export function detectCurrency(text: string, fallback?: string | null): string | null {
  const code = CURRENCY_CODE.exec(text);
  if (code?.[1]) return code[1].toUpperCase();
  const lower = text.toLowerCase();
  for (const [symbol, currency] of MULTI_CHAR_SYMBOLS) {
    if (lower.includes(symbol)) return currency;
  }
  for (const [symbol, currency] of SINGLE_CHAR_SYMBOLS) {
    if (lower.includes(symbol)) return currency;
  }
  return fallback ?? null;
}

/**
 * Parses the first plausible money amount from a text fragment.
 * Returns null when the text contains no amount.
 */
export function parseMoney(text: string, currencyFallback?: string | null): ParsedMoney | null {
  if (typeof text !== "string") return null;
  const trimmed = text.trim().replace(/\u00a0/g, " ");
  if (trimmed.length === 0) return null;

  const match = AMOUNT_PATTERN.exec(trimmed);
  if (!match) return null;
  const amountText = match[1] ?? match[2] ?? "";
  const amount = normalizeAmount(amountText);
  if (amount === null) return null;

  // A bare number is accepted only when a currency is visible next to it or
  // the caller supplied a fallback currency.
  const hasCurrencySignal = /[$£€¥₹]|\b[A-Z]{3}\b/.test(trimmed);
  if (!hasCurrencySignal && !currencyFallback) return null;

  return {
    amount,
    currency: detectCurrency(trimmed, currencyFallback ?? null),
    raw: trimmed,
  };
}

/** Parses an amount that has no currency symbol at all (used for JSON-LD prices). */
export function parseAmountOnly(value: string | number): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    return Math.round(value * 100) / 100;
  }
  if (typeof value !== "string") return null;
  const cleaned = value.trim().replace(/[^\d.,]/g, "").replace(/,/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const parsed = Number.parseFloat(cleaned);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.round(parsed * 100) / 100;
}

/** Validates a currency code against ISO-4217 shape and a known set. */
const KNOWN_CURRENCIES = new Set(Object.values(CURRENCY_SYMBOLS));

export function isKnownCurrency(code: string): boolean {
  return /^[A-Z]{3}$/.test(code) && KNOWN_CURRENCIES.has(code);
}

/** Rejects amounts that are obviously not a product price. */
export function isPlausiblePrice(amount: number, currency: string | null): boolean {
  if (!Number.isFinite(amount) || amount <= 0) return false;
  const upper = currency === "JPY" || currency === "INR" ? 10_000_000 : 200_000;
  return amount >= 0.01 && amount <= upper;
}
