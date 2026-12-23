import { capturer, code, no, yes } from "@/lib/capture";
type Params = { params: Promise<{ id: string }> };
const ID = /^[0-9a-f-]{36}$/;
/** How far a capture has come. */
export async function GET(req: Request, { params }: Params) {
  const c = await capturer(req), { id } = await params; if (c.stop) return c.stop; if (!ID.test(id)) return no("not_found", 404);
  const [{ data }, { data: running }] = await Promise.all([c.db.from("captures").select("status,reason,result").eq("id", id).maybeSingle(), c.db.rpc("captures_running")]);
  return data ? yes({ ...data, running: running === true }) : no("not_found", 404);
}
/** The customer confirms the price that they see on the page. */
export async function POST(req: Request, { params }: Params) {
  const c = await capturer(req), { id } = await params; if (c.stop) return c.stop; const body = (await req.json().catch(() => null)) as { cents?: unknown } | null;
  if (!ID.test(id) || !Number.isInteger(body?.cents)) return no("bad_input");
  const { error } = await c.db.rpc("capture_confirm", { p_capture: id, p_cents: body!.cents }); return error ? no(code(error.message)) : yes({ ok: true });
}
