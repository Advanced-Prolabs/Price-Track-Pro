import { describe, expect, it } from "vitest";
import {
  buildSignatureHeader,
  computeSignature,
  DEFAULT_TOLERANCE_SECONDS,
  parseSignatureHeader,
  verifySignature,
} from "../../src/security/hmac.js";

const SECRET = "test-webhook-secret-0123456789";
const OTHER_SECRET = "another-webhook-secret-9876543210";

describe("computeSignature / buildSignatureHeader", () => {
  it("produces a hex signature and a parsable header", () => {
    const timestamp = 1_700_000_000;
    const body = JSON.stringify({ eventId: "evt_1", price: 549 });
    const signature = computeSignature(SECRET, timestamp, body);
    expect(signature).toMatch(/^[a-f0-9]{64}$/);

    const header = buildSignatureHeader(SECRET, timestamp, body);
    expect(header).toContain(`t=${timestamp}`);
    expect(header).toContain(`v1=${signature}`);
  });
});

describe("parseSignatureHeader", () => {
  it("parses a well-formed header", () => {
    const parsed = parseSignatureHeader("t=1700000000,v1=abc123");
    expect(parsed).toEqual({ timestamp: 1_700_000_000, signatures: ["abc123"] });
  });

  it("parses multiple v1 signatures", () => {
    const parsed = parseSignatureHeader("t=1700000000,v1=abc,v1=def");
    expect(parsed?.signatures).toEqual(["abc", "def"]);
  });

  it("returns null for a malformed header", () => {
    expect(parseSignatureHeader("v1=abc")).toBeNull();
    expect(parseSignatureHeader("t=abc,v1=def")).toBeNull();
    expect(parseSignatureHeader("")).toBeNull();
    expect(parseSignatureHeader(undefined)).toBeNull();
  });
});

describe("verifySignature", () => {
  const body = JSON.stringify({ eventId: "evt_1" });
  const now = 1_700_000_000;

  it("accepts a correctly signed payload", () => {
    const header = buildSignatureHeader(SECRET, now, body);
    expect(verifySignature(body, header, SECRET, { now }).valid).toBe(true);
  });

  it("rejects a missing header", () => {
    const result = verifySignature(body, undefined, SECRET, { now });
    expect(result.valid).toBe(false);
    expect(result.reason).toBe("missing_header");
  });

  it("rejects a tampered body", () => {
    const header = buildSignatureHeader(SECRET, now, body);
    const result = verifySignature(body + " ", header, SECRET, { now });
    expect(result.valid).toBe(false);
    expect(result.reason).toBe("signature_mismatch");
  });

  it("rejects a signature made with a different secret", () => {
    const header = buildSignatureHeader(OTHER_SECRET, now, body);
    const result = verifySignature(body, header, SECRET, { now });
    expect(result.valid).toBe(false);
    expect(result.reason).toBe("signature_mismatch");
  });

  it("rejects a timestamp outside tolerance", () => {
    const header = buildSignatureHeader(SECRET, now - DEFAULT_TOLERANCE_SECONDS - 10, body);
    const result = verifySignature(body, header, SECRET, { now });
    expect(result.valid).toBe(false);
    expect(result.reason).toBe("timestamp_out_of_tolerance");
  });

  it("accepts a rotated (previous) secret", () => {
    const header = buildSignatureHeader(SECRET, now, body);
    const result = verifySignature(body, header, OTHER_SECRET, { now, previousSecret: SECRET });
    expect(result.valid).toBe(true);
  });

  it("never throws on garbage input", () => {
    expect(() => verifySignature(body, "not a header", SECRET, { now })).not.toThrow();
    expect(verifySignature("", "", SECRET, { now }).valid).toBe(false);
  });
});
