import type { EmailOtpType } from "@supabase/supabase-js";
import { NextResponse, type NextRequest } from "next/server";
import { APP_URL } from "@/lib/env";
import { safeNext } from "@/lib/next-path";
import { supabase } from "@/lib/supabase/server";

export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams, next = safeNext(q.get("next"), "/welcome");
  const db = await supabase();
  const code = q.get("code"), hash = q.get("token_hash"), type = q.get("type") as EmailOtpType | null;
  const { error } = code ? await db.auth.exchangeCodeForSession(code) : hash && type ? await db.auth.verifyOtp({ token_hash: hash, type }) : { error: new Error("missing") };
  // A link opened on another device still confirms the address, so ask that person to sign in.
  return NextResponse.redirect(`${APP_URL}${error ? `/login?notice=${code ? "confirmed" : "expired"}&next=${encodeURIComponent(next)}` : next}`);
}
