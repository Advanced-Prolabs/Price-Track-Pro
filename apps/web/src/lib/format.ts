import type { Listing, Monitored, Rule } from "./types";

const TZ = "Australia/Sydney";
export const money = (cents: number | null | undefined, digits?: 0) => cents == null ? "No price yet"
  : new Intl.NumberFormat("en-AU", { style: "currency", currency: "AUD", ...(digits === 0 || cents % 100 === 0 ? { maximumFractionDigits: 0, minimumFractionDigits: 0 } : {}) }).format(cents / 100);
export const dateTime = (iso: string | null | undefined, tz = TZ) => iso ? new Intl.DateTimeFormat("en-AU", { timeZone: tz, day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(iso)) : "Never";
export const date = (iso: string | null | undefined, tz = TZ) => iso ? new Intl.DateTimeFormat("en-AU", { timeZone: tz, day: "numeric", month: "short", year: "numeric" }).format(new Date(iso)) : "";
export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "not checked yet";
  const m = Math.round((now - new Date(iso).getTime()) / 60_000);
  if (m < 1) return "just now"; if (m < 60) return `${m} min ago`; if (m < 1440) return `${Math.round(m / 60)} hr ago`;
  const d = Math.round(m / 1440); return d === 1 ? "yesterday" : `${d} days ago`;
}
/** How long until a time that is still to come. */
export function until(iso: string, now = Date.now()): string { const m = Math.round((new Date(iso).getTime() - now) / 60_000); return m < 1 ? "in a moment" : m < 60 ? `in ${m} min` : m < 1440 ? `in ${Math.round(m / 60)} hr` : m < 2880 ? "tomorrow" : `in ${Math.round(m / 1440)} days`; }
export const every = (min: number) => min % 1440 === 0 ? (min === 1440 ? "once a day" : `every ${min / 1440} days`) : min === 60 ? "every hour" : min % 60 === 0 ? `every ${min / 60} hours` : `every ${min} minutes`;
export const change = (from: number | null, to: number | null) => from && to && from !== to ? Math.round(((to - from) / from) * 1000) / 10 : null;

export const STOCK: Record<string, string> = { in_stock: "In stock", out_of_stock: "Out of stock", preorder: "Pre-order", backorder: "Back order", limited: "Low stock", unknown: "Stock not shown" };

export const REASONS: Record<string, string> = {
  robots_disallowed: "This store asks automated tools not to read this page, so we can't track it.",
  policy_restricted: "This store doesn't allow automatic checks, or we have switched them off.",
  access_denied: "This store refused our automated check, so we stopped.",
  challenge: "This store asked for a human check, so we stopped.",
  login_required: "This page needs a sign-in, so we can't read it.",
  rate_limited: "This store asked us to slow down. We'll try again later.",
  blocked_recently: "This store refused our last check, so we're waiting before we ask again.",
  not_found: "This page no longer exists. Check the link.",
  not_a_product_page: "This doesn't look like a page for one product. Open the product itself and copy that link.",
  no_price: "We couldn't find a price on this page.",
  ambiguous_price: "The page shows prices that disagree, so we can't be sure which one is right.",
  variant_not_found: "The option you chose is no longer listed.",
  variant_required: "This product comes in options with different prices. Choose the one you want.",
  timeout: "The store took too long to answer. Try again in a few minutes.",
  network_error: "We couldn't reach this store. Try again in a few minutes.",
  server_error: "The store is having problems. Try again later.",
  unsafe_url: "We can't open this link. Use the full address of a public product page.",
  too_large: "This page is too large for us to read.",
  browser_crash: "The page stopped our browser. Try again in a few minutes.",
  navigation_failed: "The link doesn't lead to a page. Check the address.",
  render_failed: "The page didn't finish loading.",
  consent_required: "The store's cookie notice is in the way of the price.",
  unsupported_content: "This link isn't a web page.",
  worker_unavailable: "Price checks weren't running, so this page was never opened. Paste the link again when they are.",
  internal: "Something went wrong on our side. Try again, or contact support if it keeps happening.",
};
export const reason = (r: string | null | undefined) => REASONS[r ?? ""] ?? "We couldn't read this page.";

