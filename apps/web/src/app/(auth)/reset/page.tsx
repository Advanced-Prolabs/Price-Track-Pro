import type { Metadata } from "next";
import { reset } from "@/actions/auth";
import { ActionForm, Submit } from "@/components/client";
import { Field } from "@/components/ui";
export const metadata: Metadata = { title: "Choose a new password" };
export default async ({ searchParams }: { searchParams: Promise<{ first?: string }> }) => <><h1 className="text-2xl font-bold tracking-tight">Choose a new password</h1>{(await searchParams).first && <p className="mt-2 text-muted">You signed in with a temporary password. Choose your own to continue.</p>}<ActionForm action={reset} className="mt-6 space-y-4"><Field label="New password" hint="At least 10 characters."><input className="field" type="password" name="password" autoComplete="new-password" minLength={10} maxLength={72} required /></Field><Submit busy="Saving…" className="w-full">Save password</Submit></ActionForm></>;
