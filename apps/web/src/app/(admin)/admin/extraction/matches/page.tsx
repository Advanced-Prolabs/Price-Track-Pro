import type { Metadata } from "next";
import { resolveMatch } from "@/actions/admin";
import { Badge, Card, Field, PageHead } from "@/components/ui";
import { dateTime } from "@/lib/format";
import { Act } from "../../_components/form";
import { ExtractionTabs } from "../../_components/nav";
import { A, Out, Pager } from "../../_components/parts";
import { requireAdmin, rows, type Search } from "../../_lib/admin";
import { PAGE, pageOf } from "../../_lib/text";
export const metadata: Metadata = { title: "Product matches" };
interface P { id: string; name: string; brand: string | null; model: string | null; colour: string | null; size: string | null }
interface R { id: string; origin: string; note: string | null; created_at: string; suggested: P | null; listing: { id: string; url: string; title: string | null; variant_label: string | null; product_id: string | null; product: P | null; retailer: { name: string } } }
const One = ({ label, p }: { label: string; p: P | null }) => <div className="rounded-lg border border-line p-3"><p className="text-sm text-muted">{label}</p>{p ? <><A href={`/admin/products/${p.id}`}>{p.name}</A><p className="text-sm">{[p.brand, p.model, p.colour, p.size].filter(Boolean).join(", ") || "No model details"}</p></> : <p>None</p>}</div>;
export default async function Matches({ searchParams }: { searchParams: Search }) {
  const a = await requireAdmin("operations.read"); if (a.stop) return a.stop; const q = await searchParams, page = pageOf(q.page), F = "id,name,brand,model,colour,size";
  const { data, count } = await rows<R>(a.db.from("product_match_reviews").select(`id,origin,note,created_at,suggested:products!suggested_product_id(${F}),listing:product_listings(id,url,title,variant_label,product_id,product:products(${F}),retailer:retailers(name))`, { count: "exact" }).eq("status", "open").order("created_at").range(PAGE * (page - 1), PAGE * page - 1));
  return <><PageHead title="Product matches" lead="Two pages are the same product only when the model, colour, size and capacity all agree." /><ExtractionTabs />
    {data.length ? <ul className="space-y-4">{data.map((r) => { const l = r.listing, h = { id: l.id, review: r.id }; return <li key={r.id}><Card><div className="flex flex-wrap items-start justify-between gap-2"><h2 className="font-semibold"><Out href={l.url}>{l.title ?? l.url}</Out>{l.variant_label && `, ${l.variant_label}`}</h2><Badge tone={r.origin === "customer" ? "warn" : "plain"}>{r.origin === "customer" ? "Reported by a customer" : "Found by the engine"}</Badge></div><p className="text-sm text-muted">{l.retailer.name}, {dateTime(r.created_at)}</p>{r.note && <p className="mt-2">{r.note}</p>}
      <div className="mt-3 grid gap-3 sm:grid-cols-2"><One label="Belongs to now" p={l.product} />{r.suggested && <One label="May be the same as" p={r.suggested} />}</div>
      {a.can("operations.write") && <div className="mt-4 flex flex-wrap gap-2">{l.product_id && <Act open="Keep as it is" action={resolveMatch} label="Keep match" hidden={{ ...h, decision: "keep" }} />}{r.suggested && r.suggested.id !== l.product_id && <Act open="Use the suggested product" title="The page and its price history move to that product." action={resolveMatch} label="Move page" hidden={{ ...h, decision: "move", product: r.suggested.id }} />}<Act open="Move to another product" action={resolveMatch} label="Move page" hidden={{ ...h, decision: "move" }}><Field label="Address or id of the right product"><input className="field" name="product" required /></Field></Act>{r.origin === "customer" && <Act open="Make it a separate product" action={resolveMatch} label="Separate" hidden={{ ...h, decision: "split" }} />}</div>}</Card></li>; })}</ul> : <p className="rounded-xl border border-dashed border-line bg-card px-5 py-10 text-center text-muted">Nothing to review.</p>}
    <Pager page={page} total={count} params={q} path="/admin/extraction/matches" /></>;
}
