import { adminSession } from "../../../../_lib/admin";
/** A picture of a store page, for administrators only. The database checks the permission. */
export async function GET(_: Request, { params }: { params: Promise<{ kind: string; id: string }> }) {
  const { kind, id } = await params, no = () => new Response("Not found", { status: 404 }); if (!["reading", "session", "diagnosis"].includes(kind) || !/^[0-9a-f-]{36}$/.test(id)) return no();
  const { db } = await adminSession(), { data, error } = await db.rpc("admin_shot", { p_kind: kind, p_id: id }); if (error) return new Response("Not allowed", { status: 403 }); if (!data) return no();
  return new Response(Buffer.from((data as string).replace(/\s/g, ""), "base64"), { headers: { "content-type": "image/jpeg", "cache-control": "private, no-store", "content-disposition": "inline" } });
}
