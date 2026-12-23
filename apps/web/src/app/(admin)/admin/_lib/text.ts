/** Wording for administrators, and small conversions that are easy to get wrong. */
const ERRORS: Record<string, string> = {
  forbidden: "Your role doesn't allow this.", reason_required: "Give a reason. It is kept in the audit log.", own_account: "You can't do this to your own account. Ask another administrator.", administrator_protected: "Only a super administrator can change another administrator's account.",
  not_found: "That record no longer exists.", no_change: "Nothing to change. Someone may have done it already.", bad_input: "Check the values and try again.", bad_days: "Enter between 1 and 365 days.", bad_date: "Choose valid dates.", trial_exists: "This customer has already had a trial. Extend it instead.",
  trial_other_account: "Another account already used a trial with this email address. Grant a plan instead.", trial_revoked: "This trial was revoked. Restore it first.", no_trial: "This customer has no trial. Grant one instead.", email_not_verified: "The customer needs to confirm their email address first.",
  has_paid_plan: "This customer pays for a plan. Changes to it go through billing.", no_grant: "There is no granted plan to end.", answer_required: "Write an answer before marking this as answered.", trial_plan_is_free: "The trial plan has to stay free and visible.", code_taken: "That code is already in use.",
  not_refundable: "Only a paid invoice can be refunded.", refund_too_large: "That is more than is left to refund.", review_needed: "To mark a store as allowed, add the address of its terms and what you found.", unreviewed_limits: "An unreviewed store can be checked one page at a time.",
  session_dependent: "This request needs a customer's own sign-in or session, so it can never be used for automatic checks.", bad_template: "The address has to use this request's own website over https, and contain {sku}, {gtin} or {slug}.", bad_mapping: "Say where the price is in the answer, and whether it is in dollars or cents.", no_proof: "These rules haven't agreed with any page yet.",
  not_retryable: "This can't be run again.", check_not_possible: "A check is already queued, or this store is switched off or refusing checks.", not_cancellable: "Only a waiting scheduled check can be cancelled.", not_aud: "Only Australian dollar prices can be approved.", setting_locked: "This setting can't be changed here.",
  no_such_account: "No confirmed account has that email address.", lawyer_required: "Enter the name of the lawyer who approved this version.", bad_version: "Use a version such as 1.0, without “draft”.", version_used: "That version was already published. Use a new number.",
  bad_abn: "That ABN isn't valid. Check the 11 digits against the ABN record.", gst_needs_details: "Replace all the made-up details before turning GST on.", business_placeholder: "The business details in Configuration are still made up. Replace them first, because the documents show them.",
  administrator_account: "This person is an administrator. Remove their role in Security and audit first.", cancel_plan_first: "Cancel their paid plan first, so they aren't charged again.", email_mismatch: "That isn't the email address on this account.", bad_email: "Enter a valid email address.", email_taken: "Another account uses that email address.", owner_plan: "The owner's free access can't be sold, granted or changed.", limit_products: "Their plan has no room for another active product.", limit_listings: "This product has more stores than their plan allows.", no_active_plan: "They need an active plan or trial first.",
  bad_password: "Use 10 to 72 characters for the password.",
  incident_incomplete: "Something is missing. A decision needs reasons, a notified breach needs the date the OAIC was told, and a log entry can only be closed after a decision.", incident_closed: "This entry is closed and can't be changed.", rate_limited: "Too many tries for this customer today.",
  basis_required: "Write down why we may use this source, such as the agreement and its date.", confirm_product: "Check that it is the same product, model and option, and tick the box.", bad_time: "Enter when you saw the price. It has to be within the last two days.",
  store_closed: "This store is switched off, restricted or refusing checks, so it isn't opened here. Look at it in your own browser and enter the price by hand.", wrong_store: "That address doesn't belong to this store. Use its full https address.", reader_offline: "The price reader isn't running, so no browser can be opened.", session_busy: "Someone already has the visible browser open. Only one can run at a time.", session_over: "This browser has closed.", not_yours: "Only the person who opened this browser can use it.", too_fast: "Wait for the last step to finish.",
  unknown_store: "We don't know this store yet. Study it first, under Stores.", checker_old: "The price checker that is running is an older version. Update it, then try again.", diagnosis_limit: "This store has had 12 of these visits in the last day. Try again tomorrow.", other_store_file: "That file is from another website. Save it while this store's page is open.",
  page_not_saved: "The page hasn't been saved yet. Choose “Read this page” first.", other_page: "The browser has moved to another page, so this price can't be saved for the product.", check_running: "A check for this page is running. Try again in a minute.", not_tested: "This version can't be switched on yet. It has to pass on at least three different products and fail on none.", no_test_pages: "There are no pages to test on. Enter some product addresses from this store.",
};
export const adminError = (m: string | undefined | null) => ERRORS[m ?? ""] ?? "That didn't work. Try again, and check System health if it keeps happening.";

const TZ = "Australia/Sydney";
/** Reads a date and time typed as Sydney time. Asks the calendar for the offset, so daylight saving is right. */
export function sydneyToIso(local: string): string | null {
  const m = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}))?/.exec(local); if (!m) return null;
  const wall = Date.parse(`${m[1]}T${m[2] ?? "00:00"}:00Z`); if (Number.isNaN(wall)) return null;
  const offset = (t: number) => Date.parse(`${new Date(t).toLocaleString("sv-SE", { timeZone: TZ }).replace(" ", "T")}Z`) - Math.floor(t / 1000) * 1000;
  let t = wall - offset(wall); t = wall - offset(t);
  return new Date(t).toISOString();
}
export const sydneyLocal = (iso: string | null | undefined) => iso ? new Date(iso).toLocaleString("sv-SE", { timeZone: TZ }).slice(0, 16).replace(" ", "T") : "";
export const today = (plusDays = 0) => new Date(Date.now() + plusDays * 864e5).toLocaleDateString("en-CA", { timeZone: TZ });

