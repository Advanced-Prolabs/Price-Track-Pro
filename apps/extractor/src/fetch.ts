import http from "node:http";
import tls from "node:tls";
import zlib from "node:zlib";
import { checkUrl, UnsafeUrlError } from "./net";

export class FetchError extends Error {
  constructor(readonly kind: "timeout" | "network_error" | "navigation_failed" | "too_large" | "unsupported_content" | "unsafe_url", message: string) { super(message); }
}
/** A dead name, a bad certificate or a redirect loop is the address's fault. The rest is the network's. */
export const failureOf = (message: string) => (/ENOTFOUND|NAME_NOT_RESOLVED|CERT|certificate|self.signed|ERR_TOO_MANY_REDIRECTS|ERR_SSL|ERR_ABORTED|INVALID_URL/i.test(message) ? "navigation_failed" as const : "network_error" as const);
export interface Fetched { status: number; headers: Record<string, string>; body: string; finalUrl: string }
export interface FetchOptions { proxy: string; userAgent: string; allowHosts?: ReadonlySet<string>; timeoutMs?: number; maxBytes?: number; accept?: string; onHop?: (url: URL) => Promise<void>; /** Sent to the first host only, never after a redirect to another one. */ headers?: Record<string, string>; /** For feeds: any kind of file. */ anyType?: boolean }

/** Fetches a page through the egress proxy, checking the address again at every redirect. */
export async function fetchPage(url: string, o: FetchOptions): Promise<Fetched> {
  const deadline = Date.now() + (o.timeoutMs ?? 20_000);
  const cookies = new Map<string, Map<string, string>>();
  let current = safe(url, o); const first = current.host;
  for (let hop = 0; hop < 8; hop++) {
    if (hop > 0) await o.onHop?.(current);
    const r = await once(current, hop > 0 && current.host !== first ? { ...o, headers: undefined } : o, deadline, cookies);
    const loc = r.headers.location;
    if (![301, 302, 303, 307, 308].includes(r.status) || !loc) return { ...r, finalUrl: current.href };
    current = safe(new URL(loc, current).href, o);
  }
  throw new FetchError("navigation_failed", "too many redirects");
}

function safe(url: string, o: FetchOptions): URL {
  try { return checkUrl(url, o.allowHosts); } catch (e) { throw new FetchError("unsafe_url", (e as Error).message); }
}

function once(u: URL, o: FetchOptions, deadline: number, cookies: Map<string, Map<string, string>>): Promise<Omit<Fetched, "finalUrl">> {
  const max = o.maxBytes ?? 8_000_000, left = deadline - Date.now(), proxy = new URL(o.proxy);
  const jar = cookies.get(u.host);
  const headers = {
    host: u.host, "user-agent": o.userAgent, accept: o.accept ?? "text/html,application/xhtml+xml;q=0.9", "accept-language": "en-AU,en;q=0.9", "accept-encoding": "gzip, deflate, br", connection: "close", ...o.headers,
    ...(jar?.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
  };
  return new Promise((resolve, reject) => {
    if (left <= 0) return reject(new FetchError("timeout", "took too long"));
    const open: { destroy(): void }[] = [];
    const timer = setTimeout(() => fail(new FetchError("timeout", "took too long")), left);
    const fail = (e: Error) => { clearTimeout(timer); for (const x of open) x.destroy(); reject(e instanceof FetchError ? e : new FetchError(failureOf(e.message), e.message)); };
    const onResponse = (res: http.IncomingMessage) => {
      if (res.headers["x-egress"]) return fail(new FetchError(res.headers["x-egress"] === "unsafe" ? "unsafe_url" : "network_error", "address refused"));
      const type = String(res.headers["content-type"] ?? "text/html");
      if (res.statusCode === 200 && !o.anyType && !/(html|xml|text\/plain|json)/i.test(type)) return fail(new FetchError("unsupported_content", type));
      const enc = res.headers["content-encoding"] ?? (o.anyType && (/gzip/i.test(type) || u.pathname.endsWith(".gz")) ? "gzip" : undefined);
      const stream = enc === "br" ? res.pipe(zlib.createBrotliDecompress()) : enc === "gzip" || enc === "deflate" ? res.pipe(zlib.createUnzip()) : res;
      const chunks: Buffer[] = []; let n = 0;
      // Counted after decompression, so a small file that expands enormously is stopped too.
      stream.on("data", (c: Buffer) => { if ((n += c.length) > max) fail(new FetchError("too_large", `over ${max} bytes`)); else chunks.push(c); });
      stream.on("error", fail); res.on("error", fail);
      stream.on("end", () => {
        clearTimeout(timer);
        for (const c of res.headers["set-cookie"] ?? []) { const m = /^([^=;]+)=([^;]*)/.exec(c); if (m) { const j = cookies.get(u.host) ?? new Map(); j.set(m[1]!, m[2]!); cookies.set(u.host, j); } }
        const charset = /charset=["']?([\w-]+)/i.exec(type)?.[1] ?? "utf-8";
        let body: string; try { body = new TextDecoder(charset).decode(Buffer.concat(chunks)); } catch { body = Buffer.concat(chunks).toString("utf8"); }
        resolve({ status: res.statusCode ?? 0, headers: Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k, String(v)])), body });
      });
    };
    if (u.protocol === "http:") {
      const req = http.get({ host: proxy.hostname, port: proxy.port, path: u.href, headers }, onResponse); open.push(req); req.on("error", fail); return;
    }
    const authority = `${u.hostname}:${u.port || 443}`;
    const c = http.request({ host: proxy.hostname, port: proxy.port, method: "CONNECT", path: authority, headers: { host: authority } });
    open.push(c); c.on("error", fail);
    c.on("connect", (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); return fail(new FetchError(res.headers["x-egress"] === "unsafe" ? "unsafe_url" : "network_error", "address refused")); }
      const secure = tls.connect({ socket, servername: u.hostname, ALPNProtocols: ["http/1.1"] }); open.push(secure); secure.on("error", fail);
      secure.once("secureConnect", () => { const req = http.get({ createConnection: () => secure, path: u.pathname + u.search, headers }, onResponse); req.on("error", fail); });
    });
    c.end();
  });
}
export { UnsafeUrlError };
