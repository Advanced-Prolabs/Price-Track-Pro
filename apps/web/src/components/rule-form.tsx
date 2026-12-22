"use client";
import { useState } from "react";
import { addRule } from "@/actions/products";
import { RULE_TYPES } from "@/lib/format";
import { ActionForm, Submit } from "./client";
import { Field } from "./ui";
export function RuleForm({ id, stores, advanced, sms, smsHint }: { id: string; stores: { id: string; name: string }[]; advanced: boolean; sms: boolean; smsHint?: string }) {
  const [type, setType] = useState("price_below"); const t = RULE_TYPES.find((x) => x.value === type)!;
  return <ActionForm action={addRule} className="space-y-4"><input type="hidden" name="id" value={id} />
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-1"><Field label="Tell me when"><select className="field" name="type" value={type} onChange={(e) => setType(e.target.value)}>{RULE_TYPES.map((r) => <option key={r.value} value={r.value} disabled={r.advanced && !advanced}>{r.label}{r.advanced && !advanced ? " (Pro)" : ""}</option>)}</select></Field>
      {t.needs && <Field label={t.needs === "cents" ? "Price in dollars" : "Percentage"}><input className="field num" name="amount" inputMode="decimal" required placeholder={t.needs === "cents" ? "899" : "10"} /></Field>}
      {["drop_pct", "rise_pct"].includes(type) && <Field label="Compared with"><select className="field" name="baseline" defaultValue="start"><option value="start">The price when I started</option><option value="previous">The price before the change</option></select></Field>}
      <Field label="Where"><select className="field" name="listing" key={type} defaultValue={type === "cheapest_retailer" ? stores[0]?.id : "any"}>{type !== "cheapest_retailer" && <><option value="any">Any of my stores</option><option value="cheapest">Only the cheapest store</option><option value="all">Every store at once</option></>}{stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></Field></div>
    <fieldset><legend className="mb-1.5 text-[15px] font-medium">Also send to</legend><div className="flex flex-wrap gap-5"><label className="flex items-center gap-2"><input type="checkbox" name="email" defaultChecked className="size-4 accent-brand" />Email</label><label className={`flex items-center gap-2 ${sms ? "" : "text-muted"}`}><input type="checkbox" name="sms" disabled={!sms} className="size-4 accent-brand" />SMS{!sms && smsHint ? ` (${smsHint})` : ""}</label></div></fieldset><Submit busy="Adding…">Add alert</Submit></ActionForm>;
}
