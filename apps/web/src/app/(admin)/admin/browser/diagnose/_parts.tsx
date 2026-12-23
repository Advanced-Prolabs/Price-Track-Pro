import type { Finding } from "@ptp/engine/visit";
import { Badge, Field, Notice } from "@/components/ui";
import { startDiagnosis } from "@/actions/browser";
import { Act } from "../../_components/form";
import type { Diagnoses, Diagnosis } from "../_parts/types";

const OUTCOME: Record<string, ["ok" | "warn" | "bad" | "wait", string]> = { read: ["ok", "Price read"], unread: ["warn", "No certain price"], refused: ["bad", "Store refused"], failed: ["bad", "Didn't open"], queued: ["wait", "Running"], stopped: ["bad", "Couldn't run"] };
export const Outcome = ({ d }: { d: Pick<Diagnosis, "status" | "outcome"> }) => { const [tone, text] = OUTCOME[d.status === "queued" ? "queued" : d.status === "failed" ? "stopped" : d.outcome ?? "failed"] ?? OUTCOME.failed!; return <Badge tone={tone}>{text}</Badge>; };
/** What was found, in plain words, with what to do about it. */
export const Findings = ({ items }: { items: Finding[] }) => <ul className="space-y-3">{items.map((f, i) => <li key={i} className={`rounded-xl border border-line border-l-4 bg-card p-4 ${f.tone === "bad" ? "border-l-up" : f.tone === "warn" ? "border-l-warn" : f.tone === "ok" ? "border-l-down" : "border-l-line"}`}><p className="font-medium [overflow-wrap:anywhere]">{f.text}</p>{f.next && <p className="mt-1 text-[15px] text-muted">{f.next}</p>}</li>)}</ul>;
export const State = ({ v }: { v: Diagnoses["state"] }) => v === "ready" ? null : <Notice tone="warn">{v === "off" ? "The price checker isn't running, so no page can be opened now." : "The price checker that is running is an older version that can't do this yet. Update it, then try again."}</Notice>;
export const Start = ({ url, label }: { url?: string; label: string }) => <Act open={label} title="Opens the page once in our own browser, under our own name, and keeps to the store's rules and waiting time. It records no price." action={startDiagnosis} label="Start">
  <Field label="Address of the product page"><input className="field" type="url" name="url" required defaultValue={url} placeholder="https://" /></Field>
  <Field label="Browser window" hint="A visible window opens on the price checker's own virtual screen."><select className="field" name="window" defaultValue=""><option value="">As set for this store</option><option value="hidden">Hidden</option><option value="visible">Visible</option></select></Field></Act>;
