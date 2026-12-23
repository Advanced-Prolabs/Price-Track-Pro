import { describe, expect, it } from "vitest";
import { best, change, elsewhereText, every, foundPrice, money, stateOf } from "../src/lib/format";
import type { Monitored } from "../src/lib/types";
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

describe("pasted links", () => {
  it("shows one line for a link pasted several times, and says what it came to last", async () => {
    const { latestLinks, linkKey, linkName } = await import("../src/lib/links"), u = "https://www.thegoodguys.com.au/delonghi-ecam45086t", row = (id: string, url: string, status: "pending" | "failed" | "accepted", at: string) => ({ id, url, status, variant_key: "", result: null, created_at: at });
    expect(linkKey(`${u}?utm_source=google&gclid=1`)).toBe(linkKey(u)); expect(linkKey(`${u}-x`)).not.toBe(linkKey(u));
    expect(latestLinks([row("1", u, "failed", "2026-12-23T00:01"), row("2", `${u}?utm_source=google`, "accepted", "2026-12-23T00:03"), row("3", "https://a.com.au/lamp", "pending", "2026-12-23T00:02")]).map((r) => r.id)).toEqual(["2", "3"]);
    expect(linkName(u)).toBe("thegoodguys.com.au, delonghi ecam45086t"); expect(linkName("not a link")).toBe("not a link");
  });
});

describe("the price checker for a person's own computer", () => {
  it("accepts only this project's Session pooler address, and keeps any password whole", async () => {
    const { databaseAddress } = await import("../../worker/src/connect"), host = "aws-1-ap-southeast-2.pooler.supabase.com", user = "postgres.xufmvbwxnzjqgwgolufk";
    for (const shown of [`postgresql://${user}:[YOUR-PASSWORD]@${host}:5432/postgres`, ` "postgres://${user}@${host}:5432/postgres" `]) { const u = new URL(databaseAddress(shown, "p@ss:/#%1").url!); expect([decodeURIComponent(u.password), u.username, u.host]).toEqual(["p@ss:/#%1", user, `${host}:5432`]); }
    expect(databaseAddress(`postgresql://${user}:x@${host}:6543/postgres`, "x").problem).toMatch(/Session pooler/); expect(databaseAddress("postgresql://postgres:x@db.xufmvbwxnzjqgwgolufk.supabase.co:5432/postgres", "x").problem).toMatch(/Session pooler/);
    expect(databaseAddress(`postgresql://postgres.other:x@${host}:5432/postgres`, "x").problem).toMatch(/another/); expect(databaseAddress("my password", "x").problem).toMatch(/isn't a database address/);
  });
});

describe("a price found by search", () => {
  const p = { cents: 50000, original_cents: null, stock: "unknown", evidence: "GOOGLE_INDEXED_PRICE", confidence: 87, match: 99, at: "2026-12-20T00:00:00.000Z", url: "https://a.example", source: "Google Search" }, research = { state: "FOUND", at: p.at, price: p }, now = Date.parse("2026-12-23T00:00:00Z");
  it("gives way to a newer price from the store and to age", () => { expect(foundPrice({ research, last_confirmed_at: null }, now)).toBe(p); expect(foundPrice({ research, last_confirmed_at: "2026-12-21T00:00:00+00:00" }, now)).toBeNull(); expect(foundPrice({ research, last_confirmed_at: "2026-12-01T00:00:00+00:00" }, now)).toBe(p); expect(foundPrice({ research, last_confirmed_at: null }, now + 14 * 864e5)).toBeNull(); expect(foundPrice({ last_confirmed_at: null }, now)).toBeNull(); });
  it("is never called monitored or confirmed", () => { const s = stateOf({ monitoring_state: "searched", last_status: "blocked", last_reason: "challenge", last_confirmed_at: null, last_checked_at: null, current_cents: null, research }); expect(s.state).toBe("searched"); expect(`${s.text} ${s.detail}`).not.toMatch(/confirmed|monitoring/i); });
});

describe("the same model at another store", () => {
  const l = (name: string, cents: number, state: string) => ({ listing: { id: name, current_cents: cents, monitoring_state: state, stock: "in_stock", last_confirmed_at: null, retailer: { id: name, name } } });
  it("is the price now, even when the closed store had a lower one", () => expect(best({ monitored_listings: [l("Closed", 100, "unavailable"), l("Open", 200, "active")] } as unknown as Monitored)?.id).toBe("Open"));
  it("is never called the closed store's price", () => { const r = { id: "1", name: "JB Hi-Fi" }, t = (state?: string, model: string | null = "AB12") => elsewhereText({ retailer: r, elsewhere: { state, model } }, []); expect(elsewhereText({ retailer: r }, ["The Good Guys"])).toBe("JB Hi-Fi's own price isn't available. We follow the same product at The Good Guys instead."); expect(t("LOOKING")).toMatch(/looking for model AB12/); expect(t("NOT_FOUND")).toMatch(/none of the stores/); expect(t("NO_MODEL", null)).toMatch(/no model number/); expect(t()).toBeNull(); });
});
