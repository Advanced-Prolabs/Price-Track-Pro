import type { Metadata } from "next";
import { MfaSetup } from "@/components/mfa-setup";
import { PageHead } from "@/components/ui";
import { A, Panel } from "../_components/parts";
import { requireAdmin } from "../_lib/admin";
export const metadata: Metadata = { title: "My sign-in" };
export default async function SignIn() {
  const a = await requireAdmin(); if (a.stop) return a.stop;
  const { data } = await a.db.auth.mfa.listFactors(), { data: rule } = await a.db.from("system_settings").select("value").eq("key", "admin_requires_mfa").maybeSingle(), must = rule?.value === true;
  return <div className="max-w-2xl space-y-6"><PageHead title="My sign-in" lead="How you get into the admin area." />
    <Panel title="Two-step sign-in" note={must ? "Every administrator has to use it. If you turn it off, this area closes until you set it up again." : "Your choice. We recommend it, because this account can change every customer's account."}><MfaSetup factorId={data?.totp[0]?.id ?? null} intro="Asks for a code from an authenticator app on your phone, such as Google Authenticator or Microsoft Authenticator, as well as your password." /></Panel>
    <p className="text-muted">Change your name or password in <A href="/settings">Account settings</A>.</p></div>;
}
