import { changeAccess, deleteCustomer, resetAccess, setPassword } from "@/actions/admin";
import { Badge, Field } from "@/components/ui";
import { ago, date, dateTime } from "@/lib/format";
import { deviceName, SIGN_IN, sydneyLocal, today, words } from "../_lib/text";
import type { Access, Customer } from "../_lib/types";
import { Act } from "./form";
import { Facts, Panel, Table } from "./parts";
import { PasswordFields } from "./password";

/** How a person gets in, and until when. A customer's own password is never shown. */
export function AccessPanel({ c, x, write, full }: { c: Customer; x: Access; write: boolean; full: boolean }) {
  const id = c.profile.id, end = c.profile.access_ends_at, ended = !!end && Date.parse(end) <= Date.now(), staff = c.roles.length > 0, h = (action: string) => ({ id, action });
  const day = (label: string, value: string | null | undefined, required: boolean, hint: string) => <Field label={label} hint={hint}><input className="field max-w-52" type="date" name="value" min={today()} defaultValue={sydneyLocal(value).slice(0, 10)} required={required} /></Field>;
  return <Panel title="Sign-in and access"><Facts items={[["Sign-in", x.locked ? <Badge key="l" tone="bad">Locked</Badge> : "Allowed"], ["Password", x.new_password ? "They must choose a new one at the next sign-in" : "Set by the customer"], ["Two-step sign-in", `${c.two_step ? "On" : "Off"}${x.two_step_required ? ", required" : ", optional"}`], ["Access ends", end ? `${ended ? "Ended " : ""}${dateTime(end)}` : "No end date"]]} />
    {write && <div className="mt-5 flex flex-wrap gap-2">
      {full && (x.locked ? <Act open="Unlock account" action={changeAccess} label="Unlock" hidden={h("unlock")} /> : <Act open="Lock account" tone="danger" title="They are signed out and can't sign in until you unlock the account. A page that is already open can keep working for up to an hour. A paid plan keeps billing until it is cancelled." action={changeAccess} label="Lock" hidden={h("lock")} />)}
      <Act open="Send password reset" title="Emails the usual reset link to the address on the account. Confirm who you are talking to first." action={resetAccess} label="Send link" hidden={h("password_link")} />
      {full && <Act open="Set a password" title="Replaces their password and signs them out. They are told by email." action={setPassword} label="Set password" hidden={{ id }}><PasswordFields /></Act>}
      {!x.new_password && <Act open="Require a new password" title="They are signed out, and choose a new password after they next sign in. Nobody here sees it." action={changeAccess} label="Require it" hidden={h("new_password")} />}
      <Act open="Sign out everywhere" title="Ends every session. A page that is already open can keep working for up to an hour." action={resetAccess} label="Sign out" hidden={h("sign_out")} />
      {full && (x.two_step_required ? <Act open="Make two-step optional" action={changeAccess} label="Make optional" hidden={h("stop_requiring_two_step")} /> : <Act open="Require two-step sign-in" title={c.two_step ? "It is already on. This stops them using the website without it." : "They have to set it up before they can use the website again."} action={changeAccess} label="Require it" hidden={h("require_two_step")} />)}
      {full && c.two_step && <Act open="Remove two-step sign-in" tone="danger" title="For a customer who lost their phone. Check their identity first. They are told by email and signed out." action={resetAccess} label="Remove" hidden={h("remove_two_step")} />}
      {!staff && <Act open="Set an end date" title="After this day they can sign in, but have no plan or trial to use. They can't buy a plan while an end date is set." action={changeAccess} label="Save" hidden={h("end_date")}>{day("Last day", end, false, "Leave empty for no end date.")}</Act>}
      {c.trial && !["revoked", "suspended"].includes(c.trial.status) && <Act open="Set trial end date" title="An ended trial starts again if the new date is in the future." action={changeAccess} label="Save" hidden={h("trial_end")}>{day("Last day of the trial", c.trial.ends_at, true, "")}</Act>}
      <Act open="Change name" action={changeAccess} label="Save" hidden={h("rename")}><Field label="Name"><input className="field" name="value" maxLength={80} defaultValue={c.profile.display_name ?? ""} autoComplete="off" /></Field></Act>
      {full && <Act open="Change email address" title="They sign in with the new address from now on, and are signed out. Check their identity first." action={changeAccess} label="Change address" hidden={h("change_email")}><Field label="New email address"><input className="field" type="email" name="value" maxLength={254} autoComplete="off" required /></Field></Act>}
      {full && !c.verified_at && <Act open="Confirm email address" title="Only when you know the address belongs to them." action={changeAccess} label="Confirm" hidden={h("confirm_email")} />}
      {full && !staff && <Act open="Delete account" tone="danger" title="Deletes the account, products, alerts and history for good. Invoices are kept without the name. This can't be undone." action={deleteCustomer} label="Delete for good" hidden={{ id }}><Field label="Type their email address to confirm"><input className="field" name="email" required autoComplete="off" /></Field></Act>}</div>}
  </Panel>;
}
export function SignInTables({ x }: { x: Access }) {
  return <div className="grid gap-6 xl:grid-cols-2"><section className="min-w-0"><h2 className="mb-3 text-lg font-semibold">Signed in now</h2><Table label="Signed in now" head={["Device", "Started", "Last used"]} empty="No open sessions." min={420}>{x.sessions.map((s, i) => <tr key={i}><td>{deviceName(s.device)}{s.two_step && <span className="block text-sm text-muted">With two-step sign-in</span>}</td><td>{date(s.created_at)}</td><td>{ago(s.last_used_at)}</td></tr>)}</Table></section>
    <section className="min-w-0"><h2 className="mb-3 text-lg font-semibold">Recent account activity</h2><Table label="Recent account activity" head={["What", "When"]} empty="Nothing recorded." min={320}>{x.sign_ins.map((s, i) => <tr key={i}><td>{SIGN_IN[s.action] ?? words(s.action)}</td><td>{dateTime(s.created_at)}</td></tr>)}</Table></section></div>;
}
