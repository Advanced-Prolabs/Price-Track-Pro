import { describe, expect, it } from "vitest";
import { extractFromPage, shouldRender } from "../src";
import { FIXTURES, snapshot } from "./fixtures";

describe("sample pages", () => {
  it.each(FIXTURES.map((f) => [f.id, f] as const))("%s", (_, f) => {
    const r = extractFromPage(snapshot(f), { variantKey: f.variantKey });
    const ctx = JSON.stringify({ s: r.status, reason: r.reason, c: r.amountCents, conf: r.confidence, cand: r.candidates, notes: r.notes }, null, 1);
    expect([f.expect.status].flat(), ctx).toContain(r.status);
    expect(r.amountCents, ctx).toBe(f.expect.cents);
    for (const k of ["originalCents", "memberCents", "currency", "stock", "reason"] as const) if (f.expect[k] !== undefined) expect(r[k], `${k} ${ctx}`).toBe(f.expect[k]);
  });

  it("never confirms a wrong price", () => {
    const wrong = FIXTURES.map((f) => ({ f, r: extractFromPage(snapshot(f), { variantKey: f.variantKey }) })).filter(({ f, r }) => r.status === "confirmed" && r.amountCents !== f.expect.cents);
    expect(wrong.map((w) => w.f.id)).toEqual([]);
  });

  it("does not open a browser after a refusal", () => {
    for (const id of ["challenge", "forbidden", "rate-limited", "gone"]) expect(shouldRender(extractFromPage(snapshot(FIXTURES.find((f) => f.id === id)!)))).toBe(false);
    expect(shouldRender(extractFromPage(snapshot(FIXTURES.find((f) => f.id === "structured-only")!)))).toBe(true);
  });
});
