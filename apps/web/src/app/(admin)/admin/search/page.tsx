import type { Metadata } from "next";
import { Badge, PageHead } from "@/components/ui";
import { A, Filters, Find, Table } from "../_components/parts";
import { requireAdmin, type Search } from "../_lib/admin";
export const metadata: Metadata = { title: "Search" };
export default async function SearchPage({ searchParams }: { searchParams: Search }) {
  const a = await requireAdmin(); if (a.stop) return a.stop;
  const q = (await searchParams).q?.trim() ?? "", ready = q.length >= 2, found = ready ? await a.load<{ kind: string; href: string; name: string; note: string | null }[]>("admin_search", { p_query: q }) : [];
  return <><PageHead title="Search" lead="Customers, products, stores, page links, invoices, coupons and ids, within what your role covers." /><Filters label="Search"><Find label="Search for" value={q} hint="Email, product, link, invoice or id" /></Filters>
    {ready ? <Table label="Results" head={["Result", "Type", "Detail"]} empty={`Nothing matches “${q}”.`}>{found.map((r, i) => <tr key={i}><td><A href={r.href}>{r.name}</A></td><td><Badge tone="plain">{r.kind}</Badge></td><td className="text-muted [overflow-wrap:anywhere]">{r.note}</td></tr>)}</Table> : <p className="text-muted">Type at least two characters.</p>}</>;
}
