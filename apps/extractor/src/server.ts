import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { normaliseCurrency, type PublicData } from "@ptp/engine";
import type { ExtractRequest, ExtractionService, SavedConfig } from "./service";
import type { Act } from "./sessions";

const digest = (s: string) => createHash("sha256").update(s).digest();
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0), text = (v: unknown, max: number) => (typeof v === "string" && v && v.length <= max ? v : null);
const saved = (v: unknown): SavedConfig | null => { const s = v as SavedConfig | null; return s && typeof s === "object" && typeof s.config === "object" ? { config: s.config, revision: Math.trunc(num(s.revision)), approved: s.approved === true } : null; };
const VISITS = ["public_data", "page", "browser"] as const;
const publicData = (v: unknown): PublicData | null => { const p = v as PublicData | null; return p && typeof p === "object" && (p.platform === "shopify" || p.platform === "woocommerce") ? { platform: p.platform, currency: normaliseCurrency(p.currency) } : null; };
const cents = (v: unknown) => (Number.isSafeInteger(v) && (v as number) > 0 ? (v as number) : null);
const ACTS = ["click", "pick", "scroll", "back", "reload", "look", "read"];
const act = (b: Record<string, unknown>): Act | null => { const k = b.kind as string; return !ACTS.includes(k) ? null : k === "scroll" ? { kind: k, dy: num(b.dy) } : k === "click" || k === "pick" ? { kind: k, x: num(b.x), y: num(b.y) } : ({ kind: k } as Act); };
/** Codes a caller can show in words. Anything else is an internal error. */
const EXPECTED = ["session_busy", "session_over", "no_free_browser", "page_not_allowed", "page_did_not_open", "timeout"];

type Service = Pick<ExtractionService, "extract"> & Partial<Pick<ExtractionService, "diagnose" | "replay" | "download" | "openSession" | "act" | "stats" | "sessions" | "healthy">>;
/** Private API for the tracker. It holds no database credentials and returns readings only. */
export function createServer(service: Service, token: string, maxActive = 6): http.Server {
  if (token.length < 24) throw new Error("EXTRACTOR_TOKEN must be at least 24 characters");
  let active = 0;
  const send = (res: http.ServerResponse, code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(body)); };
  return http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/health") return send(res, service.healthy === false ? 503 : 200, { ok: service.healthy !== false, active });
    const path = req.url ?? "", known = ["/v1/extract", "/v1/diagnose", "/v1/replay", "/v1/download", "/v1/session/open", "/v1/session/act", "/v1/session/close"].includes(path);
    if (!(req.method === "POST" && known) && !(req.method === "GET" && path === "/v1/stats")) return send(res, 404, { error: "not_found" });
    if (!timingSafeEqual(digest(req.headers.authorization ?? ""), digest(`Bearer ${token}`))) return send(res, 401, { error: "unauthorised" });
    if (path === "/v1/stats") return send(res, 200, service.stats?.() ?? {});
    // An operator's steps are short and must not be locked out by a full queue.
    const heavy = ["/v1/extract", "/v1/diagnose", "/v1/replay", "/v1/download"].includes(path);
    if (heavy && active >= maxActive) return send(res, 503, { error: "busy" });
    if (heavy) active++;
    try {
      const max = path === "/v1/replay" ? 2_300_000 : 20_000, parts: Buffer[] = []; let size = 0;
      for await (const c of req) { if ((size += (c as Buffer).length) > max) return send(res, 413, { error: "too_large" }); parts.push(c as Buffer); }
      let b: Record<string, unknown>;
      try { b = JSON.parse(Buffer.concat(parts).toString("utf8")); if (typeof b !== "object" || b === null) throw 0; } catch { return send(res, 400, { error: "bad_json" }); }
      const url = text(b.url, 2000), id = text(b.id, 60);
      switch (path) {
        case "/v1/extract": {
          if (!url) return send(res, 400, { error: "bad_url" });
          return send(res, 200, await service.extract({ url, variantKey: text(b.variantKey, 200), allowBrowser: b.allowBrowser !== false, saved: saved(b.saved), order: Array.isArray(b.order) ? VISITS.filter((m) => (b.order as unknown[]).includes(m)) : undefined, compare: b.compare === true, currentCents: cents(b.currentCents), publicData: publicData(b.publicData), patient: b.patient === true, mode: ["discover", "test"].includes(b.mode as string) ? (b.mode as ExtractRequest["mode"]) : "check", knownCents: cents(b.knownCents), keepSnapshot: b.keepSnapshot === true }));
        }
        case "/v1/diagnose": {
          if (!url) return send(res, 400, { error: "bad_url" });
          return send(res, 200, await service.diagnose!({ url, variantKey: text(b.variantKey, 200), saved: saved(b.saved), visible: typeof b.visible === "boolean" ? b.visible : null }));
        }
        case "/v1/replay": {
          const snapshot = text(b.snapshot, 2_200_000); if (!snapshot) return send(res, 400, { error: "bad_snapshot" });
          return send(res, 200, service.replay!({ snapshot, variantKey: text(b.variantKey, 200), saved: saved(b.saved), knownCents: cents(b.knownCents), picked: text(b.picked, 200), propose: b.propose === true }));
        }
        case "/v1/download": {
          const header = text(b.header, 40); if (!url || (header && !/^[a-z0-9-]+$/.test(header))) return send(res, 400, { error: "bad_url" });
          return send(res, 200, await service.download!({ url, header: header ?? "authorization", secret: text(b.secret, 2000), maxBytes: num(b.maxBytes) || 2_000_000, store: b.store === true }));
        }
        case "/v1/session/open": {
          if (!url || !id) return send(res, 400, { error: "bad_url" });
          return send(res, 200, await service.openSession!({ id, url, variantKey: text(b.variantKey, 200), saved: saved(b.saved), minutes: num(b.minutes) || 15, idleMinutes: num(b.idleMinutes) || 4, minDelaySeconds: num(b.minDelaySeconds) || 10 }));
        }
        case "/v1/session/act": { const a = act(b); if (!id || !a) return send(res, 400, { error: "bad_step" }); return send(res, 200, await service.act!(id, a)); }
        default: await service.sessions!.close(id ?? ""); return send(res, 200, { ok: true });
      }
    } catch (e) {
      const m = (e as Error).message; if (EXPECTED.includes(m)) return send(res, 409, { error: m });
      console.error(JSON.stringify({ level: "error", msg: `${path} failed`, error: String(e) })); if (!res.headersSent) send(res, (e as { crash?: boolean }).crash ? 409 : 500, { error: (e as { crash?: boolean }).crash ? "browser_did_not_start" : "internal" });
    } finally { if (heavy) active--; }
  });
}
