import { supabase } from "@/lib/supabase/server";
export async function GET(_: Request, { params }: { params: Promise<{ id: string }> }) {
  const { data } = await (await supabase()).from("url_previews").select("id,status,result,listing_id").eq("id", (await params).id).maybeSingle();
  return data ? Response.json(data, { headers: { "cache-control": "no-store" } }) : Response.json({ error: "not_found" }, { status: 404 });
}
