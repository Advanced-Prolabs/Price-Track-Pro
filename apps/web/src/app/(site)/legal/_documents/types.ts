/** Text may hold links, [words](/path), and business details, {{legal_name}}, filled in from the admin area's record. */
export type Block = string | string[] | { head: string[]; rows: string[][] };
export interface Section { title: string; body: Block[] }
/**
 * `version` must match the row in legal_documents, because that is what a customer's acceptance
 * records. Once anyone has accepted a version, never edit its text: publish a new version.
 */
export interface LegalDocument { title: string; version: string; intro: string; sections: Section[] }
