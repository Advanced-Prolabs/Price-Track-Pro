import type { Metadata } from "next";
import Link from "next/link";
import { register } from "@/actions/auth";
import { ActionForm, Submit } from "@/components/client";
import { Field } from "@/components/ui";
export const metadata: Metadata = { title: "Create an account" };
export default () => <><h1 className="text-2xl font-bold tracking-tight">Create an account</h1><p className="mt-1 text-muted">Then start your 30-day free trial. No card needed.</p>
  <ActionForm action={register} className="mt-6 space-y-4">
    <Field label="Name (optional)"><input className="field" name="name" autoComplete="name" maxLength={80} /></Field>
    <Field label="Email address"><input className="field" type="email" name="email" autoComplete="email" required /></Field>
    <Field label="Password" hint="At least 10 characters."><input className="field" type="password" name="password" autoComplete="new-password" minLength={10} maxLength={72} required /></Field>
    <p className="text-sm text-muted">You must be 18 or over. We collect your name, email address and the products you track, to run your account and send alerts. Suppliers in the United States and Singapore handle some of it. The <Link href="/legal/privacy" target="_blank" className="underline">privacy policy</Link> explains this and how to complain.</p>
    <label className="flex gap-3 text-[15px]"><input type="checkbox" name="accept" required className="mt-1 size-4 shrink-0 accent-brand" /><span>I am 18 or over, I accept the <Link href="/legal/terms" target="_blank" className="font-medium text-brand underline">terms and conditions</Link> and have read the <Link href="/legal/privacy" target="_blank" className="font-medium text-brand underline">privacy policy</Link>.</span></label>
    <Submit busy="Creating account…" className="w-full">Create account</Submit>
  </ActionForm><p className="mt-5 text-center text-[15px]">Already have an account? <Link href="/login" className="font-medium text-brand underline">Sign in</Link></p></>;
