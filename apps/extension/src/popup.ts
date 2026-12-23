import { api, APP, keyOf, mine, originOf, sync, type CaptureMessage, type State } from "./state";

interface Info { store: string | null; status?: string; assisted?: boolean; automatic?: boolean; needed?: boolean; consent: boolean; monitored?: string | null; listing?: string | null; name?: string | null; state?: string | null; own?: boolean; waiting?: { listing: string; name: string }[] }
interface Row { status: string; reason: string | null; result: { cents?: number | null; status?: string; name?: string | null }; running: boolean }

const main = document.querySelector("main")!;
type Child = Node | string | null | undefined | false;
const el = (tag: string, props: Record<string, unknown> = {}, ...kids: Child[]) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids.filter((k): k is Node | string => !!k)); return e; };
const p = (text: string, className = "") => el("p", { className }, text);
const show = (...kids: Child[]) => { main.replaceChildren(...kids.filter((k): k is Node | string => !!k)); };
const button = (text: string, onclick: () => void, className = "main") => el("button", { type: "button", onclick, className }, text);
const go = (path: string) => () => { void chrome.tabs.create({ url: `${APP}${path}` }); window.close(); };
const money = (c: number | null | undefined, cur: string | null = "AUD") => (c == null ? "" : new Intl.NumberFormat("en-AU", { style: "currency", currency: cur ?? "AUD" }).format(c / 100));

const WHY: Record<string, [string, string]> = {
  challenge: ["The store is asking for a check", "Finish the store's own check on the page. When you see the product, press Capture Product again."],
  private_page: ["This page asks for a password", "Nothing was read. Open the product page itself, then try again."],
  not_a_product_page: ["This doesn't look like one product", "Open the product's own page, then press Capture Product again."],
  too_large: ["This page is too large", "It has more on it than we can take. Tell us which page it is, so we can look at it."],
  page_closed: ["The page was closed or changed", "Open the product again and press Capture Product."],
  offline: ["We couldn't reach Price Track Pro", "Check your internet connection and try again."],
  rate_limited: ["That's a lot of captures", "Wait an hour, then go on."],
  limit_products: ["Your plan is full", "You've reached the number of products in your plan. Pause one or change plan."],
  no_active_plan: ["You need an active plan", "Start a trial or choose a plan on the website first."],
  automatic_available: ["No capture needed", "We check this store by ourselves. Paste the link on your dashboard."],
  capture_off: ["Capture isn't available for this store", "It is switched off at the moment."],
};
const NO_PRICE = ["We couldn't find the price", "The page was sent, but its price wasn't clear. Open the product's own page and choose an option if there is one, then capture it again."] as const;

let tab: { id: number; url: string } | null = null, info: Info | null = null, timer = 0;

function start(listing: string | null) { if (!tab) return; const m: CaptureMessage = { type: "capture", tab: tab.id, url: tab.url, listing, quick: !!info?.own && !!info.state && info.state !== "capture" }; void chrome.runtime.sendMessage(m).catch(() => {}); render({ step: "reading", url: tab.url }); }
const captureButton = (text = "Capture Product", listing: string | null = null) => button(text, () => start(listing));

/** Turning it on needs two yeses: the agreement on our website, then Chrome's own question about this one store. */
async function byItself() {
  if (!tab || !info?.own || !info.state || info.state === "capture") return;
  const origins = [originOf(tab.url)], host = new URL(tab.url).hostname.replace(/^www\./, ""), box = el("div", { className: "more" }), [m, allowed] = await Promise.all([mine(), chrome.permissions.contains({ origins })]); main.append(box);
  const draw = (on: boolean) => box.replaceChildren(...(!m.on_visit ? [button("Record prices without a click", go("/capture#visits"), "link")]
    : on ? [p(`Prices at ${host} are recorded when you open your products.`, "small"), button(`Turn off at ${host}`, () => void chrome.permissions.remove({ origins }).then((ok) => draw(!ok)), "link")]
    : [button(`Record without a click at ${host}`, () => void chrome.permissions.request({ origins }).then(draw), "link")])); draw(allowed);
}
const dueLine = async () => { const { due } = await mine(); if (due) main.append(button(`${due} ${due === 1 ? "price needs" : "prices need"} a capture`, go("/refresh"), "link")); };

