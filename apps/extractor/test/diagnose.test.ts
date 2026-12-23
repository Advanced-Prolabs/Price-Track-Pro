import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compareVisits, explainVisit, parseConfig } from "@ptp/engine";
import { ExtractionService, type DiagnoseRequest } from "../src/service";
import { createServer } from "../src/server";
import { startShop, type Shop } from "./shop";

/** Everything here runs against the made-up shop. It proves how the diagnosis behaves, not that a real store can be read. */
let shop: Shop, service: ExtractionService;
beforeAll(async () => { shop = await startShop(); service = new ExtractionService({ contactUrl: "https://ptp.example/bot", allowHosts: new Set([shop.host]), sandbox: false, browserSlots: 3, waitUnitMs: 20 }); await service.start(); });
afterAll(async () => { await service.stop(); await shop.close(); });
const look = (path: string, x: Partial<DiagnoseRequest> = {}) => service.diagnose({ url: `http://${shop.host}${path}`, ...x });
const codes = (r: Awaited<ReturnType<typeof look>>) => explainVisit(r.report).map((f) => f.code);

describe.concurrent("a diagnosis", () => {
  it("records a successful visit, cleaned, and finds the product in the page's own data", async () => {
    const r = await look("/data"), v = r.report; expect(v).toMatchObject({ outcome: "read", httpStatus: 200, visible: false }); expect(r.result).toMatchObject({ status: "confirmed", amountCents: 24900 });
    /* The page sends both at the same moment, so either can come first. */ const api = v.requests.filter((q) => q.path === "/api/v2/stock").sort((a, b) => a.method.localeCompare(b.method)); expect(api).toMatchObject([{ method: "GET", keys: ["session", "sku"], status: 200, own: true, json: true, type: "fetch" }, { method: "POST" }]); expect(v.requests[0]).toMatchObject({ type: "document", path: "/data" }); expect(v.requests.find((q) => q.type === "image")).toMatchObject({ failed: "skipped" });
    expect(v.data[0]).toEqual({ source: "/api/v2/stock", field: "price", path: "results.*.cost.sellNow", value: "24900", agrees: true, usable: true }); expect(v.console).toEqual(expect.arrayContaining([{ kind: "error", text: "Lost [email] token [removed]", own: true, times: 1 }, { kind: "warning", text: "slow", own: true, times: 1 }]));
    expect(v.timing!.firstByte).toBeGreaterThan(0); expect(v.totals.requests).toBeGreaterThanOrEqual(4); expect(codes(r)).toEqual(["read", "rule_ready"]); expect(r.insight.shot).not.toBeNull(); expect(JSON.stringify({ ...r, insight: null })).not.toMatch(/SECRET|jo@/);
  });
  it("turns what it found into rules that pass on the same page", async () => {
    const r = await look("/data"), c = r.rules!.config; expect(parseConfig(c).problems).toEqual([]); expect(c).toMatchObject({ method: "auto", dataPaths: [{ kind: "current", label: "/api/v2/stock", path: "results.*.cost.sellNow", unit: "cents" }] });
    const t = await service.extract({ url: `http://${shop.host}/data`, mode: "test", saved: { config: { ...c, selectors: [], method: "browser" }, revision: 1, approved: false } }); expect(t.insight!.test).toMatchObject({ passed: true, cents: 24900 }); expect(t.result.selectors).toEqual({ tried: 1, matched: 1 });
    const again = await look("/data", { saved: { config: c, revision: 1, approved: true } }); expect(again.rules).toBeNull();
  });
  it("tells the truth about our browser, in a hidden and a visible window", async () => {
    const [a, b] = await Promise.all([look("/about-me"), look("/about-me", { visible: true })]); expect(a.report.traits).toMatchObject({ app: "PriceTrackPro 1.0", automated: true, languages: ["en-AU"], timezone: "Australia/Sydney", window: "1366×900" }); expect(b.report).toMatchObject({ visible: true, outcome: "read", traits: { app: "PriceTrackPro 1.0", automated: true } });
    expect(compareVisits(a.report, b.report).findings.map((f) => f.code)).toEqual(["same"]);
  });
  it("names a failed data request and the script that broke on it", async () => { const r = await look("/data-fails"); expect(r.report.outcome).toBe("unread"); expect(codes(r).slice(0, 2)).toEqual(["data_failed", "script_error"]); expect(r.rules).toBeNull(); });
  it("does not call a refused data request a fault", async () => { const r = await look("/data-refused"); expect(codes(r)[0]).toBe("data_refused"); expect(shop.hits.get("/api/closed")).toBe(1); });
  it.each(["/check-page", "/js-check"])("%s: a refusal ends it, and nothing about the page is kept", async (path) => {
    const r = await look(path); expect(r.report).toMatchObject({ outcome: "refused", reason: "challenge", console: [], data: [] }); expect(r.report.requests.map((q) => q.type)).toEqual(["document"]); expect(r.insight.shot).toBeNull(); expect(r.rules).toBeNull(); expect(codes(r)).toEqual(["refused"]); expect(shop.hits.get(path)).toBe(1);
  });
  it("respects the store's rules for robots, also after a redirect", async () => { expect((await look("/private/x")).report).toMatchObject({ outcome: "refused", reason: "robots_disallowed", requests: [] }); expect((await look("/to-private")).report).toMatchObject({ outcome: "refused", reason: "robots_disallowed" }); expect(shop.hits.get("/private/x")).toBeUndefined(); });
  it("explains a page that isn't there and an address it may not open", async () => { expect(codes(await look("/nope"))).toContain("gone"); expect((await service.diagnose({ url: "http://10.0.0.1/" })).report).toMatchObject({ outcome: "failed", reason: "unsafe_url", traits: null }); });
});

it("answers over the private API, and only with the token", async () => {
  const token = "t".repeat(32), server = createServer(service, token).listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r)); const at = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/diagnose`;
  const ask = (auth: string, body: object) => fetch(at, { method: "POST", headers: { authorization: `Bearer ${auth}` }, body: JSON.stringify(body) }); expect((await ask("no", { url: "x" })).status).toBe(401); expect((await ask(token, {})).status).toBe(400);
  const r = await ask(token, { url: `http://${shop.host}/plain`, visible: false }); expect(r.status).toBe(200); expect((await r.json()).report).toMatchObject({ outcome: "read", totals: { failed: 0 } }); server.closeAllConnections(); await new Promise((d) => server.close(d));
});
