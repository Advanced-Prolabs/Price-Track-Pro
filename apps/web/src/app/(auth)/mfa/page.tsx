import type { Metadata } from "next";
import { logout, verifyMfa } from "@/actions/auth";
import { ActionForm, Submit } from "@/components/client";
import { Button, Field } from "@/components/ui";
export const metadata: Metadata = { title: "Two-step sign-in" };
export default async function Mfa({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  return <><h1 className="text-2xl font-bold tracking-tight">Enter your code</h1><p className="mt-1 text-muted">Open your authenticator app and enter the 6-digit code for Price Track Pro.</p>
    <ActionForm action={verifyMfa} className="mt-6 space-y-4"><input type="hidden" name="next" value={(await searchParams).next ?? ""} /><Field label="Code"><input className="field num" name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]{6,7}" required autoFocus /></Field><Submit busy="Checking…" className="w-full">Continue</Submit></ActionForm>
    <form action={logout} className="mt-3"><Button kind="quiet" className="w-full">Sign out</Button></form></>;
}
