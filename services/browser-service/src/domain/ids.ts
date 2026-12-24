import { randomBytes } from "node:crypto";

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

/** Time-sortable identifier: a 10-char time prefix followed by 12 random chars. */
export function newId(prefix: string): string {
  const time = Date.now().toString(32).padStart(9, "0");
  const bytes = randomBytes(12);
  let random = "";
  for (const byte of bytes) {
    random += ALPHABET[byte % ALPHABET.length];
  }
  return `${prefix}_${time}${random}`;
}

export const newMonitorId = (): string => newId("mon");
export const newExecutionId = (): string => newId("exec");
export const newEventId = (): string => newId("evt");
export const newRequestId = (): string => newId("req");
export const newSessionId = (): string => newId("ses");
export const newProfileId = (): string => newId("prof");
