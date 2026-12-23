import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { SUPABASE_KEY, SUPABASE_URL } from "./lib/env";
import { blockedWhileViewing, VIEW_COOKIE } from "./lib/viewing";
import { inMaintenance, staysOpen } from "./lib/maintenance";

const PRIVATE = /^\/(dashboard|products|compare|history|alerts|notifications|subscription|settings|support|capture|refresh|welcome|accept|admin|mfa)(\/|$)/;

export async function proxy(req: NextRequest) {
  if (req.cookies.has(VIEW_COOKIE) && blockedWhileViewing(req.method, req.nextUrl.pathname)) return new NextResponse("You are viewing as a customer, so nothing can be changed. Stop viewing first.", { status: 403 });
  const nonce = btoa(crypto.randomUUID());
  const dev = process.env.NODE_ENV === "development";
  const csp = [
    "default-src 'self'", `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`, "style-src 'self' 'unsafe-inline'", "img-src 'self' data: https:", "font-src 'self'",
    `connect-src 'self' ${SUPABASE_URL}${dev ? " ws:" : ""}`, "frame-ancestors 'none'", "base-uri 'self'", "form-action 'self' https://checkout.stripe.com https://billing.stripe.com", "object-src 'none'",
  ].join("; ");
  const headers = new Headers(req.headers);
  headers.set("x-nonce", nonce); headers.set("content-security-policy", csp);
  if (!staysOpen(req.nextUrl.pathname) && (await inMaintenance())) {
    const to = req.nextUrl.clone(); to.pathname = "/maintenance"; to.search = "";
    return NextResponse.rewrite(to, { status: 503, request: { headers }, headers: { "content-security-policy": csp, "retry-after": "600" } });
  }
  let res = NextResponse.next({ request: { headers } });
  const db = createServerClient(SUPABASE_URL, SUPABASE_KEY, {
    cookies: {
      getAll: () => req.cookies.getAll(),
      setAll: (all) => {
        for (const c of all) req.cookies.set(c.name, c.value);
        headers.set("cookie", req.cookies.toString());
        res = NextResponse.next({ request: { headers } });
        for (const c of all) res.cookies.set(c.name, c.value, c.options);
      },
    },
  });
  // Refreshes an expiring session. Pages check the user again before they read anything.
  const { data } = await db.auth.getClaims();
  if (!data && PRIVATE.test(req.nextUrl.pathname)) {
    const to = req.nextUrl.clone(); to.pathname = "/login"; to.search = `?next=${encodeURIComponent(req.nextUrl.pathname)}`;
    return NextResponse.redirect(to);
  }
  res.headers.set("content-security-policy", csp);
  return res;
}
export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico|icon.svg|api/webhooks).*)"] };
