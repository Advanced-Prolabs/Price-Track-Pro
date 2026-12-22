import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { logout } from "@/actions/auth";
import { MfaSetup } from "@/components/mfa-setup";
import { Button } from "@/components/ui";
import { getUser, mustSetUpTwoStep } from "@/lib/session";
export const metadata: Metadata = { title: "Set up two-step sign-in" };
export default async function TwoStep() {
  const user = await getUser(); if (!user) redirect("/login"); if (!mustSetUpTwoStep(user)) redirect("/dashboard");
  return <><h1 className="text-2xl font-bold tracking-tight">Set up two-step sign-in</h1><p className="mb-6 mt-2 text-muted">Your account needs a code from your phone as well as your password. Set it up to continue.</p><MfaSetup factorId={null} /><form action={logout} className="mt-3"><Button kind="quiet" className="w-full">Sign out</Button></form></>;
}
