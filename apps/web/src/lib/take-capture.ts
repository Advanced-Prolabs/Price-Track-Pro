import { canonicalUrl, cleanCapture, readCapture } from "@ptp/engine";
import { capturer, code, no, yes } from "./capture";

/**
 * Takes one page. It was cleaned in the browser, and is cleaned again here before it is kept. A page that came without a
 * click is taken only when its price is clear, because nobody is asked about it.
 */
export async function takeCapture(req: Request, visited: boolean): Promise<Response> {
  const c = await capturer(req); if (c.stop) return c.stop;
  const text = await req.text(); if (text.length > 4_200_000) return no("too_large", 413);
  let raw: Record<string, unknown>; try { raw = JSON.parse(text) as Record<string, unknown>; } catch { return no("bad_capture"); }
  const page = cleanCapture(raw); if (!page) return no("too_large", 413);
  let at; try { at = canonicalUrl(page.url); } catch { return no("not_a_product_page"); }
  const r = readCapture(page, { variantKey: at.variantKey || null });
  if (r.status === "blocked") return no(r.reason === "login_required" ? "private_page" : "challenge"); if (r.reason === "not_a_product_page" || r.reason === "not_found") return no("not_a_product_page");
  if (visited && r.status !== "confirmed") return no("not_clear");
  const what = { p_url: at.url, p_variant: at.variantKey, p_page: page, p_extension: String(raw.extension ?? "").slice(0, 20) };
  const { data, error } = visited ? await c.db.rpc("capture_visited", what)
    : await c.db.rpc("capture_submit", { ...what, p_name: r.product.name?.slice(0, 200) ?? null, p_listing: typeof raw.listing === "string" && /^[0-9a-f-]{36}$/.test(raw.listing) ? raw.listing : null });
  if (error) return no(code(error.message));
  const { data: running } = await c.db.rpc("captures_running");
  return yes({ ...(data as object), running: running === true, reading: { cents: r.amountCents, currency: r.currency, name: r.product.name, status: r.status } });
}
