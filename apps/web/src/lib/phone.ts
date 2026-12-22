/** Accepts the ways people write Australian mobiles and returns +614XXXXXXXX. */
export function auMobile(v: string): string | null {
  const d = v.replace(/[\s()-]/g, "");
  const m = /^(?:\+?61|0)?(4\d{8})$/.exec(d);
  return m ? `+61${m[1]}` : null;
}
