import "server-only";
import { cache, type JSX } from "react";
import { notFound, redirect } from "next/navigation";
import type { SupabaseClient } from "@supabase/supabase-js";
import { MfaSetup } from "@/components/mfa-setup";
import { Card, Empty } from "@/components/ui";
import { getUser, hasTemporaryPassword, mustSetUpTwoStep, needsSecondStep } from "@/lib/session";
import { supabase } from "@/lib/supabase/server";

export interface Me { roles: string[]; permissions: string[]; needs_second_step: boolean }
export const adminSession = cache(async () => {
  const user = await getUser(); if (!user) redirect("/login?next=/admin");
  const db = await supabase();
  if (await needsSecondStep(db, user)) redirect("/mfa?next=/admin");
  if (hasTemporaryPassword(user)) redirect("/reset?first=1");
  if (mustSetUpTwoStep(user)) redirect("/two-step");
  const { data, error } = await db.rpc("admin_me"); if (error) throw new Error(error.message);
  // Someone without a role is told nothing about this area.
  if (!data) notFound();
  return { user, twoStep: !!user.factors?.some((f) => f.status === "verified"), db: db as SupabaseClient, me: data as Me };
});

type Ok = { stop: null; db: SupabaseClient; userId: string; twoStep: boolean; can: (p: string) => boolean; load: <T>(fn: string, args?: object) => Promise<T> };
/**
 * Every admin page starts here. The database checks the same permission again for each read and change,
 * so this only decides which message to show.
 */
export async function requireAdmin(permission?: string): Promise<Ok | { stop: JSX.Element }> {
  const { db, me, user, twoStep } = await adminSession();
  if (me.needs_second_step) return { stop: <Card className="max-w-2xl"><h1 className="text-2xl font-bold tracking-tight">One step left to open the admin area</h1><p className="mb-6 mt-2 text-muted">Administrators here are required to use two-step sign-in, a code from your phone as well as your password. You set it up once, here, and every section opens straight away.</p>
    <MfaSetup factorId={null} intro="First install an authenticator app on your phone, such as Google Authenticator or Microsoft Authenticator. Then continue." primary /></Card> };
  const can = (p: string) => me.permissions.includes(p);
  if (permission ? !can(permission) : !me.permissions.length) return { stop: <Empty title="Your role doesn't include this page">Ask a super administrator if you need it.</Empty> };
  const load = async <T,>(fn: string, args: object = {}) => { const { data, error } = await db.rpc(fn, args); if (error) throw new Error(`${fn}: ${error.message}`); return data as T; };
  return { stop: null, db, userId: user.id, twoStep, can, load };
}
/** Stops the page rather than showing an empty table when a read failed. */
export async function rows<T>(q: PromiseLike<{ data: unknown; error: { message: string } | null; count?: number | null }>): Promise<{ data: T[]; count: number }> {
  const { data, error, count } = await q; if (error) throw new Error(error.message); return { data: (data ?? []) as T[], count: count ?? 0 };
}
export type Search = Promise<Record<string, string | undefined>>;
