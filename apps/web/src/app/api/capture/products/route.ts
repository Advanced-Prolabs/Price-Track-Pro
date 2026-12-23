import { capturer, code, no, yes } from "@/lib/capture";
/** The customer's own captured pages and how many prices are due. The extension compares addresses by itself. */
export async function GET(req: Request) {
  const c = await capturer(req); if (c.stop) return c.stop;
  const { data, error } = await c.db.rpc("capture_products"); return error ? no(code(error.message)) : yes(data);
}
