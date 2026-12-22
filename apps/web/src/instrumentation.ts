import { createClient } from "@supabase/supabase-js";
import type { Instrumentation } from "next";

/** Only when the website has been given the secret key. Saving a log must never break a page. */
const saver = () => { const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SECRET_KEY; return url && key ? createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } }) : null; };
const version = process.env.VERCEL_GIT_COMMIT_SHA ?? null;

export async function register() {
  if (!version || process.env.NEXT_PHASE === "phase-production-build") return;
  try { await saver()?.from("app_releases").upsert({ source: "website", version, last_seen_at: new Date().toISOString() }); } catch { /* the next start tries again */ }
}
/** Saves errors that reached a visitor. The database takes out personal details and limits how many it keeps. */
export const onRequestError: Instrumentation.onRequestError = async (err, req, ctx) => {
  const e = err as Error;
  try { await saver()?.from("app_logs").insert({ source: "website", level: "error", message: e.message || "Unknown error", place: `${req.method} ${ctx.routePath}`, version, detail: { type: ctx.routeType, stack: (e.stack ?? "").split("\n").slice(1, 5).map((l) => l.trim()).join("\n") } }); } catch { /* Vercel's own log still has it */ }
};
