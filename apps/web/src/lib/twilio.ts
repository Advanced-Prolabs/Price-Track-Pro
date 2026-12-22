import { createHmac, timingSafeEqual } from "node:crypto";
/** Twilio signs the address followed by every field in name order. */
export function validTwilio(token: string, signature: string, url: string, fields: Record<string, string>): boolean {
  const want = createHmac("sha1", token).update(url + Object.keys(fields).sort().map((k) => k + fields[k]).join("")).digest();
  const got = Buffer.from(signature, "base64");
  return got.length === want.length && timingSafeEqual(got, want);
}
