import "server-only";
import { cache } from "react";
import { redirect } from "next/navigation";
import { supabase } from "./supabase/server";
import type { Entitlement, Profile } from "./types";

/** Checks the session with the auth server, not just the cookie. */
export const getUser = cache(async () => (await (await supabase()).auth.getUser()).data.user);

export const requireUser = cache(async () => {
  const user = await getUser();
  if (!user) redirect("/login");
  const db = await supabase();
  const { data: aal } = await db.auth.mfa.getAuthenticatorAssuranceLevel();
  if (aal && aal.nextLevel === "aal2" && aal.currentLevel !== "aal2") redirect("/mfa");
  const [{ data: profile }, { data: entitlement }] = await Promise.all([db.from("profiles").select("*").eq("id", user.id).maybeSingle<Profile>(), db.rpc("my_entitlement")]);
  if (!profile) redirect("/login");
  return { user, profile, entitlement: entitlement as Entitlement | null, db };
});
