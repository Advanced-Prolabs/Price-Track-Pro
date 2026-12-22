import { adapterFor } from "./adapters";

const TRACKING = /^(utm_\w+|gclid|gbraid|wbraid|fbclid|msclkid|dclid|ttclid|mc_[ce]id|_ga|_gl|cmpid|cid|ref|ref_|affid|irclickid|irgwc|srsltid|clickid|awc|source|sessionid|sid|email|token)$/i;

/** One address per product page, without tracking or personal parameters. */
export function canonicalUrl(raw: string, variantKey?: string | null): { url: string; variantKey: string } {
  const u = new URL(raw.trim());
  u.hash = ""; u.hostname = u.hostname.toLowerCase().replace(/\.$/, "");
  if (u.protocol === "http:") u.protocol = "https:";
  for (const k of [...u.searchParams.keys()]) if (TRACKING.test(k)) u.searchParams.delete(k);
  u.searchParams.sort();
  if (u.pathname.length > 1) u.pathname = u.pathname.replace(/\/+$/, "");
  const a = adapterFor(u);
  const key = variantKey || a.variantFromUrl?.(u) || "";
  return { url: key && a.variantUrl ? a.variantUrl(u, key) : u.href, variantKey: key };
}
