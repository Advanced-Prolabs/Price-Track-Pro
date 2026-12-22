import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { supabase } from "@/lib/supabase/server";
import { VIEW_COOKIE } from "@/lib/viewing";
/** Leaves the customer's account and goes back to their page in the admin area. */
async function leave(query = "") {
  const jar = await cookies(), id = jar.get(VIEW_COOKIE)?.value ?? ""; jar.delete(VIEW_COOKIE);
  // A relative address, because behind a proxy the server's own name can differ from the one in the browser.
  return new NextResponse(null, { status: 303, headers: { location: /^[0-9a-f-]{36}$/.test(id) ? `/admin/customers/${id}${query}` : "/admin/customers" } });
}
export async function POST() { await (await supabase()).rpc("admin_stop_viewing"); return leave(); }
/** Where a page sends the administrator when the viewing is already over. */
export const GET = () => leave("?view=ended");
