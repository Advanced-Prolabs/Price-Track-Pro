import { supabase } from "@/lib/supabase/server";
export async function GET() {
  const { data, error } = await (await supabase()).rpc("export_my_data");
  return error || !data ? new Response("Sign in first", { status: 401 }) : new Response(JSON.stringify(data, null, 2), { headers: { "content-type": "application/json", "content-disposition": 'attachment; filename="price-track-pro-data.json"', "cache-control": "no-store" } });
}
