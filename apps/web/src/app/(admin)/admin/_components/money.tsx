import { cancelPaid, refund } from "@/actions/admin";
import { Field } from "@/components/ui";
import { date, money } from "@/lib/format";
import type { Invoice } from "../_lib/types";
import { Act } from "./form";
import { A, Out, Status, Table } from "./parts";
export function InvoiceTable({ items, write, customers }: { items: Invoice[]; write: boolean; customers?: boolean }) {
  return <Table label="Invoices" head={["Invoice", ...(customers ? ["Customer"] : []), "Status", "Total", "GST", "Refunded", "Issued", ...(write ? [""] : [])]} empty="No invoices." min={820}>{items.map((i) => { const left = i.total_cents - i.refunded_cents; return <tr key={i.id}><td><Out href={i.hosted_url}>{i.number ?? i.provider_invoice_id}</Out></td>{customers && <td>{i.user_id ? <A href={`/admin/customers/${i.user_id}`}>Open account</A> : <span className="text-muted">Deleted</span>}</td>}<td><Status v={i.status} /></td><td className="num">{money(i.total_cents)}</td><td className="num">{money(i.gst_cents)}</td><td className="num">{i.refunded_cents ? money(i.refunded_cents) : "None"}</td><td>{date(i.issued_at)}</td>
    {write && <td>{["paid", "partially_refunded"].includes(i.status) && left > 0 && <Act open="Refund" tone="danger" title={`Up to ${money(left)} goes back to the card that paid. This can't be undone.`} action={refund} label="Refund now" hidden={{ id: i.id }} reasonHint="Kept in the audit log and sent to the payment provider."><Field label="Amount in dollars"><input className="field num max-w-40" name="amount" inputMode="decimal" defaultValue={(left / 100).toFixed(2)} required /></Field></Act>}</td>}</tr>; })}</Table>;
}
export const PaidPlanActions = ({ id, ending }: { id: string; ending: boolean }) => <Act open="Cancel paid plan" tone="danger" title="This tells the payment provider to stop billing. It doesn't refund anything already paid." action={cancelPaid} label="Cancel plan" hidden={{ id }}><Field label="When"><select className="field" name="when">{!ending && <option value="end">At the end of the paid period</option>}<option value="now">Now</option></select></Field></Act>;
