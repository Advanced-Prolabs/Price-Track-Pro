import { supabase } from "@/lib/supabase/server";
export async function GET(_: Request, { params }: { params: Promise<{ id: string }> }) {
  const db = await supabase(), { data } = await db.from("url_previews").select("id,status,result,listing_id").eq("id", (await params).id).maybeSingle();
  if (!data) return Response.json({ error: "not_found" }, { status: 404 });
  const running = data.status === "pending" ? (await db.rpc("checks_running")).data !== false : true;
  return Response.json({ ...data, running }, { headers: { "cache-control": "no-store" } });
}
