import type { Currency } from "./types";

const CODES: Currency[] = ["AUD", "USD", "NZD", "GBP", "EUR", "CAD", "SGD", "JPY", "CNY", "HKD"];

const NUM = String.raw`\d{1,3}(?:[, \u00a0]\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?`;
const PREFIX = String.raw`AUD|USD|NZD|GBP|EUR|CAD|SGD|HKD|A\$|AU\$|US\$|NZ\$|C\$|S\$|HK\$|\$|£|€|¥`;
const MONEY = new RegExp(
  String.raw`(?<![\w.])(${PREFIX})\s?(?:\$\s?)?(${NUM})(?![\d]|[.,]\d)(?:\s?(AUD|USD|NZD|GBP|EUR|CAD|SGD|HKD)\b)?`,
  "gi",
);

export interface MoneyMatch {
  cents: number;
  currency: Currency | null;
  index: number;
  raw: string;
}

export function normaliseCurrency(value: unknown): Currency | null {
  if (typeof value !== "string") return null;
  const v = value.trim().toUpperCase();
  const map: Record<string, Currency> = {
    "A$": "AUD", "AU$": "AUD", "US$": "USD", "NZ$": "NZD", "C$": "CAD", "S$": "SGD", "HK$": "HKD",
    "£": "GBP", "€": "EUR", "¥": "JPY",
  };
  if (map[v]) return map[v];
  return CODES.includes(v as Currency) ? (v as Currency) : null;
}

/** Converts a decimal string to cents without floating point. Returns null for anything ambiguous. */
export function decimalToCents(value: string): number | null {
  const v = value.replace(/[\s\u00a0]/g, "");
  let clean: string;
  if (/^\d+(\.\d+)?$/.test(v)) clean = v;
  else if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(v)) clean = v.replace(/,/g, "");
  else return null; // "1.299,00" and similar are not Australian formats; do not guess.
  const [whole = "0", frac = ""] = clean.split(".");
  if (frac.length > 2 && /[1-9]/.test(frac.slice(2))) return null;
  const cents = Number(whole) * 100 + Number((frac + "00").slice(0, 2));
  return Number.isSafeInteger(cents) ? cents : null;
}

/** Parses a price that is already known to be a price, such as a JSON-LD `price` field. */
export function parsePriceValue(value: unknown): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    return Math.round(value * 100);
  }
  if (typeof value !== "string") return null;
  const s = value.trim();
  const bare = decimalToCents(s);
  if (bare !== null) return bare > 0 ? bare : null;
  const found = findMoney(s);
  return found.length === 1 ? found[0]!.cents : null;
}

/** Finds every currency amount in visible text. A bare number is never treated as money. */
export function findMoney(text: string): MoneyMatch[] {
  const out: MoneyMatch[] = [];
  for (const m of text.matchAll(MONEY)) {
    const cents = decimalToCents(m[2]!);
    if (cents === null || cents <= 0) continue;
    out.push({
      cents,
      currency: normaliseCurrency(m[3]) ?? normaliseCurrency(m[1]),
      index: m.index,
      raw: m[0],
    });
  }
  return out;
}

export function discountPct(current: number, original: number | null): number | null {
  if (!original || original <= current || current <= 0) return null;
  return Math.round(((original - current) / original) * 1000) / 10;
}

export function formatAud(cents: number, currency: string = "AUD"): string {
  return new Intl.NumberFormat("en-AU", { style: "currency", currency }).format(cents / 100);
}
