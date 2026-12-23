/** What the extension is doing with one tab. It is kept in memory only, so that the small window can be closed and opened again. */
export type State =
  | { step: "reading"; url: string } | { step: "loading"; url: string } | { step: "sending"; url: string }
  | { step: "failed"; url: string; why: string; name?: string | null }
  | { step: "sent"; url: string; capture: string; monitored: string; cents: number | null; currency: string | null; name: string | null; status: string; running: boolean };
export interface CaptureMessage { type: "capture"; tab: number; url: string; listing: string | null; quick: boolean }
export const keyOf = (tab: number) => `tab:${tab}`;
declare const __APP__: string;
export const APP = __APP__;
/** The customer's own sign-in on our website is used. The extension has no password or key. */
export async function api<T>(path: string, body?: unknown): Promise<{ ok: boolean; status: number; data: T & { error?: string } }> {
  const r = await fetch(`${APP}/api/capture${path}`, { method: body === undefined ? "GET" : "POST", credentials: "include", headers: { "x-ptp-extension": chrome.runtime.getManifest().version, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { ok: r.ok, status: r.status, data: (await r.json().catch(() => ({ error: "server" }))) as T & { error?: string } };
}

/** The customer's captured pages and the number of prices due, kept in this browser. */
export interface Mine { on_visit: boolean; due: number; products: { url: string; variant: string; last: string }[] }
const NONE: Mine = { on_visit: false, due: 0, products: [] };
export const mine = async () => ((await chrome.storage.local.get("mine")).mine as Mine | undefined) ?? NONE;
/** Asks our own website, never a store. The icon then shows how many prices wait for the customer. Null when there was no clear answer. */
export async function sync(): Promise<Mine | null> {
  const r = await api<Mine>("/products").catch(() => null); if (!r || !r.ok && r.status !== 401 && r.status !== 403) return null;
  const m = r.ok ? r.data : NONE; await chrome.storage.local.set({ mine: m });
  await chrome.action.setBadgeBackgroundColor({ color: "#0b5d4e" }); await chrome.action.setBadgeTextColor({ color: "#ffffff" }); await chrome.action.setBadgeText({ text: m.due ? String(Math.min(m.due, 99)) : "" });
  await chrome.action.setTitle({ title: m.due ? `Capture this product. ${m.due} ${m.due === 1 ? "price needs" : "prices need"} a capture.` : "Capture this product" }); return m;
}
export const originOf = (url: string) => `${new URL(url).origin}/*`;
