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
