import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import { getUser, hasTemporaryPassword, mustSetUpTwoStep, needsSecondStep } from "./session";
import { supabase } from "./supabase/server";
import { VIEW_COOKIE } from "./viewing";

/** Our own extension. Its id comes from the key in its manifest. A copy in the Chrome Web Store gets another id, added by a setting. */
export const EXTENSION_IDS = ["bbamjpinkaaajkifkgepdjhedmoiifib", ...(process.env.CAPTURE_EXTENSION_IDS ?? "").split(",").map((x) => x.trim()).filter((x) => /^[a-p]{32}$/.test(x))];
export const no = (error: string, status = 400) => Response.json({ error }, { status, headers: { "cache-control": "no-store" } });
export const yes = (body: unknown) => Response.json(body, { headers: { "cache-control": "no-store" } });

/**
 * The customer behind a request from the extension. Only the extension may send anything, so another website can't use
 * a customer's sign-in. An administrator who is viewing a customer's account can't capture for them.
 */
export async function capturer(req: Request): Promise<{ db: SupabaseClient; stop: null } | { stop: Response }> {
  const origin = req.headers.get("origin"), ours = EXTENSION_IDS.some((i) => origin === `chrome-extension://${i}`);
  if (!req.headers.get("x-ptp-extension") || (origin ? !ours : req.method !== "GET")) return { stop: no("not_allowed", 403) };
  if ((await cookies()).has(VIEW_COOKIE)) return { stop: no("viewing", 403) };
  const user = await getUser(); if (!user) return { stop: no("signed_out", 401) };
  const db = await supabase(); if ((await needsSecondStep(db, user)) || hasTemporaryPassword(user) || mustSetUpTwoStep(user)) return { stop: no("second_step", 401) };
  return { db, stop: null };
}
/** Only short codes that the extension knows are passed on. */
export const code = (message: string) => (/^[a-z_]{3,40}$/.test(message) ? message : "server");