function ready() {
  const i = info!, host = new URL(tab!.url).hostname.replace(/^www\./, "");
  if (!i.consent) return show(el("h1", {}, "One thing first"), p("Read what a capture sends, and agree to it on our website. You do this once."), button("Read and agree", go("/capture")));
  if (!i.store) return show(el("h1", {}, "Add this product first"), p(`We don't know ${host} yet. Paste the product's link on your dashboard. If we can't check it by ourselves, come back here.`), button("Open dashboard", go("/dashboard")));
  if (!i.own && !i.needed) return show(el("h1", {}, i.name ?? "This product"), p(i.monitored ? "We check this page by ourselves. No capture is needed." : `We can check ${i.store} by ourselves. Paste this link on your dashboard.`), i.monitored ? button("Open product", go(`/products/${i.monitored}`)) : button("Open dashboard", go("/dashboard")));
  if (!i.assisted) return show(el("h1", {}, i.store), p(WHY.capture_off![1]));
  const waiting = !i.monitored ? i.waiting ?? [] : [];
  show(el("h1", {}, i.name ?? i.store), p(i.own && i.state !== "capture" ? "Read today's price from this page." : `Read this product from the page you have open at ${i.store}.`), captureButton(waiting.length ? "Capture as a new product" : undefined),
    ...waiting.map((w) => button(`This is "${w.name}"`, () => start(w.listing), "second")), p("The page may load once more. Only this page is read. Your sign-ins, cookies and payment details are never sent.", "small"));
}
function render(s: State) {
  clearTimeout(timer);
  if (s.step === "reading" || s.step === "loading" || s.step === "sending") return show(el("h1", {}, "Capturing…"), el("ol", { className: "steps" }, ...([["reading", "Reading the page"], ["loading", "Listening while it loads once more"], ["sending", "Sending the cleaned page"]] as const).map(([k, t]) => el("li", { className: k === s.step ? "now" : "" }, t))), p("Keep this tab open.", "small"));
  if (s.step === "failed") {
    if (s.why === "signed_out" || s.why === "second_step") return signedOut();
    const [title, text] = WHY[s.why] ?? ["That didn't work", "Nothing was recorded. Try again in a moment."];
    return show(el("h1", {}, title), p(text), captureButton("Try again"));
  }
  const open = button("Open product", go(`/products/${s.monitored}`)), done = (again = false) => { if (tab) void chrome.storage.session.remove(keyOf(tab.id)); if (again) start(null); };
  const ask = (cents: number, held: boolean) => show(el("h1", {}, `Is ${money(cents, s.currency)} the price?`), p(held ? "It is very different from the last one, so please check it on the page." : "Check it against the page. We only record a price that is certain."), button(`Yes, it's ${money(cents, s.currency)}`, () => { asked = true; show(el("h1", {}, "Saving…")); void api(`/${s.capture}`, { cents }).then((r) => (r.ok ? poll(0) : show(el("h1", {}, "That didn't work"), captureButton("Capture again")))); }), button("No, that's wrong", () => show(el("h1", {}, NO_PRICE[0]), p(NO_PRICE[1]), captureButton("Capture again")), "second"));
  let asked = false;
  const poll = (n: number) => void api<Row>(`/${s.capture}`).then(({ ok, data }) => {
    if (!ok) return show(el("h1", {}, "Sent"), p("We'll record it shortly."), open);
    if (data.status === "recorded") { done(); void sync(); return show(el("div", { className: "tick" }, "✓"), el("h1", {}, data.result.status === "product_unavailable" ? "Recorded as unavailable" : `${money(data.result.cents, s.currency)} recorded`), p(data.result.name ?? s.name ?? ""), p("This store needs your help for each new price. We'll show the product as due for a refresh when the price gets old.", "small"), open); }
    if (data.status === "review" && data.result.cents) return ask(data.result.cents, data.reason === "unusual_change");
    if (data.status === "failed" || data.status === "review") return show(el("h1", {}, NO_PRICE[0]), p(NO_PRICE[1]), captureButton("Capture again"));
    if (data.status === "cancelled") { done(); return void begin(); }
    if (!data.running && n > 4 && s.cents && s.status !== "confirmed" && !asked) return ask(s.cents, false); // Asked now, so that it can be recorded without the customer later.
    if (n > (data.running ? 25 : 5)) return show(el("h1", {}, "Saved"), p(`${s.cents ? `We read ${money(s.cents, s.currency)}. ` : ""}It isn't in your price history yet. That happens when price checks are running again.`), open);
    show(el("h1", {}, s.cents ? `We read ${money(s.cents, s.currency)}` : "Checking the page…"), p(s.name ?? ""), p("Recording it…", "small")); timer = window.setTimeout(() => poll(n + 1), 1200);
  }, () => show(el("h1", {}, "Sent"), p("We'll record it shortly."), open));
  poll(0);
}
const signedOut = () => show(el("h1", {}, "Sign in first"), p("Sign in to Price Track Pro in this browser, then open this window again."), button("Sign in", go("/login")));

async function begin() {
  const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!t?.id || !t.url || !/^https:/.test(t.url)) return show(el("h1", {}, "Open a product page"), p("Go to the product at the store, then press this button again."));
  if (t.url.startsWith(APP)) return show(el("h1", {}, "You're on Price Track Pro"), p("Open a product at its store, then press this button again."), button("Products to refresh", go("/refresh")));
  tab = { id: t.id, url: t.url };
  chrome.storage.session.onChanged.addListener((c) => { const s = c[keyOf(tab!.id)]?.newValue as State | undefined; if (s) render(s); });
  const old = (await chrome.storage.session.get(keyOf(tab.id)))[keyOf(tab.id)] as State | undefined;
  if (old && old.url === tab.url && old.step !== "failed") { info = null; return render(old); }
  // Nothing about the page is sent before the customer agreed. Then only the store's name, and the address only at a store we know.
  const at = new URL(tab.url); at.hash = at.username = at.password = "";
  for (const [k, v] of [...at.searchParams]) if (v.length > 60 || /token|session|sid$|auth|code|key|mail|phone|user|customer|account|pass/i.test(k)) at.searchParams.delete(k);
  for (const about of ["", `${at.origin}/`, at.href]) {
    const r = await api<Info>(about && `?url=${encodeURIComponent(about)}`).catch(() => null);
    if (!r) return render({ step: "failed", url: tab.url, why: "offline" }); if (r.status === 401) return signedOut(); if (!r.ok) return render({ step: "failed", url: tab.url, why: r.data.error ?? "server" });
    info = r.data; if (!info.consent || about && !info.store) break;
  }
  ready();
}
void begin().then(async () => { await sync(); if (info) await byItself(); if (!main.querySelector(".steps")) await dueLine(); });
