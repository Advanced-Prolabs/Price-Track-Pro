import type { PriceKind } from "./types";

/**
 * Rules read the words around an amount. Order matters: the most specific meaning wins,
 * so "4 payments of $50" is an instalment even when it sits beside "now".
 */
const BEFORE: [PriceKind, RegExp][] = [
  ["instalment", /(\d+\s*(x|×|payments?|instal?lments?|fortnightly|weekly)(\s+(payments?|instal?lments?))?(\s+of)?|(payments?|instal?lments?)\s+(of|from)|from only|pay (just|only)|afterpay|zip ?pay|zip money|klarna|humm|latitude|interest[- ]free|finance from)[^$]{0,24}$/i],
  ["delivery", /(?<!free )(?<!free standard )(delivery|shipping|postage|freight|deliver(ed)? (for|from)|installation|removal)[^$.]{0,30}$/i],
  ["delivery", /(orders? over|spend|spend over|minimum (spend|order))\s*$/i],
  ["saving", /(save|saving|you save|discount( of)?|cash ?back( of)?|bonus|gift card( of)?|credit( of)?|worth|valued at|trade[- ]in( up to)?|up to)\s*:?\s*$/i],
  ["original", /(rrp|r\.r\.p\.?|was|were|original(ly)?( price)?|list price|before|regular( price)?|ticket(ed)?( price)?|compare at|usually|normally)\s*:?\s*$/i],
  ["member", /(member('?s)?( only)?( price)?|club( price)?|perks|vip|loyalty|with membership|rewards price|onepass|prime)\s*:?\s*$/i],
  ["coupon", /(with (code|coupon|voucher)|after (coupon|code|cash ?back)|use code \w+|promo code \w+)[^$]{0,20}$/i],
  ["subscription", /(subscribe( & save| and save)?|subscription|plan from|per month|monthly)\s*:?\s*$/i],
  ["bundle", /(bundle( price| deal)?|package( price| deal)?|buy \d+ for|\d+ for|kit price|when bought together)\s*:?\s*$/i],
  ["used", /(refurb(ished)?|used|second[- ]hand|pre[- ]?owned|open box|renewed)( from| price)?\s*:?\s*$/i],
];

const AFTER: [PriceKind, RegExp][] = [
  ["instalment", /^\s*(\/|per|a|each)?\s*(week|wk|fortnight)\b/i],
  ["instalment", /^\s*(x|×)\s*\d+|^\s*(fortnightly|weekly|today and)/i],
  ["subscription", /^\s*(\/|per|a|each|p\/?)?\s*(month|mth|mo)\b|^\s*pm\b/i],
  ["saving", /^\s*(off|cash ?back|bonus|gift card|discount|credit|saving)\b(?!\s*:?\s*A?\$)/i],
  ["delivery", /^\s*(delivery|shipping|postage|freight)\b(?!\s*:?\s*A?\$)/i],
  ["original", /^\s*rrp\b(?!\s*:?\s*A?\$)/i],
  ["member", /^\s*(for|with)?\s*(members?|club|onepass|prime)\b(?!( price)?\s*:?\s*A?\$)/i],
  ["coupon", /^\s*(with|using|after)\s+(code|coupon|voucher)/i],
  ["range", /^\s*(-|–|—|to)\s*(A?\$|AUD)/i],
];

export function classifyContext(before: string, after: string): PriceKind {
  const b = before.replace(/\s+/g, " ").slice(-90);
  const a = after.replace(/\s+/g, " ").slice(0, 40);
  for (const [kind, re] of AFTER) if (re.test(a)) return kind;
  for (const [kind, re] of BEFORE) if (re.test(b)) return kind;
  if (/(A?\$|AUD)\s?[\d,.]+\s*(-|–|—|to)\s*$/i.test(b)) return "range";
  if (/(now|sale|special|clearance|deal|today'?s? price|promo(tional)? price)\s*:?\s*$/i.test(b)) return "sale";
  return "unknown";
}

/** Class and id names are hints, used only when the words say nothing. */
export function classifyAttributes(attrs: string): PriceKind {
  const a = attrs.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase();
  if (/(related|recommend|recently|also-?(bought|like)|upsell|cross-?sell|carousel|accessor|sponsored|similar|frequently|minicart|mini-cart|cart-drawer|basket|search-result)/.test(a)) return "related";
  if (/(afterpay|zip-?pay|klarna|humm|instal|finance|laybuy|repayment)/.test(a)) return "instalment";
  if (/(shipping|delivery|freight)/.test(a)) return "delivery";
  if (/(was-?price|price-?was|old-?price|rrp|list-?price|compare|strike|regular-price|original|ticket-price|price--?old)/.test(a)) return "original";
  if (/(saving|save-|discount-(amount|badge)|cashback)/.test(a)) return "saving";
  if (/(member|club|loyalty|perks)/.test(a)) return "member";
  if (/(coupon|voucher)/.test(a)) return "coupon";
  if (/(bundle|package-deal)/.test(a)) return "bundle";
  if (/(refurb|pre-?owned|used-price)/.test(a)) return "used";
  if (/(subscri)/.test(a)) return "subscription";
  if (/(sale-?price|price-?sale|special-?price|now-?price|price-?now|offer-price)/.test(a)) return "sale";
  if (/(current-?price|price-?current|final-?price|product-?price|price-?value|selling-?price)/.test(a)) return "current";
  return "unknown";
}
