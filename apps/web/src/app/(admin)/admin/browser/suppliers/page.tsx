import type { Metadata } from "next";
import { changeSupplier } from "@/actions/sources";
import { Badge, Field, Notice, PageHead } from "@/components/ui";
import { APP_URL } from "@/lib/env";
import { ago, money } from "@/lib/format";
import { Act } from "../../_components/form";
import { BrowserTabs } from "../../_components/nav";
import { H2, Table } from "../../_components/parts";
import { requireAdmin } from "../../_lib/admin";
import { count, words } from "../../_lib/text";
import { KeyForm } from "./key-form";
export const metadata: Metadata = { title: "Price suppliers" };

interface Store { id: string; name: string; may_visit: boolean }
interface Supplier { id: string; name: string; basis: string; live: boolean; closed_at: string | null; created_at: string; last_seen_at: string | null; last_refused_at: string | null; last_refused_why: string | null; stores: string[]; store_ids: string[]; products: number; old_key_until: string | null; day: Record<string, number> }
interface Event { supplier_id: string; event_id: string; received_at: string; times: number; result: string; reason: string | null; cents: number | null; supplier: string; store: string | null; product: string | null }
const RESULT: Record<string, ["ok" | "warn" | "bad" | "wait" | "plain", string]> = { accepted: ["ok", "Accepted"], checked: ["wait", "Good, not recorded"], noted: ["plain", "No price"], refused: ["bad", "Refused"] };
const WHY: Record<string, string> = {
  test_mode: "The connection is in test mode.", practice: "The practice product.", unknown_product: "Nobody follows that product, or its store isn't on this connection.", bad_price: "The price isn't a sensible amount in dollars.", not_aud: "The price isn't in Australian dollars.", low_confidence: "They weren't sure enough of the price.",
  bad_time: "The time is missing or in the future.", too_old: "It was read more than six hours ago.", wrong_page: "The price came from another page than the product's own.", newer_price_known: "A newer price was already here.", signature_mismatch: "Wrong key, or the message was changed on the way.", signature_missing: "The message wasn't signed.", clock_or_replay: "The signature is more than five minutes old. Their clock may be wrong.",
};
const Stores = ({ all, on = [] }: { all: Store[]; on?: string[] }) => <fieldset><legend className="mb-1.5 text-[15px] font-medium">Stores they may send prices for</legend><div className="grid gap-1 sm:grid-cols-2">{all.map((s) => <label key={s.id} className="flex min-h-9 items-center gap-2 text-[15px]"><input type="checkbox" name="store" value={s.id} defaultChecked={on.includes(s.id)} className="size-4" /><span>{s.name}{!s.may_visit && <span className="text-muted">, closed to our checks</span>}</span></label>)}</div></fieldset>;

export default async function SuppliersPage() {
  const a = await requireAdmin("operations.read"); if (a.stop) return a.stop;
  const c = await a.load<{ stores: Store[]; suppliers: Supplier[]; events: Event[] }>("admin_suppliers"), write = a.can("operations.write"), address = `${APP_URL}/api/webhooks/prices`;
  return <div className="space-y-6"><PageHead title="Browser intelligence" lead="People and services outside this app that send us prices. Each has its own address and key, and sees only the products at its stores." /><BrowserTabs />
    {write && <KeyForm address={address}><Field label="Name"><input className="field" name="name" required minLength={2} maxLength={80} /></Field><Stores all={c.stores} /><Field label="Why we may use these prices" hint="Such as the store's permission or an agreement, with its date."><textarea className="field" name="basis" rows={2} required minLength={10} /></Field></KeyForm>}
    <section><H2>Connections</H2>{c.suppliers.length ? <ul className="space-y-3">{c.suppliers.map((s) => <li key={s.id} className="rounded-xl border border-line bg-card p-4"><div className="flex flex-wrap items-center gap-2"><h3 className="font-semibold">{s.name}</h3><Badge tone={s.closed_at ? "plain" : s.live ? "ok" : "wait"}>{s.closed_at ? "Closed" : s.live ? "Live" : "Test mode"}</Badge></div>
      {!s.closed_at && <p className="num mt-1 text-sm text-muted [overflow-wrap:anywhere]">{address}/{s.id}</p>}
      <p className="mt-2 text-[15px] text-muted">{s.closed_at ? `Closed ${ago(s.closed_at)}.` : `${s.stores.join(", ")}. ${count(s.products)} ${Number(s.products) === 1 ? "product" : "products"} to send. ${s.last_seen_at ? `Last message ${ago(s.last_seen_at)}.` : "Nothing received yet."}`} Allowed because: {s.basis}</p>
      <p className="num mt-1 text-[15px] text-muted">Last 24 hours: {Object.entries(RESULT).map(([k, [, l]]) => `${count(s.day[k] ?? 0)} ${l.toLowerCase()}`).join(", ")}</p>
      {s.old_key_until && <div className="mt-3"><Notice>The old key still works for a day after it was replaced.</Notice></div>}
      {!s.closed_at && s.last_refused_at && (!s.last_seen_at || s.last_refused_at > s.last_seen_at) && <div className="mt-3"><Notice tone="warn">The latest message was turned away {ago(s.last_refused_at)}. {WHY[s.last_refused_why ?? ""] ?? words(s.last_refused_why ?? "")}</Notice></div>}
      {write && !s.closed_at && <div className="mt-3 flex flex-wrap gap-2">
        {s.live ? <Act open="Back to test mode" label="Use test mode" action={changeSupplier} hidden={{ id: s.id, action: "test" }} title="They can keep sending, but nothing is recorded." /> : <Act open="Go live" label="Go live" action={changeSupplier} hidden={{ id: s.id, action: "live" }} title="Prices they send will be shown to customers and can send alerts." />}
        <Act open="Change stores" label="Save stores" action={changeSupplier} hidden={{ id: s.id, action: "stores" }}><Stores all={c.stores} on={s.store_ids} /></Act><KeyForm id={s.id} address={address} />
        <Act open="Close" label="Close connection" tone="danger" action={changeSupplier} hidden={{ id: s.id, action: "close" }} title="Their key stops working at once, for good. Prices already recorded stay." /></div>}</li>)}</ul>
      : <p className="rounded-xl border border-dashed border-line bg-card px-5 py-8 text-center text-muted">Nobody outside this app sends prices yet.</p>}</section>
    <section><H2 note="The last 50, kept for 90 days. Accepted prices still pass the ordinary checks.">Messages</H2><Table label="Messages" head={["Received", "From", "Product", "Price", "Result"]} empty="No messages yet." min={760}>{c.events.map((e) => { const [tone, text] = RESULT[e.result] ?? ["plain", words(e.result)]; return <tr key={`${e.supplier_id}${e.event_id}`}><td className="whitespace-nowrap">{ago(e.received_at)}{e.times > 1 && <span className="block text-sm text-muted">Sent {count(e.times)} times</span>}</td><td>{e.supplier}</td><td className="max-w-sm [overflow-wrap:anywhere]">{e.product ?? "None"}{e.store && <span className="block text-sm text-muted">{e.store}</span>}</td><td className="num">{e.cents === null ? "None" : money(e.cents)}</td><td><Badge tone={tone}>{text}</Badge>{e.reason && <span className="mt-1 block text-sm text-muted">{WHY[e.reason] ?? words(e.reason)}</span>}</td></tr>; })}</Table></section></div>;
}
