import type { Metadata } from "next";
import { ProductTable } from "@/components/product-row";
import { ButtonLink, Empty, PageHead } from "@/components/ui";
import { requireUser } from "@/lib/session";
import { MONITORED, type Monitored } from "@/lib/types";
import { needsNoPlan } from "@/lib/types";
export const metadata: Metadata = { title: "My products" };
export default async function Products() {
  const { db, user, entitlement: e } = await requireUser();
  const { data } = await db.from("monitored_products").select(MONITORED).eq("user_id", user.id).order("name").returns<Monitored[]>();
  return <><PageHead title="My products" lead={e ? needsNoPlan(e) ? `${e.products_used} active, with no limit.` : `${e.products_used} of ${e.plan.max_products} products in your plan are active.` : undefined}><ButtonLink href="/products/add">Add product</ButtonLink></PageHead>{data?.length ? <ProductTable items={data} /> : <Empty title="No products yet" action={<ButtonLink href="/products/add">Add a product</ButtonLink>}>Paste a product link to see its price and start its history.</Empty>}</>;
}
