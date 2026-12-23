import { researchPrice } from "@/actions/products";
import { ago, EVIDENCE_WORDS, foundPrice, money, RESEARCH_WORDS, STOCK } from "@/lib/format";
import type { Listing } from "@/lib/types";
import { ActionForm, Submit } from "./client";
import { Badge } from "./ui";

/** What a search said about a page we couldn't read: the price, who said it, when, and how sure we are. Always apart from confirmed prices. */
export function FoundPrice({ l, m, on }: { l: Listing; m: string; on: boolean }) {
  const r = l.research, p = foundPrice(l), asleep = !on || !r && !l.last_checked_at; if (!p && !r && asleep) return null;
  return <div className="rounded-lg bg-paper p-4 text-[15px]">
    {p ? <><div className="flex flex-wrap items-center gap-x-3 gap-y-1"><p className="num"><span className="font-semibold">{money(p.cents)}</span>{p.original_cents ? <s className="ml-2 text-sm text-muted"><span className="sr-only">Advertised as reduced from </span>{money(p.original_cents)}</s> : null} advertised at {l.retailer?.name}</p><Badge tone="warn">Not verified at the store</Badge></div>
      <dl className="num mt-2 grid gap-x-6 gap-y-1 text-sm text-muted sm:grid-cols-2">{([["Source", p.source], ["Evidence", EVIDENCE_WORDS[p.evidence] ?? "Unverified"], ["Last searched", ago(r!.at)], ["Price found", ago(p.at)], ["Product match", `${p.match}%`], ["Confidence", `${p.confidence}%`], ...(p.stock !== "unknown" ? [["Stock", STOCK[p.stock] ?? "Stock not shown"]] : [])] as [string, string][]).map(([k, v]) => <div key={k} className="flex gap-1.5"><dt>{k}:</dt><dd className="font-medium text-ink">{v}</dd></div>)}</dl>
      <p className="mt-2 text-sm text-muted">The store may have changed it since. <a href={p.url} target="_blank" rel="noopener noreferrer nofollow" className="text-brand underline">Check the price at the store</a>{r!.state !== "FOUND" ? `. The latest search: ${RESEARCH_WORDS[r!.state] ?? "it ended without a price."}` : "."}</p></>
      : <p className="text-muted">{r ? `Searched ${ago(r.at)}. ${RESEARCH_WORDS[r.state] ?? "It ended without a price."}` : "We'll search for this price instead."}</p>}
    {on && <ActionForm action={researchPrice} className="mt-3"><input type="hidden" name="id" value={m} /><input type="hidden" name="listing" value={l.id} /><Submit kind="secondary" busy="Asking…">Research price again</Submit></ActionForm>}</div>;
}
