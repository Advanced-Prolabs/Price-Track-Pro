import { SUPABASE_KEY, SUPABASE_URL } from "./env";

const OPEN = /^\/(admin|login|mfa|auth|api|unsubscribe|legal|maintenance)(\/|$)/;
let last = { at: 0, on: false };

export const staysOpen = (path: string) => OPEN.test(path);
/** Asks at most every 20 seconds. If the answer can't be had, the site stays open. */
export async function inMaintenance(now = Date.now()): Promise<boolean> {
  if (now - last.at < 20_000) return last.on;
  last = { at: now, on: last.on };
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/service_status`, { method: "POST", headers: { apikey: SUPABASE_KEY, "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(1500) });
    last.on = r.ok && ((await r.json()) as { maintenance?: boolean })?.maintenance === true;
  } catch { last.on = false; }
  return last.on;
}
