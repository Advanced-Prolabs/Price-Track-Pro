/** Holds the id of the customer an administrator is viewing. It grants nothing by itself: the database checks every request. */
export const VIEW_COOKIE = "view_as";
const OWN = /^\/(admin|login|mfa|reset|two-step|register|forgot|auth|api)(\/|$)/;
/** While viewing, nothing may be sent from the customer's pages, and their data export stays closed. Some of those actions would reach the payment provider, which the database can't stop. */
export const blockedWhileViewing = (method: string, path: string) => (method !== "GET" && method !== "HEAD" && !OWN.test(path)) || path === "/settings/export";
