import Link from "next/link";
import { ago, best, health } from "@/lib/format";
import type { Monitored } from "@/lib/types";
import { Badge, Change, Price } from "./ui";
export function ProductTable({ items }: { items: Monitored[] }) {
  return <div className="overflow-x-auto rounded-xl border border-line bg-card"><table className="w-full min-w-[640px] text-left"><thead className="text-sm text-muted"><tr className="border-b border-line"><th className="px-5 py-3 font-medium">Product</th><th className="px-3 font-medium">Best price</th><th className="px-3 font-medium">Since you started</th><th className="px-3 font-medium">Last confirmed</th></tr></thead><tbody>{items.map((m) => {
    const b = best(m), start = m.monitored_listings.find((x) => x.listing.id === b?.id)?.start_cents ?? null; const bad = m.monitored_listings.map((x) => health(x.listing)).find((h) => h.tone === "warn");
    return <tr key={m.id} className="border-b border-line/70 last:border-0"><td className="px-5 py-3.5"><Link href={`/products/${m.id}`} className="font-semibold hover:underline">{m.name}</Link><p className="mt-0.5 flex flex-wrap items-center gap-2 text-sm text-muted">{m.monitored_listings.length} {m.monitored_listings.length === 1 ? "store" : "stores"}{m.status === "paused" && <Badge>Paused</Badge>}{bad && <Badge tone="warn">{bad.text}</Badge>}</p></td><td className="px-3"><Price cents={b?.current_cents ?? null} className="font-semibold" />{b && <p className="text-sm text-muted">{b.retailer?.name}{b.stock === "out_of_stock" ? ", out of stock" : ""}</p>}</td><td className="px-3">{b ? <Change from={start} to={b.current_cents} /> : null}</td><td className="px-3 text-sm text-muted">{ago(b?.last_confirmed_at)}</td></tr>; })}</tbody></table></div>;
}
