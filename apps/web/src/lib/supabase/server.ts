import "server-only";
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { SUPABASE_KEY, SUPABASE_URL } from "../env";

/** Acts as the signed-in customer. Row-level security applies to everything it does. */
export async function supabase() {
  const jar = await cookies();
  return createServerClient(SUPABASE_URL, SUPABASE_KEY, {
    cookies: {
      getAll: () => jar.getAll(),
      setAll: (all) => { try { for (const c of all) jar.set(c.name, c.value, c.options); } catch { /* Pages cannot set cookies; proxy.ts refreshes them. */ } },
    },
  });
}
