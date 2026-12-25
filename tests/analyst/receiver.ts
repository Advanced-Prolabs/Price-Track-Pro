import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Price Track's real price receiver, `apps/web/src/app/api/webhooks/prices/[id]/route.ts`, behind a plain HTTP listener.
 *
 * The route is the website's own code: it checks nothing itself and asks the database, through the `supplier_event`
 * function, to verify the signature and decide. This listener only moves bytes between HTTP and that function, so it
 * exercises the same signature check, the same validation and the same persistence the website uses.
 */
export interface Received { supplierId: string; status: number; body: string }
export interface Receiver { url: string; received: Received[]; close: () => Promise<void> }

export async function startReceiver(): Promise<Receiver> {
  const received: Received[] = [];
  const route = (await import("../../apps/web/src/app/api/webhooks/prices/[id]/route")) as {
    POST: (req: Request, ctx: { params: Promise<{ id: string }> }) => Promise<Response>;
  };
  const server = http.createServer(async (req, res) => {
    const m = /^\/api\/webhooks\/prices\/([^/]+)$/.exec(req.url ?? "");
    if (req.method !== "POST" || !m) { res.writeHead(404, { "content-type": "application/json" }); return void res.end('{"error":"not_found"}'); }
    try {
      const parts: Buffer[] = [];
      for await (const c of req) parts.push(c as Buffer);
      const body = Buffer.concat(parts).toString("utf8");
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
      const answer = await route.POST(new Request(`http://127.0.0.1${req.url}`, { method: "POST", headers, body }), { params: Promise.resolve({ id: m[1]! }) });
      const text = await answer.text();
      received.push({ supplierId: m[1]!, status: answer.status, body: text });
      res.writeHead(answer.status, { "content-type": "application/json" });
      return void res.end(text);
    } catch (e) {
      console.error(JSON.stringify({ level: "error", msg: "receiver failed", error: String(e) }));
      res.writeHead(500, { "content-type": "application/json" });
      res.end('{"error":"try_again"}');
    }
  });
  server.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    received,
    close: async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); },
  };
}
