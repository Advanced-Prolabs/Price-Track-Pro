import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { ExtractRequest, ExtractionService } from "./service";

const digest = (s: string) => createHash("sha256").update(s).digest();

/** Private API for the tracker. It holds no database credentials and returns readings only. */
export function createServer(service: Pick<ExtractionService, "extract">, token: string, maxActive = 6): http.Server {
  if (token.length < 24) throw new Error("EXTRACTOR_TOKEN must be at least 24 characters");
  let active = 0;
  const send = (res: http.ServerResponse, code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(body)); };
  return http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/health") return send(res, 200, { ok: true, active });
    if (req.method !== "POST" || req.url !== "/v1/extract") return send(res, 404, { error: "not_found" });
    if (!timingSafeEqual(digest(req.headers.authorization ?? ""), digest(`Bearer ${token}`))) return send(res, 401, { error: "unauthorised" });
    if (active >= maxActive) return send(res, 503, { error: "busy" });
    active++;
    try {
      let raw = "";
      for await (const c of req) if ((raw += c).length > 10_000) return send(res, 413, { error: "too_large" });
      let b: ExtractRequest;
      try { b = JSON.parse(raw); } catch { return send(res, 400, { error: "bad_json" }); }
      if (typeof b.url !== "string" || b.url.length > 2000) return send(res, 400, { error: "bad_url" });
      send(res, 200, await service.extract({ url: b.url, variantKey: typeof b.variantKey === "string" && b.variantKey ? b.variantKey : null, allowBrowser: b.allowBrowser !== false }));
    } catch (e) { console.error(JSON.stringify({ level: "error", msg: "extract failed", error: String(e) })); if (!res.headersSent) send(res, 500, { error: "internal" }); }
    finally { active--; }
  });
}
