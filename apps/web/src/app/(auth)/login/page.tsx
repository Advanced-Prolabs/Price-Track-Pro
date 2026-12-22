import type { Metadata } from "next";
import Link from "next/link";
import { login } from "@/actions/auth";
import { ActionForm, Submit } from "@/components/client";
import { Field, Notice } from "@/components/ui";
export const metadata: Metadata = { title: "Sign in" };
export default async function Login({ searchParams }: { searchParams: Promise<{ next?: string; notice?: string }> }) {
  const { next, notice } = await searchParams;
  return <><h1 className="text-2xl font-bold tracking-tight">Sign in</h1>
    {notice && <div className="mt-4"><Notice tone={notice === "confirmed" ? "ok" : "warn"} role="status">{notice === "confirmed" ? "Your link worked. Sign in to continue." : "That link has expired or was already used. Sign in, or ask for a new link."}</Notice></div>}
    <ActionForm action={login} className="mt-6 space-y-4"><input type="hidden" name="next" value={next ?? ""} />
      <Field label="Email address"><input className="field" type="email" name="email" autoComplete="email" required /></Field>
      <Field label="Password"><input className="field" type="password" name="password" autoComplete="current-password" required /></Field>
      <Submit busy="Signing in…" className="w-full">Sign in</Submit></ActionForm>
    <div className="mt-5 flex justify-between text-[15px]"><Link href="/forgot" className="font-medium text-brand underline">Forgot your password?</Link><Link href="/register" className="font-medium text-brand underline">Create an account</Link></div></>;
}
