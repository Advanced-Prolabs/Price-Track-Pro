import type { FormAction } from "@/components/client";
import { Field } from "@/components/ui";
import { date } from "@/lib/format";
import { Act } from "./form";
export interface Setting { key: string; value: boolean | number; description: string; updated_at: string }
const NAME: Record<string, string> = { trials_enabled: "New free trials", trial_days: "Trial length in days", payment_grace_days: "Days of access after a failed renewal payment", renewal_reminder_days: "Days before renewal to send a reminder", monitoring_enabled: "Scheduled price checks", max_concurrent_jobs: "Checks at the same time", global_min_interval_minutes: "Shortest time between checks, in minutes", maintenance_mode: "Maintenance mode", admin_requires_mfa: "Require two-step sign-in for every administrator", ai_assist: "AI product matching help" };
const RANGE: Record<string, [number, number]> = { trial_days: [1, 90], payment_grace_days: [1, 30], renewal_reminder_days: [1, 30], max_concurrent_jobs: [1, 200], global_min_interval_minutes: [15, 10080] };
const WARN: Record<string, string> = { admin_requires_mfa: "When this is on, the admin area stays closed to anyone who hasn't set it up, including you. When it is off, each administrator chooses.", monitoring_enabled: "Turning this off stops all scheduled checks and alerts for every customer.", maintenance_mode: "Customers see a maintenance page instead of the website. Price checks keep running, and this admin area keeps working." };
export function SettingRow({ s, write, action }: { s: Setting; write: boolean; action: FormAction }) {
  const flag = typeof s.value === "boolean", name = NAME[s.key] ?? s.key;
  return <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line/70 py-3.5 last:border-0"><div className="max-w-xl"><p className="font-medium">{name}: <span className="num">{flag ? (s.value ? "On" : "Off") : s.value.toLocaleString("en-AU")}</span></p><p className="text-sm text-muted">{s.description}. Last changed {date(s.updated_at)}.</p></div>
    {write && <Act open={flag ? (s.value ? "Turn off" : "Turn on") : "Change"} title={WARN[s.key]} action={action} label={flag ? (s.value ? "Turn off" : "Turn on") : "Save"} hidden={{ key: s.key, ...(flag ? { value: String(!s.value) } : {}) }}>{!flag && <Field label={name} hint={RANGE[s.key] ? `From ${RANGE[s.key]![0]} to ${RANGE[s.key]![1].toLocaleString("en-AU")}` : undefined}><input className="field num max-w-40" type="number" name="value" min={RANGE[s.key]?.[0]} max={RANGE[s.key]?.[1]} defaultValue={String(s.value)} required /></Field>}</Act>}</div>;
}
