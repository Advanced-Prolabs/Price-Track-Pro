import { acceptableUse } from "./acceptable-use";
import { privacy } from "./privacy";
import { terms } from "./terms";
import type { LegalDocument } from "./types";
/** Keys match legal_documents.kind and the page address. */
export const DOCUMENTS: Record<string, LegalDocument> = { terms, privacy, acceptable_use: acceptableUse };
/** Only a lawyer-approved version drops the -draft ending. */
export const isDraft = (d: LegalDocument) => d.version.endsWith("-draft");
