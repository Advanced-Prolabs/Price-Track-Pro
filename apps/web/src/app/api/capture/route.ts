import { canonicalUrl, cleanCapture, readCapture } from "@ptp/engine";
import { capturer, code, no, yes } from "@/lib/capture";

/** What is known about the page that is open, before anything is captured. Without an address it says only whether the customer agreed. */
export async function GET(req: Request) {
  const c = await capturer(req); if (c.stop) return c.stop;
  const url = new URL(req.url).searchParams.get("url"); let page = { url: "", variantKey: "" }; if (url) try { page = canonicalUrl(url); } catch { return no("not_a_product_page"); }
  const { data, error } = await c.db.rpc("capture_info", { p_url: page.url, p_variant: page.variantKey }); return error ? no(code(error.message), 500) : yes(data);
}
/** Takes one page. It was cleaned in the browser, and is cleaned again here before it is kept. */
export async function POST(req: Request) {
  const c = await capturer(req); if (c.stop) return c.stop;
  const text = await req.text(); if (text.length > 4_200_000) return no("too_large", 413);
  let raw: Record<string, unknown>; try { raw = JSON.parse(text) as Record<string, unknown>; } catch { return no("bad_capture"); }
  const page = cleanCapture(raw); if (!page) return no("too_large", 413);
  let at; try { at = canonicalUrl(page.url); } catch { return no("not_a_product_page"); }
  const r = readCapture(page, { variantKey: at.variantKey || null });
  if (r.status === "blocked") return no(r.reason === "login_required" ? "private_page" : "challenge"); if (r.reason === "not_a_product_page" || r.reason === "not_found") return no("not_a_product_page");
  const { data, error } = await c.db.rpc("capture_submit", { p_url: at.url, p_variant: at.variantKey, p_page: page, p_extension: String(raw.extension ?? "").slice(0, 20), p_name: r.product.name?.slice(0, 200) ?? null, p_listing: typeof raw.listing === "string" && /^[0-9a-f-]{36}$/.test(raw.listing) ? raw.listing : null });
  if (error) return no(code(error.message));
  const { data: running } = await c.db.rpc("captures_running");
  return yes({ ...(data as object), running: running === true, reading: { cents: r.amountCents, currency: r.currency, name: r.product.name, status: r.status } });
}
