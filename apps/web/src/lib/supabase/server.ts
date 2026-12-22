import "server-only";
import { createServerClient } from "@supabase/ssr";
import { cookies, headers } from "next/headers";
import { SUPABASE_KEY, SUPABASE_URL } from "../env";

/** Acts as the signed-in customer. Row-level security applies to everything it does. */
export async function supabase(extra: Record<string, string> = {}) {
  const jar = await cookies(), device = (await headers()).get("user-agent");
  return createServerClient(SUPABASE_URL, SUPABASE_KEY, {
    // So the list of open sessions names the person's own browser, not this server.
    global: { headers: { ...(device ? { "user-agent": device } : {}), ...extra } },
    cookies: {
      getAll: () => jar.getAll(),
      setAll: (all) => { try { for (const c of all) jar.set(c.name, c.value, c.options); } catch { /* Pages cannot set cookies; proxy.ts refreshes them. */ } },
    },
  });
}
