import { cleanCapture, NOT_PRODUCT, readCapture, type CapturedPage, type ExtractionResult } from "@ptp/engine";
import { measurePrices } from "../../extractor/src/measure";
import { heard, listen, readPage, type Seen } from "./page";
import { api, keyOf, type CaptureMessage, type State } from "./state";

/**
 * Reads the one page that the customer asked for. The page is cleaned here, before anything leaves the browser. Chrome
 * gives access to that tab only, and only because the customer pressed the extension's button on it.
 */
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const put = (tab: number, s: State) => chrome.storage.session.set({ [keyOf(tab)]: s });
const run = async <A extends unknown[], R>(tab: number, func: (...a: A) => R, args: A, more: { world?: "MAIN"; now?: boolean } = {}) =>
  (await chrome.scripting.executeScript({ target: { tabId: tab }, func, args, world: more.world ?? "ISOLATED", injectImmediately: more.now ?? false } as chrome.scripting.ScriptInjection<A, R>))[0]?.result as Awaited<R> | undefined;
/** The largest message the website takes. */
const LIMIT = 3_900_000;

interface Look { page: CapturedPage; result: ExtractionResult }
async function look(tab: number, network: Seen[]): Promise<Look | "private" | null> {
  const [p, rendered] = await Promise.all([run(tab, readPage, []), run(tab, measurePrices, [])]); if (!p) return null; if (p.password) return "private";
  const page = cleanCapture({ url: p.url, html: p.html, rendered: rendered ?? [], network }); return page && { page, result: readCapture(page) };
}
/** Loads the page once more, so that its requests for prices and stock can be heard from the start. */
async function reload(tab: number): Promise<Seen[]> {
  const name = `_${crypto.randomUUID().replace(/-/g, "")}`; let started = false; const put = () => run(tab, listen, [name, NOT_PRODUCT.source], { world: "MAIN", now: true }).catch(() => {});
  const on = (id: number, info: { status?: string }) => { if (id === tab && info.status === "loading") { started = true; void put(); } };
  chrome.tabs.onUpdated.addListener(on);
  try {
    await chrome.tabs.reload(tab);
    // Chrome offers no earlier moment to an extension that may read one tab only, so this asks again and again until the new page is there.
    for (const end = Date.now() + 10_000; !started && Date.now() < end;) { await put(); await pause(5); }
    await put();
    for (const end = Date.now() + 20_000; Date.now() < end;) { await pause(500); const h = await run(tab, heard, [name], { world: "MAIN", now: true }).catch(() => null); if (h?.quiet) return h.seen; }
    return (await run(tab, heard, [name], { world: "MAIN", now: true }).catch(() => null))?.seen ?? [];
  } finally { chrome.tabs.onUpdated.removeListener(on); }
}
/** Leaves out the largest answers until the message fits. */
function fit(page: CapturedPage): CapturedPage {
  const p = { ...page, network: [...page.network] }; while (JSON.stringify(p).length > LIMIT && p.network.length) p.network.splice(p.network.reduce((m, n, i, a) => (JSON.stringify(n.body).length > JSON.stringify(a[m]!.body).length ? i : m), 0), 1); return p;
}

async function capture(m: CaptureMessage) {
  const { tab, url } = m, fail = (why: string, name?: string | null) => put(tab, { step: "failed", url, why, name });
  await put(tab, { step: "reading", url });
  const first = await look(tab, []); if (first === "private") return fail("private_page"); if (!first) return fail("too_large");
  if (first.result.status === "blocked") return fail(first.result.reason === "login_required" ? "private_page" : "challenge");
  let best = first;
  // A product that was captured before, and is clear at once, needs no second look.
  if (!(m.quick && first.result.status === "confirmed")) {
    await put(tab, { step: "loading", url }); const seen = await reload(tab), again = await look(tab, seen);
    // The customer may have chosen an option that isn't in the address. Then what they saw is what counts.
    if (again && again !== "private" && again.result.status !== "blocked" && (first.result.amountCents === null || again.result.amountCents === first.result.amountCents)) best = again;
  }
  if (best.result.reason === "not_a_product_page" || best.result.reason === "not_found") return fail("not_a_product_page");
  await put(tab, { step: "sending", url });
  const r = await api<{ capture: string; monitored: string; running: boolean; reading: { cents: number | null; currency: string | null; name: string | null; status: string } }>("", { ...fit(best.page), listing: m.listing, extension: chrome.runtime.getManifest().version });
  if (!r.ok) return fail(r.data.error ?? "server");
  await put(tab, { step: "sent", url, capture: r.data.capture, monitored: r.data.monitored, running: r.data.running, ...r.data.reading });
}

const active = new Set<number>();
chrome.runtime.onMessage.addListener((m: CaptureMessage, from, answer) => {
  if (m?.type !== "capture" || from.id !== chrome.runtime.id || active.has(m.tab)) return;
  active.add(m.tab);
  // The answer is sent at the end, which keeps this program awake until then.
  void capture(m).catch((e: Error) => put(m.tab, { step: "failed", url: m.url, why: /fetch/i.test(e.message) ? "offline" : "page_closed" })).finally(() => { active.delete(m.tab); answer(true); });
  return true;
});
chrome.tabs.onRemoved.addListener((tab) => void chrome.storage.session.remove(keyOf(tab)));
