import type { Metadata } from "next";
import { resendGst, saveBusiness, saveFlag, saveSetting } from "@/actions/admin";
import { Notice, PageHead } from "@/components/ui";
import { BusinessDetails } from "../_components/business";
import { Panel } from "../_components/parts";
import { SettingRow, type Setting } from "../_components/setting";
import { requireAdmin, rows } from "../_lib/admin";
import type { Business } from "../_lib/types";
export const metadata: Metadata = { title: "Configuration" };
export default async function Configuration() {
  const a = await requireAdmin("system.read"); if (a.stop) return a.stop; const write = a.can("system.write");
  const [business, { data: all }, { data: flags }] = await Promise.all([a.load<Business>("business_details"), rows<Setting>(a.db.from("system_settings").select("*").order("key")), rows<{ key: string; enabled: boolean; description: string; updated_at: string }>(a.db.from("feature_flags").select("*").order("key"))]); const get = (keys: string[]) => keys.map((k) => all.find((s) => s.key === k)).filter((s) => s !== undefined);
  return <div className="max-w-4xl space-y-6"><PageHead title="Configuration" lead="Changes take effect within a minute and are recorded." />{all.find((s) => s.key === "maintenance_mode")?.value === true && <Notice tone="warn">Maintenance mode is on. Customers can&apos;t use the website.</Notice>}
    <BusinessDetails b={business} write={write} action={saveBusiness} resend={resendGst} />
    <Panel title="Website">{get(["maintenance_mode"]).map((s) => <SettingRow key={s.key} s={s} write={write} action={saveSetting} />)}</Panel><Panel title="Price checks">{get(["monitoring_enabled", "elsewhere_enabled", "max_concurrent_jobs", "global_min_interval_minutes"]).map((s) => <SettingRow key={s.key} s={s} write={write || a.can("operations.write")} action={saveSetting} />)}</Panel><Panel title="Price search">{get(["research_enabled", "research_hours", "research_monthly_requests", "research_daily_runs", "research_min_confidence", "research_alert_confidence"]).map((s) => <SettingRow key={s.key} s={s} write={write || a.can("operations.write")} action={saveSetting} />)}</Panel><Panel title="Trials and renewals">{get(["trials_enabled", "trial_days", "payment_grace_days", "renewal_reminder_days"]).map((s) => <SettingRow key={s.key} s={s} write={write || a.can("billing.write")} action={saveSetting} />)}</Panel>
    <Panel title="Features">{flags.map((f) => <SettingRow key={f.key} s={{ ...f, value: f.enabled }} write={write} action={saveFlag} />)}</Panel>
    <Panel title="Security">{get(["admin_requires_mfa"]).map((s) => <SettingRow key={s.key} s={s} write={a.can("security.write")} action={saveSetting} />)}</Panel></div>;
}
