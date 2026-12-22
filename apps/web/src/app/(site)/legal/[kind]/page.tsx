import { notFound } from "next/navigation";
import { Notice } from "@/components/ui";
import { supabase } from "@/lib/supabase/server";
const TITLES: Record<string, string> = { terms: "Terms and conditions", privacy: "Privacy policy", acceptable_use: "Acceptable use" };
export default async function Legal({ params }: { params: Promise<{ kind: string }> }) {
  const { kind } = await params; if (!TITLES[kind]) notFound();
  const { data } = await (await supabase()).rpc("current_legal_versions");
  return <article className="mx-auto max-w-2xl space-y-5 px-5 py-12"><h1 className="text-3xl font-bold tracking-tight">{TITLES[kind]}</h1><p className="text-sm text-muted">Version {data?.[kind] ?? "not set"}</p><Notice tone="warn">This document is being prepared and has not been reviewed by a lawyer. The service is not open to the public yet.</Notice></article>;
}