/** Reasons that mean the store itself said no. */
export const UNAVAILABLE = ["robots_disallowed", "policy_restricted", "access_denied", "challenge", "login_required", "rate_limited", "blocked_recently"];
type State = "active" | "searched" | "pending" | "unavailable" | "trouble" | "gone" | "delayed";
/** Whether this page is really being monitored, in words. Monitoring is never claimed before a price is confirmed, or while checks fail. */
export function stateOf(l: Pick<Listing, "last_status" | "last_reason" | "last_confirmed_at" | "last_checked_at" | "current_cents" | "monitoring_state" | "research">): { state: State; tone: "ok" | "warn" | "wait"; text: string; detail: string | null } {
  const s = (l.monitoring_state ?? (l.last_status === "blocked" ? "unavailable" : !l.last_confirmed_at ? "pending" : l.last_status === "product_unavailable" ? "gone" : l.last_status === "confirmed" ? "active" : "trouble")) as State, from = l.current_cents !== null ? ` The price shown was confirmed ${ago(l.last_confirmed_at)}.` : "";
  switch (["capture", "assisted", "refresh", "recapture"].includes(s) ? "unavailable" : s) { // Words of a database that still has customer capture.
    case "active": return { state: "active", tone: "ok", text: "Monitoring", detail: null };
    case "pending": return { state: "pending", tone: "wait", text: "Verification pending", detail: !l.last_checked_at ? "Waiting for the first look at this page." : l.last_status === "probable" || l.last_status === "unverified" && !l.last_reason ? "We saw a price but can't confirm it yet. We'll keep checking." : `${reason(l.last_reason)} We'll keep trying.` };
    case "searched": return { state: "searched", tone: "wait", text: "Price found by search", detail: `${l.last_reason ? reason(l.last_reason) : REASONS.policy_restricted!} So we searched for its price instead.${from}` };
    case "unavailable": return { state: "unavailable", tone: "warn", text: "Can't be tracked", detail: (UNAVAILABLE.includes(l.last_reason ?? "") ? reason(l.last_reason) : REASONS.policy_restricted!) + from };
    case "gone": return { state: "gone", tone: "warn", text: "Not available at this store", detail: `The store no longer offers this page.${from}` };
    case "delayed": return { state: "delayed", tone: "warn", text: "Checks are running late", detail: from.trim() || null };
    default: return { state: "trouble", tone: "warn", text: "Last check failed", detail: (l.last_status === "price_changed_unexpectedly" ? "The store shows an unusual new price, so we're checking it again." : l.last_reason ? reason(l.last_reason) : "The latest price couldn't be confirmed.") + from };
  }
}

/** How a price was found, in words. The codes are those in the price history. */
export const EVIDENCE_WORDS: Record<string, string> = { DIRECT_CONFIRMED: "Confirmed at the store", GOOGLE_SHOPPING_LISTED: "Listed in Google Shopping", GOOGLE_INDEXED_PRICE: "Shown in Google's results", MULTI_SOURCE_CORROBORATED: "Several results agree", INDICATIVE: "Indication only", UNVERIFIED: "Unverified" };
/** How a search ended without a price. */
export const RESEARCH_WORDS: Record<string, string> = {
  GOOGLE_SEARCH_UNAVAILABLE: "Google Search didn't answer. We'll try again later.", NO_RELEVANT_RESULTS: "Google showed no page of this store for this product.", NO_EXPLICIT_PRICE: "The store's page came up, but without a clear price.",
  PRODUCT_MISMATCH: "Only similar products came up, not this exact one.", CONFLICTING_PRICES: "The results showed different prices, so we can't tell which one is right.", STALE_PRICE: "The only price we found is too old to trust.", UNVERIFIED: "The only price we found is too uncertain to show.", RESEARCH_FAILED: "The search didn't finish. We'll try again later.",
};
/** The price a search found, while it is newer than any price read at the store and still fresh enough to show. */
export const foundPrice = (l: Pick<Listing, "research" | "last_confirmed_at">, now = Date.now()) => { const p = l.research?.price; return p && Date.parse(p.at) > Date.parse(l.last_confirmed_at ?? "1970-01-01") && now - Date.parse(p.at) < 14 * 864e5 ? p : null; };

