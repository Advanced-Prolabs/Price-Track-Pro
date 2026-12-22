/** Only a path inside this site may be used as a redirect. */
export function safeNext(v: string | null | undefined, fallback = "/dashboard"): string {
  return v && /^\/(?![/\\])[\w\-/?=&%.]*$/.test(v) ? v : fallback;
}
