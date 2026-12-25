import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Webhook signing.
 *
 * Header format (Stripe-style, easy to verify in any runtime):
 *   X-PriceTrack-Signature: t=<unix seconds>,v1=<hex hmac-sha256>
 * The signed payload is the exact request body bytes prefixed with "<t>.".
 */

export const SIGNATURE_HEADER = "x-pricetrack-signature";
export const EVENT_ID_HEADER = "x-pricetrack-event-id";
export const EVENT_TYPE_HEADER = "x-pricetrack-event-type";
export const DELIVERY_ATTEMPT_HEADER = "x-pricetrack-delivery-attempt";
export const TIMESTAMP_HEADER = "x-pricetrack-timestamp";
/**
 * Stable per-event key. A receiver that keeps its own ledger can deduplicate on
 * this instead of parsing the payload. The Price Track receiver deduplicates on
 * eventId inside the body and ignores this header.
 */
export const IDEMPOTENCY_KEY_HEADER = "x-pricetrack-idempotency-key";

export const DEFAULT_TOLERANCE_SECONDS = 300;

export function computeSignature(secret: string, timestamp: number, rawBody: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
}

export function buildSignatureHeader(secret: string, timestamp: number, rawBody: string): string {
  return `t=${timestamp},v1=${computeSignature(secret, timestamp, rawBody)}`;
}

export interface ParsedSignature {
  timestamp: number;
  signatures: string[];
}

export function parseSignatureHeader(header: string | undefined | null): ParsedSignature | null {
  if (!header) return null;
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const [key, value] = part.split("=", 2);
    if (!key || !value) continue;
    if (key.trim() === "t") {
      const parsed = Number.parseInt(value.trim(), 10);
      if (Number.isFinite(parsed)) timestamp = parsed;
    } else if (key.trim() === "v1") {
      signatures.push(value.trim());
    }
  }
  if (timestamp === null || signatures.length === 0) return null;
  return { timestamp, signatures };
}

export interface VerifyOptions {
  toleranceSeconds?: number;
  now?: number;
  /** Accept a second secret during rotation. */
  previousSecret?: string;
}

export interface VerifyResult {
  valid: boolean;
  reason?: "missing_header" | "malformed_header" | "timestamp_out_of_tolerance" | "signature_mismatch";
}

/** Verifies a delivered payload. Never throws. */
export function verifySignature(
  rawBody: string,
  header: string | undefined | null,
  secret: string,
  options: VerifyOptions = {},
): VerifyResult {
  const parsed = parseSignatureHeader(header);
  if (!header) return { valid: false, reason: "missing_header" };
  if (!parsed) return { valid: false, reason: "malformed_header" };

  const nowSeconds = options.now ?? Math.floor(Date.now() / 1000);
  const tolerance = options.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  if (Math.abs(nowSeconds - parsed.timestamp) > tolerance) {
    return { valid: false, reason: "timestamp_out_of_tolerance" };
  }

  const secrets = [secret, options.previousSecret].filter((value): value is string => Boolean(value));
  for (const candidateSecret of secrets) {
    const expected = computeSignature(candidateSecret, parsed.timestamp, rawBody);
    const expectedBuffer = Buffer.from(expected, "hex");
    for (const provided of parsed.signatures) {
      const providedBuffer = Buffer.from(provided, "hex");
      if (providedBuffer.length === expectedBuffer.length && timingSafeEqual(providedBuffer, expectedBuffer)) {
        return { valid: true };
      }
    }
  }
  return { valid: false, reason: "signature_mismatch" };
}
