import { gunzipSync, gzipSync } from "node:zlib";
import * as cheerio from "cheerio";
import type { PageSnapshot } from "@ptp/engine";

const MAX = 1_500_000;
/**
 * A small copy of a page, kept to test future changes against it without visiting the store again. It drops styles,
 * pictures and program code, and keeps the text and the data the page publishes. No cookies are ever part of it.
 */
export function packSnapshot(p: PageSnapshot): string | null {
  const $ = cheerio.load(p.html);
  $("style,svg,noscript,link,iframe,template,picture source").remove();
  $("script").each((_, el) => { const e = $(el), type = e.attr("type") ?? ""; if (!/json/i.test(type) && (e.attr("src") || !/(state|data|product|props|config|item|meta|store|apollo|redux)\w*\s*=\s*[{[]/i.test(e.text()))) e.remove(); });
  $("*").each((_, el) => { if (el.type !== "tag") return; for (const a of ["style", "srcset", "sizes"]) if (el.attribs[a] !== undefined && !(a === "style" && /display:\s*none/.test(el.attribs[a]!))) delete el.attribs[a]; if (el.attribs.src?.startsWith("data:")) delete el.attribs.src; });
  const html = $.html().replace(/<!--[\s\S]*?-->/g, "");
  const networkJson = p.networkJson.filter((n) => { const s = JSON.stringify(n.body); return s.length < 400_000 && /price/i.test(s); }).slice(0, 8).map((n) => ({ url: n.url.split("?")[0]!, body: n.body }));
  const gz = gzipSync(JSON.stringify({ ...p, headers: {}, html, networkJson }));
  return gz.length > MAX ? null : gz.toString("base64");
}
export function unpackSnapshot(b64: string): PageSnapshot {
  if (typeof b64 !== "string" || b64.length > MAX * 1.4) throw new Error("snapshot too large");
  const p = JSON.parse(gunzipSync(Buffer.from(b64, "base64"), { maxOutputLength: 20_000_000 }).toString("utf8")) as PageSnapshot;
  if (typeof p.html !== "string" || !Array.isArray(p.networkJson) || !Array.isArray(p.rendered)) throw new Error("not a snapshot");
  return p;
}
