import { acceptableUse } from "./acceptable-use";
import { privacy } from "./privacy";
import { terms } from "./terms";
import type { LegalDocument } from "./types";
/** Keys match legal_documents.kind and the page address. */
export const DOCUMENTS: Record<string, LegalDocument> = { terms, privacy, acceptable_use: acceptableUse };
/** A document stays a draft until its version says otherwise and every unknown fact is filled in. */
export const isDraft = (d: LegalDocument) => d.version.endsWith("-draft") || JSON.stringify(d).includes("{{");
