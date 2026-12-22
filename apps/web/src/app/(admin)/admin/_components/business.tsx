import type { FormAction } from "@/components/client";
import { Badge, Field, Notice } from "@/components/ui";
import { date } from "@/lib/format";
import type { Business } from "../_lib/types";
import { Act } from "./form";
import { Check, Facts, Panel } from "./parts";
const STATES = ["Australian Capital Territory", "New South Wales", "Northern Territory", "Queensland", "South Australia", "Tasmania", "Victoria", "Western Australia"];
const abn = (v: string) => v.replace(/^(\d{2})(\d{3})(\d{3})(\d{3})$/, "$1 $2 $3 $4");
export function BusinessDetails({ b, write, action, resend }: { b: Business; write: boolean; action: FormAction; resend: FormAction }) {
  const show = (key: string, v: string) => b.placeholders.includes(key) ? <>{v} <Badge tone="warn">Made up</Badge></> : v;
  return <Panel title="Business details" note="Shown on the legal pages. The name and email also go at the bottom of messages to customers.">
    {b.is_placeholder && <Notice tone="warn">Some of these details are made up. Replace them before launch. Until then, final legal documents can&apos;t be published, live payments stay closed to new customers, and the made-up name and email are left out of messages.</Notice>}
    <div className="mt-4"><Facts items={[["Legal name", show("legal_name", b.legal_name)], ["ABN", show("abn", abn(b.abn))], ["Address", show("address", b.address)], ["State whose law applies", show("state", b.state)], ["Contact email", show("contact_email", b.contact_email)], ["Registered for GST", b.gst_registered ? "Yes" : "No"], ["Last changed", date(b.updated_at)]]} /></div>
    {write && <div className="mt-5 flex flex-wrap gap-2"><Act open="Edit business details" title="Customers accepted the terms with these details in them. If you change the name, ABN or state after launch, publish a new version of the legal documents too." action={action} label="Save details">
      <Field label="Legal name" hint="The name on the ABN record."><input className="field" name="legal_name" defaultValue={b.legal_name} required minLength={2} maxLength={200} /></Field>
      <Field label="ABN" hint="11 digits. It is checked for typing mistakes, not looked up."><input className="field num max-w-52" name="abn" inputMode="numeric" defaultValue={abn(b.abn)} required /></Field>
      <Field label="Address" hint="The full address, with suburb, state and postcode."><input className="field" name="address" defaultValue={b.address} required minLength={5} maxLength={300} /></Field>
      <Field label="State whose law applies"><select className="field" name="state" defaultValue={b.state}>{STATES.map((s) => <option key={s}>{s}</option>)}</select></Field>
      <Field label="Contact email" hint="Used for support, privacy and complaints."><input className="field" type="email" name="contact_email" defaultValue={b.contact_email} required maxLength={254} /></Field>
      <Check name="gst_registered" label="Registered for GST" on={b.gst_registered} hint="Turn this on only once the registration is active. Prices stay the same, and invoices then show the GST inside them." /></Act><Act open="Send GST setting again" title="Tells the payment provider again whether plans that are already running include GST. Use this if saving said some weren't updated. It is safe to repeat." action={resend} label="Send again" reason={false} /></div>}</Panel>;
}
