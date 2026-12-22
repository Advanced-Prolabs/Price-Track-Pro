import "server-only";
import type { SupabaseClient, User } from "@supabase/supabase-js";
import { cache } from "react";
import { redirect } from "next/navigation";
import { supabase } from "./supabase/server";
import type { Entitlement, Profile } from "./types";

/** Checks the session with the auth server, not just the cookie. */
export const getUser = cache(async () => (await (await supabase()).auth.getUser()).data.user);

/** Uses the auth server's record of the person and a verified token. The cookie alone could be edited. */
export async function needsSecondStep(db: SupabaseClient, user: User): Promise<boolean> {
  if (!user.factors?.some((f) => f.status === "verified")) return false;
  return (await db.auth.getClaims()).data?.claims.aal !== "aal2";
}

/** Someone else made this account and has seen its password. The database clears the mark when it changes. */
export const hasTemporaryPassword = (user: User) => user.app_metadata.temporary_password === true;

/** Staff asked for two-step sign-in on this account, and it isn't set up yet. */
export const mustSetUpTwoStep = (user: User) => user.app_metadata.two_step_required === true && !user.factors?.some((f) => f.status === "verified");

export const requireUser = cache(async () => {
  const user = await getUser();
  if (!user) redirect("/login");
  const db = await supabase();
  if (await needsSecondStep(db, user)) redirect("/mfa");
  if (hasTemporaryPassword(user)) redirect("/reset?first=1");
  if (mustSetUpTwoStep(user)) redirect("/two-step");
  const [{ data: profile }, { data: entitlement }] = await Promise.all([db.from("profiles").select("*").eq("id", user.id).maybeSingle<Profile>(), db.rpc("my_entitlement")]);
  if (!profile) redirect("/login");
  return { user, profile, entitlement: entitlement as Entitlement | null, db };
});
