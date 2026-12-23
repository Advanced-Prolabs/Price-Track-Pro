import { parsePriceValue } from "./money";

/**
 * What one visit to a product page looked like from the inside, and how two visits differ. It explains why a page
 * could or couldn't be read. It has no way to hide what our browser is, or to try again at a store that said no.
 * Nothing here needs cheerio, so the admin area can run it in a person's own browser.
 */

// Cleaning ----------------------------------------------------------------------------------------------------------------
const SECRET_RUN = /[A-Za-z0-9+/_=]{24,}/, PERSONAL_PATH = /^(accounts?|orders?|customers?|users?|members?|profile|cart|carts|basket|baskets|checkout|session|sessions|token|auth)$/i;
const isToken = (s: string) => SECRET_RUN.test(s) && /\d/.test(s) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/i.test(s) || /^eyJ/.test(s);
/** A path without anything that could identify a person or open an account. */
export function cleanPath(pathname: string): string {
  let personal = false;
  return pathname.split("/").map((raw) => {
    let s = raw.replace(/;.*$/, ""); try { s = decodeURIComponent(s); } catch { /* keep it as it is */ }
    if (s.includes("@") || isToken(s) || personal && /\d/.test(s)) return "*";
    if (PERSONAL_PATH.test(s)) personal = true;
    return s.replace(/[^\w.~\-*+,()[\]:]/g, "_").slice(0, 100);
  }).join("/").slice(0, 300);
}
/** The names of the parameters, never their values. */
const keysOf = (u: URL) => [...new Set([...u.searchParams.keys()].filter((k) => /^[\w.\-[\]:]{1,40}$/.test(k) && !isToken(k)))].slice(0, 15);
/** Text from a page or its console, without addresses of people, long codes, card numbers or address parameters. */
export function cleanText(text: string, max = 300): string {
  return text.replace(/\s+/g, " ").slice(0, 4000)
    .replace(/\bhttps?:\/\/[^\s"'<>)]+/gi, (m) => { try { const u = new URL(m); return `${u.protocol}//${u.host}${cleanPath(u.pathname)}`; } catch { return "[address]"; } })
    .replace(/[^\s@"'<>=]+@[^\s@"'<>]+\.[a-z]{2,}/gi, "[email]")
    .replace(/\b(bearer|token|password|passwd|secret|session|cookie|authorization|api[-_ ]?key)(["']?\s*[:=]\s*["']?|\s+)[^\s"',;]+/gi, "$1 [removed]")
    .replace(/(?<![\d.])\+?\d(?:[ -]?\d){11,18}(?!\d)/g, "[number]")
    .replace(/[A-Za-z0-9+/_=-]{24,}/g, (m) => (/\d/.test(m) && isToken(m.replace(/-/g, "")) ? "[code]" : m))
    .trim().slice(0, max);
}
const hostOf = (u: string) => { try { return new URL(u).hostname.toLowerCase(); } catch { return ""; } };
const SECOND = /^(com|net|org|edu|gov|asn|id|co)$/;
/** The part of a host that belongs to one owner: shop.example.com.au and api.example.com.au are both example.com.au. */
export const siteOf = (host: string) => { if (/^[\d.]+$/.test(host)) return host; const p = host.split("."), n = p.length >= 3 && p.at(-1)!.length === 2 && SECOND.test(p.at(-2)!) ? 3 : 2; return p.slice(-n).join("."); };
export const sameSite = (a: string, b: string) => { const x = siteOf(hostOf(a)); return !!x && x === siteOf(hostOf(b)); };
/** A path with its changing parts replaced, so that one name fits every product. */
export const pathLabel = (pathname: string) => pathname.split("/").map((s) => (/\d/.test(s) && !/^v\d+$/.test(s)) || s.length > 24 ? "*" : s).join("/").slice(0, 80);

// The browser itself ------------------------------------------------------------------------------------------------------
/**
 * Settings and abilities that can change what a page does. Things that only tell one computer from another, such as
 * its graphics card, fonts or a drawn picture, are left out on purpose.
 */
export interface BrowserTraits {
  app: string; automated: boolean | null; languages: string[]; timezone: string; window: string; scale: number; touch: boolean; pointer: string; motion: string; theme: string;
  cookies: boolean; storage: boolean | null; webgl: boolean; h264: boolean; features: string[];
}
/** Runs inside a page, with no helpers, so that our browser and a person's own are measured by the same code. */
export function describeBrowser(): BrowserTraits {
  const w = globalThis as unknown as Record<string, any>, n = w.navigator, d = w.document, ua = String(n.userAgent), own = /PriceTrackPro\/[\d.]+/.exec(ua), m = /(Edg|OPR|Firefox|Chrome|Version)\/(\d+)/.exec(ua.includes("Edg/") ? ua.slice(ua.indexOf("Edg/")) : ua.includes("OPR/") ? ua.slice(ua.indexOf("OPR/")) : ua);
  let webgl = false, storage: boolean | null, h264 = false;
  try { webgl = !!d.createElement("canvas").getContext("webgl"); } catch { /* not there */ }
  try { storage = !!w.localStorage; } catch { storage = null; }
  try { h264 = d.createElement("video").canPlayType('video/mp4; codecs="avc1.42E01E"') !== ""; } catch { /* not there */ }
  const has: [string, boolean][] = [
    ["IntersectionObserver", "IntersectionObserver" in w], ["ResizeObserver", "ResizeObserver" in w], ["WebSocket", "WebSocket" in w], ["WebAssembly", "WebAssembly" in w], ["customElements", "customElements" in w], ["structuredClone", "structuredClone" in w],
    ["BroadcastChannel", "BroadcastChannel" in w], ["popover", "popover" in (w.HTMLElement?.prototype ?? {})], ["viewTransitions", "startViewTransition" in d], ["containerQueries", !!w.CSS?.supports?.("container-type: inline-size")], ["hasSelector", !!w.CSS?.supports?.("selector(:has(a))")],
  ];
  return {
    app: own ? own[0].replace("/", " ") : m ? `${m[1] === "Edg" ? "Edge" : m[1] === "OPR" ? "Opera" : m[1] === "Version" ? "Safari" : m[1]} ${m[2]}` : "Unknown", automated: typeof n.webdriver === "boolean" ? n.webdriver : null,
    languages: [...(n.languages ?? [])].slice(0, 5), timezone: String(Intl.DateTimeFormat().resolvedOptions().timeZone), window: `${w.innerWidth}×${w.innerHeight}`, scale: Math.round(Number(w.devicePixelRatio ?? 1) * 100) / 100, touch: Number(n.maxTouchPoints ?? 0) > 0,
    pointer: w.matchMedia("(pointer: fine)").matches ? "fine" : w.matchMedia("(pointer: coarse)").matches ? "coarse" : "none", motion: w.matchMedia("(prefers-reduced-motion: reduce)").matches ? "reduced" : "full", theme: w.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
    cookies: n.cookieEnabled === true, storage, webgl, h264, features: has.filter((f) => f[1]).map((f) => f[0]),
  };
}

// Requests ----------------------------------------------------------------------------------------------------------------
export interface VisitRequest { method: string; host: string; path: string; keys: string[]; type: string; status: number | null; ms: number | null; bytes: number | null; /** Belongs to the store, not to somebody else. */ own: boolean; /** Why there was no answer. "skipped" means that we left it out on purpose. */ failed: string | null; json: boolean }
export const MAX_REQUESTS = 300;
export function cleanRequest(url: string, page: string, x: Partial<Omit<VisitRequest, "host" | "path" | "keys" | "own">>): VisitRequest | null {
  let u: URL; try { u = new URL(url); } catch { return null; } if (!/^https?:$/.test(u.protocol)) return null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
  return { method: /^[A-Z]{3,10}$/.test(x.method ?? "") ? x.method! : "GET", host: u.host.toLowerCase().slice(0, 120), path: cleanPath(u.pathname), keys: keysOf(u), type: /^[a-z_-]{1,20}$/.test(x.type ?? "") ? x.type! : "other", status: num(x.status) || null, ms: num(x.ms), bytes: num(x.bytes), own: sameSite(url, page), failed: x.failed ? cleanText(x.failed, 80) : null, json: x.json === true };
}
export interface VisitTotals { requests: number; own: number; others: number; failed: number; skipped: number; bytes: number }
export const totalsOf = (r: VisitRequest[]): VisitTotals => ({ requests: r.length, own: r.filter((x) => x.own).length, others: r.filter((x) => !x.own).length, failed: r.filter((x) => x.failed !== "skipped" && (x.failed || (x.status ?? 0) >= 400)).length, skipped: r.filter((x) => x.failed === "skipped").length, bytes: r.reduce((n, x) => n + (x.bytes ?? 0), 0) });
export interface VisitTiming { firstByte: number | null; content: number | null; loaded: number | null }
/** A visit in somebody's own browser, as far as it can be compared. It holds no cookies, headers, answers or address values. */
export interface OwnVisit { host: string | null; app: string | null; traits: BrowserTraits | null; requests: VisitRequest[]; timing: VisitTiming | null }

/** Reads a HAR file that a person saved from their browser's own network panel. It runs on their computer, and only this cleaned list leaves it. */
export function readHar(text: string): OwnVisit {
  let log: any; try { log = JSON.parse(text).log; } catch { throw new Error("not_har"); }
  if (!log || !Array.isArray(log.entries) || !log.entries.length) throw new Error("not_har");
  const type = (e: any) => String(e._resourceType ?? "").toLowerCase() || (/html/.test(e.response?.content?.mimeType ?? "") ? "document" : /json/.test(e.response?.content?.mimeType ?? "") ? "fetch" : /javascript/.test(e.response?.content?.mimeType ?? "") ? "script" : /^image/.test(e.response?.content?.mimeType ?? "") ? "image" : /css/.test(e.response?.content?.mimeType ?? "") ? "stylesheet" : "other");
  const first = log.entries.find((e: any) => type(e) === "document" && (e.response?.status ?? 0) < 300) ?? log.entries[0], page = String(first?.request?.url ?? "");
  if (!/^https?:/.test(page)) throw new Error("not_har");
  const requests = log.entries.map((e: any) => cleanRequest(String(e.request?.url ?? ""), page, { method: String(e.request?.method ?? "GET"), type: type(e), status: e.response?.status, ms: e.time, bytes: Math.max(0, e.response?._transferSize ?? e.response?.bodySize ?? 0), failed: e.response?.status ? null : String(e.response?._error || "no answer"), json: /json/.test(e.response?.content?.mimeType ?? "") })).filter((r: VisitRequest | null) => r) as VisitRequest[];
  const t = log.pages?.find((p: any) => p.id === first.pageref)?.pageTimings ?? {}, ms = (v: unknown) => (typeof v === "number" && v >= 0 ? Math.round(v) : null);
  return { host: new URL(page).host, app: cleanText(String(log.browser?.name ?? log.creator?.name ?? ""), 40) || null, traits: null, requests: keepUseful(requests), timing: { firstByte: ms(first.timings?.wait), content: ms(t.onContentLoad), loaded: ms(t.onLoad) } };
}
/** When a list is too long, the store's own requests and the failures stay. */
export const keepUseful = (r: VisitRequest[]) => r.length <= MAX_REQUESTS ? r : r.map((x, i) => ({ x, i, w: (x.type === "document" ? 8 : 0) + (x.own ? 4 : 0) + (x.json ? 2 : 0) + (x.failed || (x.status ?? 0) >= 400 ? 1 : 0) })).sort((a, b) => b.w - a.w || a.i - b.i).slice(0, MAX_REQUESTS).sort((a, b) => a.i - b.i).map((k) => k.x);

const TYPES = { b: "boolean", s: "string", n: "number" } as const;
/** Checks a visit that arrives from a browser. Anything unexpected is dropped, so nothing personal can be slipped in. */
export function parseOwnVisit(raw: unknown): OwnVisit | null {
  const o = raw as OwnVisit | null; if (!o || typeof o !== "object") return null;
  const t = o.traits as unknown as Record<string, unknown> | null, okay = (k: string, kind: keyof typeof TYPES) => typeof t?.[k] === TYPES[kind], short = (v: unknown) => cleanText(String(v), 40), host = typeof o.host === "string" && /^[a-z0-9.-]{3,120}(:\d+)?$/i.test(o.host) ? o.host.toLowerCase() : null;
  const traits = t && okay("app", "s") && okay("timezone", "s") && okay("window", "s") && okay("scale", "n") && Array.isArray(t.languages) && Array.isArray(t.features) ? { app: short(t.app), automated: okay("automated", "b") ? (t.automated as boolean) : null, languages: t.languages.slice(0, 5).map(short), timezone: short(t.timezone), window: short(t.window), scale: t.scale as number, touch: t.touch === true, pointer: short(t.pointer), motion: short(t.motion), theme: short(t.theme), cookies: t.cookies === true, storage: okay("storage", "b") ? (t.storage as boolean) : null, webgl: t.webgl === true, h264: t.h264 === true, features: t.features.slice(0, 20).map(short) } : null;
  const requests = !host || !Array.isArray(o.requests) ? [] : o.requests.slice(0, MAX_REQUESTS).filter((r) => typeof r?.host === "string" && typeof r.path === "string").map((r) => cleanRequest(`https://${r?.host}${r?.path}${Array.isArray(r.keys) && r.keys.length ? `?${r.keys.map((k) => encodeURIComponent(String(k))).join("&")}` : ""}`, `https://${host}/`, r)).filter((r): r is VisitRequest => !!r);
  const ms = (v: unknown) => (typeof v === "number" && v >= 0 && v < 600_000 ? Math.round(v) : null);
  if (!traits && !requests.length) return null;
  return { host, app: typeof o.app === "string" ? short(o.app) : null, traits, requests, timing: o.timing ? { firstByte: ms(o.timing.firstByte), content: ms(o.timing.content), loaded: ms(o.timing.loaded) } : null };
}

// Explaining one visit ----------------------------------------------------------------------------------------------------
export interface ConsoleLine { kind: "error" | "warning" | "exception"; text: string; own: boolean; times: number }
export interface DataPlace { /** The request, with its changing parts replaced. */ source: string; field: "price" | "sku" | "gtin" | "name" | "stock"; path: string; value: string; /** True when it equals what the page showed. */ agrees: boolean; /** Can become a reading rule. */ usable: boolean }
export interface VisitReport {
  outcome: "read" | "refused" | "unread" | "failed"; reason: string | null; httpStatus: number | null; finalUrl: string; visible: boolean; ms: number;
  readiness: { outcome: string; ms: number } | null; consentWall: boolean; traits: BrowserTraits | null; timing: VisitTiming | null;
  requests: VisitRequest[]; totals: VisitTotals; console: ConsoleLine[]; data: DataPlace[];
}
export interface Finding { code: string; tone: "ok" | "warn" | "bad" | "plain"; text: string; next: string | null }
const where = (r: VisitRequest) => `${r.host}${r.path}`;
const REFUSED: Record<string, string> = { challenge: "The store asked for a check that only a person can pass", access_denied: "The store refused our browser", rate_limited: "The store said that we came too often", login_required: "The store wants a sign-in before it shows this page", robots_disallowed: "The store's rules for robots keep this page closed", policy_restricted: "Automatic visits to this store are switched off" };
const STOP = "We stopped at once and recorded nothing else. This is the store's decision, not a fault to fix. Use a feed, an agreement with the store or a price seen by a person.";
/** Requests that carry the page's own data. Their failure can leave a page without a price. */
const dataRequest = (r: VisitRequest) => r.own && ["fetch", "xhr"].includes(r.type);
const REFUSING = [401, 403, 429];

export function explainVisit(v: VisitReport): Finding[] {
  const out: Finding[] = [], add = (code: string, tone: Finding["tone"], text: string, next: string | null = null) => out.push({ code, tone, text, next });
  if (v.outcome === "refused") { add("refused", "bad", `${REFUSED[v.reason ?? ""] ?? "The store refused our browser"}.`, STOP); return out; }
  if (v.outcome === "read") add("read", "ok", "The page opened and its price was confirmed.");
  const own = v.requests.filter(dataRequest), refused = own.filter((r) => REFUSING.includes(r.status ?? 0)), broken = own.filter((r) => !refused.includes(r) && r.failed !== "skipped" && (r.failed || (r.status ?? 0) >= 400));
  if (refused.length) add("data_refused", v.outcome === "read" ? "plain" : "bad", `The page opened, but the store refused ${refused.length === 1 ? "one of the page's own data requests" : `${refused.length} of the page's own data requests`}: ${where(refused[0]!)} answered HTTP ${refused[0]!.status}.`, v.outcome === "read" ? null : "The store limits this data. Don't try to get around it. Use a feed, an agreement or a price seen by a person.");
  if (v.outcome !== "read") {
    if (v.reason === "timeout") add("timeout", "bad", "The page did not answer in time.", "Run this again later. If it stays slow, give this store more time in its reading rules.");
    else if (v.outcome === "failed") add("not_opened", "bad", "The page could not be opened.", "Check the address, then the internet connection of the computer that runs the price checker.");
    if (v.httpStatus === 404 || v.httpStatus === 410 || v.reason === "not_found") add("gone", "bad", "The store says that this page doesn't exist.", "Look for the product's new address.");
    if (broken.length) add("data_failed", "bad", `A request for the page's own data failed: ${where(broken[0]!)} ${broken[0]!.status ? `answered HTTP ${broken[0]!.status}` : `(${broken[0]!.failed})`}.`, "The price may come from that request. Run this again. If it keeps failing here but works in your own browser, compare the two visits below.");
    const errors = v.console.filter((c) => c.kind === "exception" && c.own); if (errors.length) add("script_error", "warn", `A script of the page stopped with an error: ${errors[0]!.text}`, "Compare with your own browser. If the error is there too, it is the store's.");
    if (v.consentWall) add("consent", "warn", "A cookie notice covered the page and offered no plain choice that we could make.", "A person has to look at the notice.");
    if (v.readiness?.outcome === "price_unstable") add("changing", "warn", "The price kept changing while the page was open, so it was not trusted.", "Give this store a longer settling time in its reading rules.");
    if (v.readiness?.outcome === "no_product_seen") add("no_product", "warn", "No product appeared on the page.", "Check that the address opens one product.");
    const seen = v.data.filter((d) => d.field === "price"); if (seen.length) add("price_in_data", "warn", `What looks like a price was found in the page's data at ${seen[0]!.source}, ${seen[0]!.path}, but nothing else on the page confirmed it.`, "Compare it with the page. If it's right, point at the price in a visible browser, so it can become a tested rule.");
    else if (v.outcome === "unread" && !broken.length && !refused.length) add("no_price", "warn", "The page opened without a clear price.", "Look at the picture. If the price is on it, point at it in a visible browser, so it can become a tested rule.");
  }
  const usable = v.data.filter((d) => d.field === "price" && d.agrees && d.usable); if (v.outcome === "read" && usable.length) add("rule_ready", "ok", `The page loads its price as data: ${usable[0]!.source}, ${usable[0]!.path}.`, "This can become a reading rule for this store. It is tested on other products first, and a person approves it.");
  return out;
}

// Comparing two visits ----------------------------------------------------------------------------------------------------
export interface TraitDiff { name: string; ours: string; theirs: string; /** setting: an ordinary choice for this store. ability: comes with the browser. identity: says who we are, and never changes. */ kind: "setting" | "ability" | "identity"; note: string }
const yes = (v: boolean | null) => (v === null ? "Unknown" : v ? "Yes" : "No");
const width = (w: string) => Number(w.split("×")[0]) || 0;
export function compareTraits(a: BrowserTraits, b: BrowserTraits): TraitDiff[] {
  const out: TraitDiff[] = [], put = (kind: TraitDiff["kind"], name: string, ours: string, theirs: string, note: string) => { if (ours !== theirs) out.push({ name, ours, theirs, kind, note }); };
  put("setting", "Language", a.languages[0] ?? "", b.languages[0] ?? "", "A store can show another language or region. It can be set for each store.");
  put("setting", "Time zone", a.timezone, b.timezone, "Offers can start and end by local time. It can be set for each store.");
  // A few pixels change nothing. Past a layout step, a page can show other parts.
  const step = (w: string) => (width(w) < 768 ? "phone" : width(w) < 1024 ? "tablet" : "desktop"); if (step(a.window) !== step(b.window)) put("setting", "Window size", a.window, b.window, "A page can use another layout, and hide its price in one of them. It can be set for each store.");
  put("ability", "Screen scale", String(a.scale), String(b.scale), "Changes picture sizes, not prices."); put("ability", "Touch", yes(a.touch), yes(b.touch), "Some pages use a phone layout for touch screens."); put("ability", "Pointer", a.pointer, b.pointer, "Menus that open under a pointer can behave differently.");
  put("ability", "Less movement", a.motion, b.motion, "Only changes animations."); put("ability", "Colours", a.theme, b.theme, "Only changes the look."); put("ability", "Cookies", yes(a.cookies), yes(b.cookies), "Without cookies, a store can forget the chosen region."); if (a.storage !== null && b.storage !== null) put("ability", "Storage", yes(a.storage), yes(b.storage), "Without it, a store can forget the chosen region.");
  put("ability", "3D graphics", yes(a.webgl), yes(b.webgl), "Product viewers may not start. Prices don't need it."); put("ability", "Video formats", yes(a.h264), yes(b.h264), "Some videos don't play here. Prices don't need them.");
  const missing = b.features.filter((f) => !a.features.includes(f)); if (missing.length) put("ability", "Missing features", "Not here", missing.join(", "), "A page that needs one of these can stop working here. A newer browser version fixes that.");
  put("identity", "Name", a.app, b.app, "We always say who we are. This is never changed to look like a shopper's browser.");
  put("identity", "Says it's automated", yes(a.automated), yes(b.automated), "Ours is automated and says so. This is never hidden, even if a store refuses it.");
  return out;
}
export interface RequestDiff { what: string; type: string; kind: "failed_here" | "missing_here" | "differs" | "only_here"; ours: string; theirs: string }
export interface Comparison { traits: TraitDiff[]; requests: RequestDiff[]; findings: Finding[] }
const answer = (r: VisitRequest | undefined) => (!r ? "Not asked" : r.failed === "skipped" ? "Left out" : r.failed ? `Failed: ${r.failed}` : `HTTP ${r.status ?? "?"}`);
const good = (r: VisitRequest) => !r.failed && (r.status ?? 0) < 400;

/** Says how our visit and another one differ. A refusal stays a refusal: no difference is offered as a way past it. */
export function compareVisits(ours: VisitReport, other: Pick<OwnVisit, "traits" | "requests">): Comparison {
  const findings: Finding[] = [], traits = ours.traits && other.traits ? compareTraits(ours.traits, other.traits) : [];
  if (ours.outcome === "refused") return { traits, requests: [], findings: [{ code: "refused", tone: "bad", text: "The page works for a person, and the store refuses our automated browser. The differences below are shown for information.", next: "Changing them to look like a person would be a disguise, so we don't. Use a feed, an agreement with the store or a price seen by a person." }] };
  const group = (l: VisitRequest[]) => { const m = new Map<string, VisitRequest[]>(); for (const r of l) if (r.own && ["document", "fetch", "xhr", "script"].includes(r.type)) { const k = `${r.method} ${r.host}${pathLabel(r.path)}`; m.set(k, [...(m.get(k) ?? []), r]); } return m; };
  const a = group(ours.requests), b = group(other.requests), diffs: RequestDiff[] = [];
  if (other.requests.length) for (const k of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(k), y = b.get(k), here = x?.find(good) ?? x?.[0], there = y?.find(good) ?? y?.[0], kind = !here ? "missing_here" : !there ? "only_here" : good(there) && !good(here) ? "failed_here" : good(here) !== good(there) ? "differs" : null;
    if (kind) diffs.push({ what: k, type: (here ?? there)!.type, kind, ours: answer(here), theirs: answer(there) });
  }
  const order = ["failed_here", "missing_here", "differs", "only_here"], isData = (d: RequestDiff) => ["fetch", "xhr"].includes(d.type); diffs.sort((p, q) => order.indexOf(p.kind) - order.indexOf(q.kind) || Number(isData(q)) - Number(isData(p)));
  const failed = diffs.filter((d) => d.kind === "failed_here"), no = failed.find((d) => REFUSING.some((s) => d.ours === `HTTP ${s}`)), rest = failed.filter((d) => d !== no), missing = diffs.filter((d) => d.kind === "missing_here" && isData(d)), settings = traits.filter((t) => t.kind === "setting"), lacks = traits.find((t) => t.name === "Missing features");
  if (no) findings.push({ code: "data_refused", tone: "bad", text: `The store answers ${no.what} for a person and refuses it for our browser.`, next: "That is the store's decision. Use a feed, an agreement or a price seen by a person." });
  if (rest.length) findings.push({ code: "failed_here", tone: "bad", text: `${rest.length === 1 ? "One request that works" : `${rest.length} requests that work`} in your browser failed in ours, first ${rest[0]!.what} (${rest[0]!.ours}).`, next: "Run the diagnosis again. If it fails each time, the page needs more time or a feature that ours lacks." });
  if (missing.length && ours.outcome !== "read") findings.push({ code: "missing_here", tone: "warn", text: `Our browser never asked for ${missing.length === 1 ? "one of the page's data requests" : `${missing.length} of the page's data requests`}, first ${missing[0]!.what}.`, next: "The page may load it after a choice or a scroll. Give this store more time, or look at the page in a visible browser." });
  if (settings.length) findings.push({ code: "settings", tone: "plain", text: `${settings.map((s) => s.name).join(", ")} ${settings.length === 1 ? "differs" : "differ"} and can change what a store shows.`, next: "If the page looks different, set this store's language, time zone or window size in its reading rules." });
  if (lacks && ours.outcome !== "read") findings.push({ code: "features", tone: "warn", text: `Your browser has features that ours lacks: ${lacks.theirs}.`, next: "Update the browser that the price checker uses." });
  if (!findings.length) findings.push({ code: "same", tone: "ok", text: "Nothing that could change a price differs between the two visits.", next: null });
  return { traits, requests: diffs.slice(0, 80), findings };
}

// Product data ------------------------------------------------------------------------------------------------------------
export const PRICE_KEY = /price|amount|cost|sell|now/i, NOT_PRICE = /was|rrp|list|old|compare|save|saving|delivery|shipping|from|min|max|week|month|instal|member/i;
/** Whether a value is this price, and in which unit. */
export const priceUnit = (v: unknown, cents: number): "dollars" | "cents" | null => (typeof v === "number" && Number.isInteger(v) && v === cents ? "cents" : parsePriceValue(v) === cents ? "dollars" : null);
