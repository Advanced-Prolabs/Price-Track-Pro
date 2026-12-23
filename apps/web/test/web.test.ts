import { describe, expect, it } from "vitest";
import { change, every, money, stateOf } from "../src/lib/format";
import { safeNext } from "../src/lib/next-path";
import { auMobile } from "../src/lib/phone";
describe("formatting", () => {
  it("shows cents only when there are some", () => { expect(money(129900)).toBe("$1,299"); expect(money(129995)).toBe("$1,299.95"); expect(money(null)).toBe("No price yet"); });
  it("works out changes without dividing by nothing", () => { expect(change(100000, 90000)).toBe(-10); expect(change(null, 5)).toBeNull(); expect(change(5, 5)).toBeNull(); });
  it("describes how often", () => { expect(every(1440)).toBe("once a day"); expect(every(360)).toBe("every 6 hours"); });
  it("never calls an unverified price confirmed", () => { for (const s of ["probable", "unverified", "extraction_failed", "blocked", "price_changed_unexpectedly"]) for (const at of [null, "2026-12-22T00:00:00Z"]) expect(stateOf({ last_status: s, last_reason: null, last_confirmed_at: at, current_cents: null } as never).tone).not.toBe("ok"); expect(stateOf({ last_status: "confirmed", last_confirmed_at: "2026-12-22T00:00:00Z", monitoring_state: "delayed", current_cents: 100 } as never).tone).toBe("warn"); });
});
describe("redirects after sign-in", () => {
  it("stay on this site", () => { expect(safeNext("/products/1")).toBe("/products/1"); for (const bad of ["https://evil.example", "//evil.example", "/\\evil.example", "javascript:alert(1)", ""]) expect(safeNext(bad)).toBe("/dashboard"); });
});
describe("mobile numbers", () => {
  it("accepts Australian mobiles only", () => { for (const n of ["0412 345 678", "+61 412 345 678", "61412345678"]) expect(auMobile(n)).toBe("+61412345678"); for (const n of ["02 9999 9999", "+1 415 555 0100", "1234"]) expect(auMobile(n)).toBeNull(); });
});
