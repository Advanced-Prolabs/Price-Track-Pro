import "server-only";
import { adminSession } from "./admin";
import { adminError, csv } from "./text";
/** The database checks the permission and records the export before it returns a row. */
export async function exportCsv(req: Request, fn: string, name: string, columns: string[], map: (r: Record<string, unknown>) => Record<string, unknown>): Promise<Response> {
  const { db } = await adminSession(), u = new URL(req.url), from = u.searchParams.get("from") ?? "", to = u.searchParams.get("to") ?? "", day = /^\d{4}-\d{2}-\d{2}$/;
  if (!day.test(from) || !day.test(to)) return new Response("Choose both dates.", { status: 400 });
  const { data, error } = await db.rpc(fn, { p_from: from, p_to: to });
  if (error) return new Response(adminError(error.message), { status: error.message === "forbidden" ? 403 : 400 });
  return new Response(`\uFEFF${csv((data as Record<string, unknown>[]).map(map), columns)}`, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}-${from}-to-${to}.csv"`, "cache-control": "no-store" } });
}
