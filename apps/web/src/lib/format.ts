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
export const every = (min: number) => min % 1440 === 0 ? (min === 1440 ? "once a day" : `every ${min / 1440} days`) : min % 60 === 0 ? `every ${min / 60} hours` : `every ${min} minutes`;
export const change = (from: number | null, to: number | null) => from && to && from !== to ? Math.round(((to - from) / from) * 1000) / 10 : null;

export const STOCK: Record<string, string> = { in_stock: "In stock", out_of_stock: "Out of stock", preorder: "Pre-order", backorder: "Back order", limited: "Low stock", unknown: "Stock not shown" };

export const REASONS: Record<string, string> = {
  robots_disallowed: "This store asks automated tools not to read this page, so we can't track it.",
  policy_restricted: "Tracking is switched off for this store.",
  access_denied: "This store refused our automated check, so we stopped.",
  challenge: "This store asked for a human check, so we stopped.",
  login_required: "This page needs a sign-in, so we can't read it.",
  rate_limited: "This store asked us to slow down. We'll try again later.",
  blocked_recently: "This store recently refused our checks. Try again tomorrow.",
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
  unsupported_content: "This link isn't a web page.",
  worker_unavailable: "Price checks are not running right now. Try again later.",
  internal: "Something went wrong on our side. Try again, or contact support if it keeps happening.",
};
export const reason = (r: string | null | undefined) => REASONS[r ?? ""] ?? "We couldn't read this page.";

/** What the last check means for the price on screen. */
export function health(l: Pick<Listing, "last_status" | "last_reason" | "last_confirmed_at">): { tone: "ok" | "warn" | "wait"; text: string } {
  switch (l.last_status) {
    case null: case undefined: return { tone: "wait", text: "Waiting for the first check" };
    case "confirmed": return { tone: "ok", text: "Confirmed" };
    case "probable": return { tone: "warn", text: "Likely price, not confirmed yet" };
    case "price_changed_unexpectedly": return { tone: "warn", text: "Unusual new price, checking again" };
    case "product_unavailable": return { tone: "warn", text: "Unavailable at this store" };
    case "unverified": return { tone: "warn", text: "Latest price could not be verified" };
    default: return { tone: "warn", text: reason(l.last_reason) };
  }
}

export function best(m: Monitored): Listing | null {
  const ls = m.monitored_listings.map((x) => x.listing).filter((l) => l.current_cents !== null);
  return ls.sort((a, b) => Number(a.stock === "out_of_stock") - Number(b.stock === "out_of_stock") || a.current_cents! - b.current_cents!)[0] ?? null;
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
  cancel_subscription_first: "Cancel your paid plan first, then delete your account.", administrator_account: "Remove this account's administrator role before deleting it.", preview_not_ready: "This check has not finished yet.",
};
export const friendly = (m: string | undefined | null) => ERRORS[m ?? ""] ?? "That didn't work. Try again, or contact support if it keeps happening.";
