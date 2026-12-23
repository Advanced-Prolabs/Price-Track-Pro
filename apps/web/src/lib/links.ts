import type { SupabaseClient } from "@supabase/supabase-js";
import { canonicalUrl } from "@ptp/engine";

export interface OpenLink { id: string; url: string; status: "pending" | "failed" | "accepted" | "ready" | "rejected"; variant_key: string; result: { reason?: string | null } | null; created_at: string }
/** The same page however it was copied: tracking parameters don't count. */
export const linkKey = (url: string, variant = "") => { try { const c = canonicalUrl(url, variant); return `${c.url} ${c.variantKey}`; } catch { return `${url} ${variant}`; } };
/** What each link came to, newest first. A link pasted several times is one line. */
export const latestLinks = (rows: OpenLink[]) => { const seen = new Set<string>(); return [...rows].sort((a, b) => b.created_at.localeCompare(a.created_at)).filter((r) => { const k = linkKey(r.url, r.variant_key); return !seen.has(k) && seen.add(k); }); };
/** "thegoodguys.com.au, delonghi eletta explore" */
export const linkName = (url: string) => { try { const u = new URL(url), last = decodeURIComponent(u.pathname.split("/").filter(Boolean).pop() ?? "").replace(/\.(html?|aspx?|php)$/i, "").replace(/[-_+]+/g, " ").trim(); return u.hostname.replace(/^www\./, "") + (/[a-z]{3}/i.test(last) ? `, ${last.length > 60 ? `${last.slice(0, 57)}…` : last}` : ""); } catch { return url.slice(0, 80); } };

/** Links that are waiting or couldn't be read, from the last day. `running` is null when the database can't say. */
export async function openLinks(db: SupabaseClient, userId: string): Promise<{ links: OpenLink[]; running: boolean | null }> {
  await db.rpc("close_waiting_links");
  const since = new Date(Date.now() - 86_400_000).toISOString();
  const [{ data }, { data: running }] = await Promise.all([db.from("url_previews").select("id,url,status,variant_key,result,created_at").eq("user_id", userId).eq("track", true).gt("created_at", since).order("created_at", { ascending: false }).limit(50), db.rpc("checks_running")]);
  return { links: latestLinks((data ?? []) as OpenLink[]).filter((l) => l.status === "pending" || l.status === "failed").slice(0, 5), running: typeof running === "boolean" ? running : null };
}
