import { adminSession } from "../../../../_lib/admin";
export async function GET(_: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params; if (!/^[0-9a-f-]{36}$/.test(id)) return Response.json(null, { status: 404 });
  const { db } = await adminSession(), { data, error } = await db.rpc("admin_browser_session", { p_id: id }); return Response.json(error ? null : data, { status: error ? 403 : data ? 200 : 404, headers: { "cache-control": "no-store" } });
}
