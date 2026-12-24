import { createClient } from "@supabase/supabase-js";
import { SUPABASE_KEY, SUPABASE_URL } from "@/lib/env";

export const dynamic = "force-dynamic";
const MAX_BYTES = 64 * 1024, UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
type Ctx = { params: Promise<{ id: string }> };
const reply = (status: number, body: object) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

/** The database checks the signature and decides. This has no key of its own: a supplier's signature is the only way in. */
async function ask(fn: "supplier_event" | "supplier_products", { params }: Ctx, req: Request, body?: string) {
  const { id } = await params; if (!UUID.test(id)) return reply(401, { error: "unknown_connection" });
  const db = createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await db.rpc(fn, { p_supplier: id, p_signature: (req.headers.get("x-pricetrack-signature") ?? "").slice(0, 500), ...(body === undefined ? {} : { p_body: body }) });
  // Anything but 2xx makes the supplier send the message again.
  if (error) { console.error("price supplier", fn, error.code, error.message); return reply(500, { error: "try_again" }); }
  const a = data as { status: number; body: object }; return reply(a.status, a.body);
}

/** One price, or the news that there is none. */
export async function POST(req: Request, ctx: Ctx) {
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BYTES) return reply(413, { error: "too_large" });
  const body = await req.text(); if (Buffer.byteLength(body) > MAX_BYTES) return reply(413, { error: "too_large" });
  return ask("supplier_event", ctx, req, body);
}
/** The products this supplier may send prices for. The signature covers an empty body. */
export const GET = (req: Request, ctx: Ctx) => ask("supplier_products", ctx, req);
