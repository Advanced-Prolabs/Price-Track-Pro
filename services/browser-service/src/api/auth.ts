import { createHash, timingSafeEqual } from "node:crypto";

/**
 * API key authentication.
 *
 * Keys arrive either as `X-API-Key: <key>` or `Authorization: Bearer <key>`.
 * Comparison is constant-time over SHA-256 digests so the key length and
 * content cannot be inferred from response timing. The digest is also the
 * identity we write to the audit log — the key itself is never stored or logged.
 */

export interface AuthResult {
  ok: boolean;
  /** Non-secret identifier for the key (first 16 hex chars of its SHA-256). */
  fingerprint?: string;
  reason?: "missing" | "invalid";
}

export function fingerprintApiKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex").slice(0, 16);
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Extracts the presented key from the two supported header shapes. */
export function extractPresentedKey(headers: Record<string, unknown>): string | null {
  const apiKey = headers["x-api-key"];
  if (typeof apiKey === "string" && apiKey.trim().length > 0) return apiKey.trim();

  const authorization = headers["authorization"];
  if (typeof authorization === "string") {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (match && match[1]) return match[1].trim();
  }
  return null;
}

export function authenticate(providedKey: string | null, allowedKeys: string[]): AuthResult {
  if (!providedKey) return { ok: false, reason: "missing" };
  const presented = digest(providedKey);
  let matched: string | null = null;
  // Compare against every key so the loop cost does not depend on which key matched.
  for (const candidate of allowedKeys) {
    const expected = digest(candidate);
    if (presented.length === expected.length && timingSafeEqual(presented, expected)) {
      matched = candidate;
    }
  }
  if (matched === null) return { ok: false, reason: "invalid" };
  return { ok: true, fingerprint: fingerprintApiKey(matched) };
}
