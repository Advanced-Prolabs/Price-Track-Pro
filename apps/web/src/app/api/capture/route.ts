import { canonicalUrl } from "@ptp/engine";
import { capturer, code, no, yes } from "@/lib/capture";
import { takeCapture } from "@/lib/take-capture";

/** What is known about the page that is open, before anything is captured. Without an address it says only whether the customer agreed. */
export async function GET(req: Request) {
  const c = await capturer(req); if (c.stop) return c.stop;
  const url = new URL(req.url).searchParams.get("url"); let page = { url: "", variantKey: "" }; if (url) try { page = canonicalUrl(url); } catch { return no("not_a_product_page"); }
  const { data, error } = await c.db.rpc("capture_info", { p_url: page.url, p_variant: page.variantKey }); return error ? no(code(error.message), 500) : yes(data);
}
/** Takes one page that the customer pressed Capture Product on. */
export const POST = (req: Request) => takeCapture(req, false);
