import type { Metadata } from "next";
import { ProductList } from "@/components/product-row";
import { Live } from "@/components/track-link";
import { ButtonLink, Empty, PageHead } from "@/components/ui";
import { canSearch, monitored } from "@/lib/monitored";
import { requireUser } from "@/lib/session";
import { needsNoPlan } from "@/lib/types";
export const metadata: Metadata = { title: "My products" };
export default async function Products() {
  const { db, user, entitlement: e } = await requireUser(), [all, search] = await Promise.all([monitored(db, user.id), canSearch(db)]), items = all.sort((a, b) => a.name.localeCompare(b.name));
  return <><Live seconds={30} /><PageHead title="My products" lead={e ? needsNoPlan(e) ? `${e.products_used} active, with no limit.` : `${e.products_used} of ${e.plan.max_products} products in your plan are active.` : undefined}><ButtonLink href="/products/add">Add product</ButtonLink></PageHead>{items.length ? <ProductList items={items} search={search} /> : <Empty title="No products yet" action={<ButtonLink href="/products/add">Add a product</ButtonLink>}>Paste a product link to see its price and start its history.</Empty>}</>;
}
