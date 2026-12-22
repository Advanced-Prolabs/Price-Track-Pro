import { supabase } from "@/lib/supabase/server";
/** The one-click button that mail apps show (RFC 8058). They send a POST; opening the link changes nothing. */
export async function POST(req: Request) {
  const q = new URL(req.url).searchParams;
  const { data, error } = await (await supabase()).rpc("unsubscribe", { p_token: q.get("t") ?? "", p_kind: q.get("k") ?? "" });
  return new Response(null, { status: error ? 400 : data ? 200 : 404 });
}
