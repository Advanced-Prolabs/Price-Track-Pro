import dns from "node:dns/promises";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import ipaddr from "ipaddr.js";

export class UnsafeUrlError extends Error {}

/** True only for ordinary public internet addresses. Unknown or special ranges are refused. */
export function isPublicAddress(ip: string): boolean {
  let a: ipaddr.IPv4 | ipaddr.IPv6;
  try { a = ipaddr.parse(ip); } catch { return false; }
  if (a instanceof ipaddr.IPv6) {
    if (a.isIPv4MappedAddress()) return isPublicAddress(a.toIPv4Address().toString());
    // 64:ff9b::/96, 6to4 and Teredo can all wrap a private IPv4 address.
    return a.range() === "unicast" && !a.match(ipaddr.parseCIDR("64:ff9b:1::/48")) && !a.match(ipaddr.parseCIDR("fec0::/10"));
  }
  // 168.63.129.16 is a cloud provider's internal endpoint on a public-looking address.
  return a.range() === "unicast" && ip !== "168.63.129.16";
}

export function checkUrl(raw: string, allowHosts: ReadonlySet<string> = new Set()): URL {
  let u: URL;
  try { u = new URL(raw); } catch { throw new UnsafeUrlError("not a valid address"); }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new UnsafeUrlError("only web addresses are allowed");
  if (u.username || u.password) throw new UnsafeUrlError("address contains sign-in details");
  if (allowHosts.has(u.host)) return u;
  if (u.port && u.port !== "80" && u.port !== "443") throw new UnsafeUrlError("unusual port");
  const h = u.hostname.toLowerCase().replace(/\.$/, "");
  if (net.isIP(h.replace(/^\[|\]$/g, ""))) throw new UnsafeUrlError("numeric address");
  if (!h.includes(".") || /(^|\.)(localhost|local|internal|intranet|lan|home|corp|test|invalid|example|onion|arpa)$/.test(h)) throw new UnsafeUrlError("internal name");
  return u;
}

export interface EgressOptions {
  /** host:port values reachable without the public-address check. For tests only. */
  allowHosts?: ReadonlySet<string>;
  resolve?: (host: string) => Promise<string[]>;
  /** Corporate or sandbox proxy to chain through. The public-address check still runs first. */
  upstream?: URL | null;
  maxBytesPerConnection?: number;
}

/**
 * A small forward proxy that every request leaves through, from the plain client and from
 * Chromium alike. It resolves the name itself, checks every address, and connects to the exact
 * address it checked. A redirect, a sub-request or a DNS answer that changes between the check
 * and the connection therefore cannot reach an internal service.
 */
export class EgressProxy {
  private server = http.createServer((req, res) => void this.plain(req, res));
  private sockets = new Set<Duplex>();
  readonly refused: { host: string; reason: string }[] = [];
  constructor(private opts: EgressOptions = {}) {
    this.server.on("connect", (req, sock, head) => void this.tunnel(req.url ?? "", sock, head));
    this.server.on("connection", (s) => { this.sockets.add(s); s.on("close", () => this.sockets.delete(s)); });
    this.server.on("clientError", (_, s) => s.destroy());
  }
  async start(): Promise<string> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  async stop() { for (const s of this.sockets) s.destroy(); await new Promise((r) => this.server.close(r)); }

  private async open(host: string, port: number): Promise<net.Socket> {
    const name = host.replace(/^\[|\]$/g, "");
    const allowed = this.opts.allowHosts?.has(`${name}:${port}`) ?? false;
    let target = name;
    if (!allowed) {
      if (port !== 443 && port !== 80) throw new UnsafeUrlError("unusual port");
      checkUrl(`https://${host}/`);
      const ips = await (this.opts.resolve ?? (async (h) => (await dns.lookup(h, { all: true })).map((a) => a.address)))(name);
      // One internal address among several is enough to refuse: it is the DNS rebinding pattern.
      if (!ips.length || !ips.every(isPublicAddress)) throw new UnsafeUrlError("resolves to an internal address");
      target = ips[0]!;
    }
    if (this.opts.upstream && !allowed) return this.viaUpstream(this.opts.upstream, name, port);
    return new Promise((resolve, reject) => {
      const s = net.connect({ host: target, port, timeout: 15_000 });
      s.once("connect", () => { s.setTimeout(60_000); resolve(s); });
      s.once("timeout", () => s.destroy(new Error("timeout")));
      s.once("error", reject);
    });
  }
  private viaUpstream(up: URL, host: string, port: number): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const auth: Record<string, string> = up.username ? { "Proxy-Authorization": `Basic ${Buffer.from(`${decodeURIComponent(up.username)}:${decodeURIComponent(up.password)}`).toString("base64")}` } : {};
      http.request({ host: up.hostname, port: up.port, method: "CONNECT", path: `${host}:${port}`, headers: { host: `${host}:${port}`, ...auth } })
        .on("connect", (res, s) => (res.statusCode === 200 ? resolve(s as net.Socket) : (s.destroy(), reject(new Error(`network proxy refused ${host}`))))).on("error", reject).end();
    });
  }
  private limit(up: net.Socket, down: { destroy(): unknown }) {
    let n = 0; const max = this.opts.maxBytesPerConnection ?? 40_000_000;
    up.on("data", (c: Buffer) => { if ((n += c.length) > max) { up.destroy(); down.destroy(); } });
  }
  private async tunnel(authority: string, sock: Duplex, head: Buffer) {
    sock.on("error", () => sock.destroy());
    const m = /^(.*):(\d+)$/.exec(authority);
    try {
      if (!m) throw new UnsafeUrlError("bad request");
      const up = await this.open(m[1]!, Number(m[2]));
      this.sockets.add(up); up.on("close", () => { this.sockets.delete(up); sock.destroy(); }); up.on("error", () => sock.destroy()); sock.on("close", () => up.destroy());
      this.limit(up, sock);
      sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) up.write(head);
      up.pipe(sock); sock.pipe(up);
    } catch (e) { this.deny(m?.[1] ?? authority, e); sock.end(`HTTP/1.1 ${e instanceof UnsafeUrlError ? 403 : 502} Refused\r\nx-egress: ${e instanceof UnsafeUrlError ? "unsafe" : "failed"}\r\nconnection: close\r\n\r\n`); }
  }
  private async plain(req: http.IncomingMessage, res: http.ServerResponse) {
    try {
      const u = new URL(req.url ?? "");
      if (u.protocol !== "http:") throw new UnsafeUrlError("bad request");
      const socket = await this.open(u.hostname, Number(u.port || 80));
      this.limit(socket, req);
      const headers = { ...req.headers, host: u.host, connection: "close" } as http.OutgoingHttpHeaders; delete headers["proxy-connection"];
      const out = http.request({ createConnection: () => socket, method: req.method, path: u.pathname + u.search, headers }, (r) => { res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res); });
      out.on("error", () => { if (!res.headersSent) res.writeHead(502, { "x-egress": "failed" }); res.end(); });
      req.pipe(out);
    } catch (e) { this.deny(req.url ?? "", e); res.writeHead(e instanceof UnsafeUrlError ? 403 : 502, { "x-egress": e instanceof UnsafeUrlError ? "unsafe" : "failed" }); res.end(); }
  }
  private deny(host: string, e: unknown) { this.refused.push({ host, reason: e instanceof Error ? e.message : String(e) }); if (this.refused.length > 200) this.refused.shift(); }
}
