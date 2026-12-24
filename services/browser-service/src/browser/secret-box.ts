import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/**
 * Encryption for stored browser session material.
 *
 * A persistent Chromium profile keeps cookies, localStorage and IndexedDB on
 * disk. Those are credentials: a stolen cookie jar is a stolen retailer login.
 * Chromium's own on-disk cookie encryption on Linux is derived from a fixed
 * key, so it is not protection at all.
 *
 * Two things therefore happen:
 *   1. the profile directory is created with owner-only permissions, and
 *   2. a portable snapshot of the session (`context.storageState()`) is written
 *      as an AES-256-GCM ciphertext with an authenticated header, so a profile
 *      can be restored after its directory is lost and the material at rest is
 *      not readable without the service's key.
 *
 * The key never leaves this module: callers pass a secret, and only fingerprints
 * of it are ever logged.
 */

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const VERSION = 1;

export interface EncryptedEnvelope {
  v: number;
  alg: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

/** Derives a 32-byte key from a configured secret without storing the secret. */
export function deriveKey(secret: string, context = "price-track-browser-session-state"): Buffer {
  if (secret.length === 0) throw new Error("cannot derive a key from an empty secret");
  const derived = hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.from("price-track-browser-service", "utf8"), Buffer.from(context, "utf8"), 32);
  return Buffer.from(derived);
}

export function encryptJson(value: unknown, key: Buffer): EncryptedEnvelope {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const plaintext = Buffer.from(JSON.stringify(value), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    v: VERSION,
    alg: ALGORITHM,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

/**
 * Decrypts an envelope produced by `encryptJson`. A tampered ciphertext, a
 * wrong key and a malformed envelope all throw — callers treat a failure as
 * "no usable stored state" and start a fresh session rather than trusting it.
 */
export function decryptJson<T>(envelope: unknown, key: Buffer): T {
  if (typeof envelope !== "object" || envelope === null) throw new Error("stored session state is not an object");
  const e = envelope as Partial<EncryptedEnvelope>;
  if (e.v !== VERSION || e.alg !== ALGORITHM) throw new Error("stored session state has an unexpected format");
  if (typeof e.iv !== "string" || typeof e.tag !== "string" || typeof e.ciphertext !== "string") {
    throw new Error("stored session state is incomplete");
  }
  const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(e.iv, "base64"));
  decipher.setAuthTag(Buffer.from(e.tag, "base64"));
  const plaintext = Buffer.concat([decipher.update(Buffer.from(e.ciphertext, "base64")), decipher.final()]);
  return JSON.parse(plaintext.toString("utf8")) as T;
}

/** A non-reversible fingerprint of a secret, safe to log. */
export function keyFingerprint(secret: string): string {
  return deriveKey(secret, "fingerprint").toString("hex").slice(0, 12);
}
