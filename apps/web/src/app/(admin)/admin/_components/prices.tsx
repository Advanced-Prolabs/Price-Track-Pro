import { reviewPrice } from "@/actions/admin";
import { dateTime, money } from "@/lib/format";
import { words } from "../_lib/text";
import type { Observation } from "../_lib/types";
import { Act } from "./form";
import { A, Out, Status, Table } from "./parts";
const CHECKS: Record<string, string> = { currency_known: "Currency isn't stated", not_delivery: "Same as the delivery charge", same_currency: "Currency changed", same_product: "Looks like a different product", decimal_place: "Decimal place looks wrong", expected_range: "Far outside recent prices" };
export const doubts = (o: Observation) => [...(o.price_validation_results ?? []).filter((c) => !c.passed).map((c) => CHECKS[c.check_name] ?? words(c.check_name)), ...(o.signals.penalties ?? []).map((p) => words(p.reason))];
/** Approve and reject for a held reading; withdraw for one that is already public. */
export function PriceActions({ o }: { o: Observation }) {
  const held = ["price_changed_unexpectedly", "unverified", "probable"].includes(o.status);
  return <div className="flex flex-wrap gap-2">{held && <Act open="Approve" title="Open the store page first and compare. When only the size of the change was in doubt, a new check runs at once and sends alerts. Otherwise the price is published now, and alerts for a percentage change or a new low may not be sent." action={reviewPrice} label="Approve price" hidden={{ id: o.id, decision: "approve" }} />}
    {o.status === "rejected" ? <Act open="Restore" action={reviewPrice} label="Restore price" hidden={{ id: o.id, decision: "approve" }} /> : <Act open={held ? "Reject" : "Withdraw"} tone="danger" title={held ? "It stays on record as rejected and is never shown to customers." : "Removes this reading from charts, lows and averages for every customer. The record itself is kept."} action={reviewPrice} label={held ? "Reject price" : "Withdraw price"} hidden={{ id: o.id, decision: "reject" }} />}</div>;
}
export function ObservationTable({ items, write, products }: { items: Observation[]; write: boolean; products?: boolean }) {
  return <Table label="Price readings" head={["When", ...(products ? ["Product"] : []), "Store", "Price", "Result", "Confidence", ...(write ? [""] : [])]} empty="No readings match." min={860}>{items.map((o) => <tr key={o.id}><td className="whitespace-nowrap">{dateTime(o.observed_at)}</td>{products && <td className="max-w-xs">{o.listing?.product_id ? <A href={`/admin/products/${o.listing.product_id}`}>{o.listing.title ?? "Untitled"}</A> : o.listing?.title}</td>}<td><Out href={o.source_url}>{o.retailer?.name ?? "Store"}</Out></td><td className="num">{o.amount_cents ? `${money(o.amount_cents)}${o.currency && o.currency !== "AUD" ? ` ${o.currency}` : ""}` : "None"}</td><td><Status v={o.status} />{doubts(o).length > 0 && <span className="mt-1 block text-sm text-muted">{doubts(o).join(". ")}</span>}{o.reviewed_at && <span className="block text-sm text-muted">Reviewed by a person</span>}</td><td className="num">{o.confidence}%</td>{write && <td>{o.amount_cents !== null && <PriceActions o={o} />}</td>}</tr>)}</Table>;
}