/** For a page that can't be read: whether the same model is followed at other stores, in words. */
export function elsewhereText(l: Pick<Listing, "elsewhere" | "retailer">, others: string[]): string | null {
  const s = l.elsewhere?.state, own = `${l.retailer?.name ?? "This store"}'s own price isn't available`;
  if (others.length) return `${own}. We follow the same product at ${others.join(" and ")} instead.`;
  return s === "LOOKING" || s === "FOUND" ? `${own}. We're looking for model ${l.elsewhere!.model} at stores that allow our checks.` : s === "NOT_FOUND" ? `${own}, and none of the stores we can read lists this exact model. Paste a link from another store to add it.` : s === "NO_MODEL" ? `${own}, and its link shows no model number, so we can't look for the same product by ourselves. Paste a link from another store to add it.` : null;
}

export function best(m: Monitored): Listing | null {
  // A store that can't be read has only an old price, so it comes after those that can.
  const ls = m.monitored_listings.map((x) => x.listing).filter((l) => l.current_cents !== null), closed = (l: Listing) => ["unavailable", "searched"].includes(stateOf(l).state);
  return ls.sort((a, b) => Number(closed(a)) - Number(closed(b)) || Number(a.stock === "out_of_stock") - Number(b.stock === "out_of_stock") || a.current_cents! - b.current_cents!)[0] ?? null;
}

export const RULE_TYPES: { value: string; label: string; needs: "cents" | "pct" | null; advanced?: boolean }[] = [
  { value: "price_below", label: "Price falls below", needs: "cents" }, { value: "price_above", label: "Price rises above", needs: "cents" }, { value: "drop_pct", label: "Price drops by more than", needs: "pct" },
  { value: "rise_pct", label: "Price rises by more than", needs: "pct" }, { value: "back_in_stock", label: "Comes back in stock", needs: null }, { value: "new_low", label: "Hits a new lowest price", needs: null, advanced: true },
  { value: "cheapest_retailer", label: "A store becomes the cheapest", needs: null, advanced: true }, { value: "discount_pct", label: "Advertised discount reaches", needs: "pct", advanced: true },
];
export function ruleText(r: Rule, retailer?: string): string {
  const t = RULE_TYPES.find((x) => x.value === r.type)?.label ?? r.type;
  const v = r.threshold_cents ? ` ${money(r.threshold_cents)}` : r.threshold_pct ? ` ${Number(r.threshold_pct)}%` : "";
  const since = ["drop_pct", "rise_pct"].includes(r.type) ? (r.baseline === "start" ? " since you started tracking" : " in one change") : "";
  const where = r.type === "cheapest_retailer" ? ` (${retailer ?? "chosen store"})` : r.scope === "listing" ? ` at ${retailer ?? "one store"}` : r.scope === "all" ? " at every store" : r.scope === "cheapest" ? " at the cheapest store" : "";
  return `${t}${v}${since}${where}`;
}

const ERRORS: Record<string, string> = {
  no_active_plan: "You need an active trial or plan to do this.", limit_products: "You've reached the number of products in your plan. Pause one or change plan.", limit_listings: "You've reached the number of stores per product in your plan.",
  limit_rules: "A product can have up to 20 alerts.", plan_advanced_rules: "This alert type is part of the Pro and Premium plans.", plan_sms: "SMS alerts are part of the Pro and Premium plans.", rate_limited: "Too many tries. Wait a while and try again.",
  bad_url: "Enter the full address of a public product page, starting with https://", trial_already_used: "A free trial has already been used with this email address.", email_not_verified: "Confirm your email address first.",
  terms_not_accepted: "Accept the current terms and privacy policy first.", trials_closed: "Free trials are not open right now.", phone_not_verified: "Verify your mobile number first.", bad_phone: "Enter an Australian mobile number, such as 0412 345 678.",
  research_off: "Price search isn't available right now. Try again later.", research_limit: "This product has been searched enough for today. Try again tomorrow.", research_busy: "This page is already being looked at. Give it a minute.",
  cancel_subscription_first: "Cancel your paid plan first, then delete your account.", administrator_account: "Remove this account's administrator role before deleting it.", preview_not_ready: "This check has not finished yet.",
};
export const friendly = (m: string | undefined | null) => ERRORS[m ?? ""] ?? "That didn't work. Try again, or contact support if it keeps happening.";
