import { afterEach, expect, it, vi } from "vitest";
import { inMaintenance, staysOpen } from "../src/lib/maintenance";
afterEach(() => vi.unstubAllGlobals());
const answer = (body: unknown, status = 200) => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));
it("closes only when told to, and remembers for a short time", async () => {
  answer({ maintenance: true }); expect(await inMaintenance(100_000)).toBe(true); answer({ maintenance: false }); expect(await inMaintenance(110_000)).toBe(true); expect(await inMaintenance(125_000)).toBe(false);
});
it("stays open when the answer cannot be had", async () => { answer({ code: "PGRST202" }, 404); expect(await inMaintenance(200_000)).toBe(false); vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("down"); })); expect(await inMaintenance(300_000)).toBe(false); });
it("keeps the way in for administrators", () => { for (const p of ["/admin", "/admin/jobs", "/login", "/mfa", "/auth/confirm", "/api/health"]) expect(staysOpen(p)).toBe(true); for (const p of ["/", "/dashboard", "/administrator", "/register"]) expect(staysOpen(p)).toBe(false); });
