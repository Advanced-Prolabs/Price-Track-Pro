import type { Metadata } from "next";
import { createUser } from "@/actions/admin";
import { Card, Field, PageHead } from "@/components/ui";
import { money } from "@/lib/format";
import { AdminForm } from "../../_components/form";
import { PasswordFields } from "../../_components/password";
import { requireAdmin } from "../../_lib/admin";
import { today } from "../../_lib/text";
import type { AdminPlan } from "../../_lib/types";
export const metadata: Metadata = { title: "Add a user" };
const Choice = ({ value, label, hint, on }: { value: string; label: string; hint: string; on?: boolean }) => <label className="flex items-start gap-2.5"><input type="radio" name="access" value={value} defaultChecked={on} className="mt-1 size-4 accent-brand" /><span>{label}<span className="block text-sm text-muted">{hint}</span></span></label>;
export default async function NewUser() {
  const a = await requireAdmin("security.write"); if (a.stop) return a.stop; const plans = (await a.load<AdminPlan[]>("admin_plans")).filter((p) => !p.is_trial);
  return <div className="max-w-2xl"><PageHead title="Add a user" lead="They can sign in straight away. No email is sent, so give them their password yourself." />
    <Card><AdminForm action={createUser} label="Add user" reason={false} className="space-y-5">
      <Field label="Email address"><input className="field" type="email" name="email" maxLength={254} required autoComplete="off" /></Field><Field label="Name" hint="Optional"><input className="field" name="name" maxLength={80} autoComplete="off" /></Field><PasswordFields />
      <fieldset className="group space-y-3 border-t border-line pt-5"><legend className="sr-only">Plan</legend><p className="font-medium" aria-hidden>Plan</p>
        <Choice value="exempt" label="No plan needed" hint="Free use without limits, and nothing to pay. This doesn't make them an administrator." on />
        <Choice value="plan" label="Give them a plan" hint="Free until the day you choose. After that they can pay for one themselves." />
        <div className="ml-6 hidden flex-wrap gap-4 group-has-[input[value=plan]:checked]:flex"><Field label="Plan"><select className="field" name="plan">{plans.map((p) => <option key={p.id} value={p.id}>{p.name} ({money(p.price_cents)} a {p.billing_interval}, {p.max_products} products)</option>)}</select></Field><Field label="Last day"><input className="field" type="date" name="until" min={today()} max={today(1090)} defaultValue={today(365)} /></Field></div>
        <Choice value="trial" label="Free trial" hint="Ends by itself." /><div className="ml-6 hidden group-has-[input[value=trial]:checked]:block"><Field label="Days"><input className="field num max-w-32" type="number" name="days" min={1} max={365} defaultValue={30} /></Field></div>
        <Choice value="none" label="Nothing yet" hint="They can sign in, and choose a trial or a plan themselves." /></fieldset>
    </AdminForm></Card></div>;
}