/** Turns typed dollars into cents without floating point surprises. */
export function cents(v: FormDataEntryValue | null): number | null {
  const m = /^\$?(\d{1,6})(?:\.(\d{1,2}))?$/.exec(String(v ?? "").trim().replace(/,/g, "")); return m ? Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0")) : null;
}
/** A cell that starts with = + - or @ would run as a formula in a spreadsheet. */
export function csv(rows: Record<string, unknown>[], columns: string[]): string {
  const cell = (v: unknown) => { let s = v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v); if (/^[=+\-@\t\r]/.test(s) && typeof v !== "number") s = `'${s}`; return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [columns.join(","), ...rows.map((r) => columns.map((c) => cell(r[c])).join(","))].join("\r\n") + "\r\n";
}
export const words = (s: string | null | undefined) => { const t = (s ?? "").replace(/[_.]/g, " "); return t.charAt(0).toUpperCase() + t.slice(1); };
export const bytes = (n: number) => n > 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n > 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`;
export const seconds = (ms: number | null) => ms === null ? "None yet" : ms < 950 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
export const percent = (part: number, whole: number) => whole ? `${Math.round((part / whole) * 1000) / 10}%` : "None yet";
export const count = (n: number | null | undefined) => (n ?? 0).toLocaleString("en-AU");
export const PAGE = 50;
export const pageOf = (v: string | undefined) => Math.min(Math.max(Math.trunc(Number(v)) || 1, 1), 10_000);

/** Why a page needs a person. */
export const TASK: Record<string, [string, string]> = {
  new_store: ["New store", "Nobody has confirmed how to read this store yet."], ambiguous_price: ["Unclear price", "The page shows prices that disagree."], product_mismatch: ["Different product", "The page seems to show another product or option."], page_changed: ["Page design changed", "The page no longer looks like the ones that were read well."],
  restricted_access: ["Store refused", "The store asked for a human check, a sign-in, or refused. Checks stop there."], failed_extraction: ["Can't read page", "Several checks in a row found no price."], adapter_update: ["New way to read a store", "A suggestion is being tested or waits for approval."],
};
export const SUPPORT: Record<string, ["ok" | "warn" | "bad" | "plain", string]> = { supported: ["ok", "Read reliably"], review: ["warn", "Needs review"], closed: ["bad", "Can't be checked"], untested: ["plain", "Not tested"] };
export const ENDED: Record<string, string> = { closed: "You closed this browser.", time_limit: "The browser closed because its time ran out.", idle: "The browser closed because it wasn't used.", browser_stopped: "The browser stopped working. Open a new one.", reader_unavailable: "The price reader didn't answer. Check that it is running, then open a new one.", store_closed: "The store was switched off or refused before the page opened.", page_not_allowed: "The store's own rules don't allow this page.", page_did_not_open: "The page didn't open.", timeout: "The page took too long to open.", no_free_browser: "Every browser is busy with price checks. Try again in a minute.", session_busy: "Another visible browser is still closing. Try again in a minute.", browser_did_not_start: "The browser couldn't start. Check the price reader." };
export const ended = (r: string | null) => r?.startsWith("store_refused") ? "The store asked for a human check, a sign-in, or refused. We don't answer those, so the browser closed and checks at this store have stopped." : ENDED[r ?? ""] ?? "This browser has closed.";
export const minutes = (m: number) => (m % 1440 === 0 && m > 1440 ? `${m / 1440} days` : m % 60 === 0 && m >= 60 ? `${m / 60} ${m === 60 ? "hour" : "hours"}` : m > 180 ? `${Math.round(m / 60)} hours` : `${m} minutes`);
export const usd = (v: number) => new Intl.NumberFormat("en-AU", { style: "currency", currency: "USD", maximumFractionDigits: v < 1 ? 4 : 2 }).format(v);

/** What Supabase's sign-in log calls each event. */
export const SIGN_IN: Record<string, string> = { login: "Signed in", logout: "Signed out", user_signedup: "Created an account", user_confirmation_requested: "Asked for a confirmation email", user_recovery_requested: "Asked for a password reset", user_updated_password: "Changed their password", user_modified: "Account changed", user_deleted: "Account deleted", user_repeated_signup: "Tried to register again", user_reauthenticate_requested: "Asked for a security code", factor_in_progress: "Started setting up two-step sign-in", challenge_created: "Asked for a two-step code", verification_attempted: "Entered a two-step code", factor_deleted: "Removed two-step sign-in", generate_recovery_codes: "Created recovery codes" };
/** Browser and system from the text a browser sends. A guess, good enough to recognise a device. */
export function deviceName(ua: string | null): string {
  if (!ua) return "Unknown device"; const pick = (l: [RegExp, string][]) => l.find(([r]) => r.test(ua))?.[1];
  const b = pick([[/Edg\//, "Edge"], [/OPR\//, "Opera"], [/SamsungBrowser/, "Samsung Internet"], [/Firefox|FxiOS/, "Firefox"], [/Chrome|CriOS/, "Chrome"], [/Safari/, "Safari"]]), o = pick([[/iPhone|iPad/, "iPhone or iPad"], [/Android/, "Android"], [/Windows/, "Windows"], [/Mac OS X/, "Mac"], [/Linux/, "Linux"]]);
  return b && o ? `${b} on ${o}` : b ?? o ?? "Unknown device";
}
