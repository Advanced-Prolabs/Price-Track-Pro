/** The details an administrator can edit, and what to call each one while it is missing. */
export const FIELDS = { legal_name: "legal name of the business", abn: "ABN", address: "business address", state: "state or territory", contact_email: "contact email" };
export type Field = keyof typeof FIELDS;
/** `known` is false while a detail is missing or still holds a made-up value. */
export type Business = Record<Field, { text: string; known: boolean }>;

/** Reads the answer of business_details(). Anything missing or unexpected counts as not known. */
export function readBusiness(data: unknown): Business {
  const row = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const madeUp = Array.isArray(row.placeholders) ? row.placeholders : null;
  return Object.fromEntries((Object.keys(FIELDS) as Field[]).map((k) => {
    let v = typeof row[k] === "string" ? (row[k] as string).trim() : "";
    if (k === "abn") v = v.replace(/^(\d{2})(\d{3})(\d{3})(\d{3})$/, "$1 $2 $3 $4");
    return [k, { text: v || FIELDS[k], known: !!v && madeUp !== null && !madeUp.includes(k) }];
  })) as Business;
}
export const complete = (b: Business) => Object.values(b).every((f) => f.known);
