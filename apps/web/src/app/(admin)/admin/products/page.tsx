import type { Metadata } from "next";
import { PageHead } from "@/components/ui";
import { date } from "@/lib/format";
import { A, Filters, Find, Pager, Pick, Table } from "../_components/parts";
import { requireAdmin, rows, type Search } from "../_lib/admin";
import { count, PAGE, pageOf } from "../_lib/text";
export const metadata: Metadata = { title: "Products" };
interface P { id: string; name: string; brand: string | null; model: string | null; colour: string | null; size: string | null; identity_confidence: number; reviewed_at: string | null; created_at: string; product_listings: { count: number }[] }
export default async function Products({ searchParams }: { searchParams: Search }) {
  const a = await requireAdmin("operations.read"); if (a.stop) return a.stop; const q = await searchParams, page = pageOf(q.page), term = q.q?.trim();
  let s = a.db.from("products").select("id,name,brand,model,colour,size,identity_confidence,reviewed_at,created_at,product_listings(count)", { count: "exact" });
  if (term) s = s.ilike(q.in === "model" ? "model" : q.in === "brand" ? "brand" : "name", `%${term.replace(/[\\%_]/g, "\\$&")}%`); if (q.show === "weak") s = s.lt("identity_confidence", 70).is("reviewed_at", null);
  const { data, count: n } = await rows<P>(s.order("created_at", { ascending: false }).order("id").range(PAGE * (page - 1), PAGE * page - 1));
  return <><PageHead title="Products" lead={`${count(n)} shared products. Each colour, size or capacity is its own product.`} />
    <Filters label="Search"><Find label="Search" value={q.q} /><Pick name="in" label="In" value={q.in} options={[["", "Name"], ["brand", "Brand"], ["model", "Model"]]} /><Pick name="show" label="Show" value={q.show} options={[["", "All"], ["weak", "Uncertain identity"]]} /></Filters>
    <Table label="Products" head={["Product", "Brand and model", "Option", "Store pages", "Identity", "Added"]} empty="No products match." min={820}>{data.map((p) => <tr key={p.id}><td className="max-w-sm"><A href={`/admin/products/${p.id}`}>{p.name}</A></td><td>{[p.brand, p.model].filter(Boolean).join(" ") || <span className="text-muted">Unknown</span>}</td><td>{[p.colour, p.size].filter(Boolean).join(", ") || <span className="text-muted">None</span>}</td><td className="num">{p.product_listings[0]?.count ?? 0}</td><td className="num">{p.reviewed_at ? "Checked by a person" : `${p.identity_confidence}% sure`}</td><td>{date(p.created_at)}</td></tr>)}</Table>
    <Pager page={page} total={n} params={q} path="/admin/products" /></>;
}
