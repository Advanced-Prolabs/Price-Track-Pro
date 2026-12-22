import type { Metadata } from "next";
import { forgot } from "@/actions/auth";
import { ActionForm, Submit } from "@/components/client";
import { Field } from "@/components/ui";
export const metadata: Metadata = { title: "Reset your password" };
export default () => <><h1 className="text-2xl font-bold tracking-tight">Reset your password</h1><p className="mt-1 text-muted">We&apos;ll email you a link to choose a new one.</p><ActionForm action={forgot} className="mt-6 space-y-4"><Field label="Email address"><input className="field" type="email" name="email" autoComplete="email" required /></Field><Submit busy="Sending…" className="w-full">Send link</Submit></ActionForm></>;
