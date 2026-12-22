import { describe, expect, it } from "vitest";
import { businessDetails, gstRegistered, mayCharge } from "../src/lib/billing/gst";
import { stripeFromEnv } from "../src/lib/billing/stripe";
const db = (data: unknown, code?: string) => ({ rpc: async () => ({ data, error: code ? { code, message: "x" } : null }) }) as never;
const real = { gst_registered: true, is_placeholder: false }, invented = { gst_registered: false, is_placeholder: true };
describe("business details", () => {
  it("turn GST on only when they say so", async () => { expect(await gstRegistered(db(real))).toBe(true); expect(await gstRegistered(db(invented))).toBe(false); expect(await gstRegistered(db(null, "PGRST202"))).toBe(false); });
  it("are never guessed when they cannot be read", async () => { await expect(businessDetails(db(null, "08006"))).rejects.toThrow(); });
  it("must be real before real money is taken", () => { expect(mayCharge(true, real)).toBe(true); expect(mayCharge(true, invented)).toBe(false); expect(mayCharge(true, null)).toBe(false); expect(mayCharge(false, invented)).toBe(true); });
  it("know a live key from a sandbox key", () => { const live = (k: string) => stripeFromEnv({ STRIPE_SECRET_KEY: k, STRIPE_WEBHOOK_SECRET: "x" })!.live; expect(live("sk_live_x")).toBe(true); expect(live("rk_live_x")).toBe(true); expect(live("sk_test_x")).toBe(false); });
});
