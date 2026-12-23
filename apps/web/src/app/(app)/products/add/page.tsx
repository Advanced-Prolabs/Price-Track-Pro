import type { Metadata } from "next";
import { TrackLink } from "@/components/track-link";
import { ButtonLink, Empty, PageHead } from "@/components/ui";
import { requireUser } from "@/lib/session";
export const metadata: Metadata = { title: "Add product" };
export default async function Add({ searchParams }: { searchParams: Promise<{ to?: string }> }) {
  const { db, user, entitlement: e } = await requireUser(); const { to } = await searchParams;
  const { data: target } = to && /^[0-9a-f-]{36}$/.test(to) ? await db.from("monitored_products").select("id,name").eq("id", to).eq("user_id", user.id).maybeSingle() : { data: null };
  return <div className="max-w-3xl"><PageHead title={target ? "Add another store" : "Add a product"} lead={target ? `Paste the link for ${target.name} at a different store.` : "Paste a link to a product page. We open it, find the price and keep checking it."} />{e ? <TrackLink target={target ?? undefined} /> : <Empty title="Choose a plan first" action={<ButtonLink href="/welcome">See your options</ButtonLink>}>Price checks need an active trial or plan.</Empty>}</div>;
}
