"use client";
import { startTransition, useActionState, useState, type FormEvent, type ReactNode } from "react";
import { addSupplier, newSupplierKey, type KeyState } from "@/actions/sources";
import { Button, Field, Notice } from "@/components/ui";

function Copy({ label, value }: { label: string; value: string }) {
  const [copied, set] = useState(false);
  return <div><p className="mb-1 text-[15px] font-medium">{label}</p><div className="flex flex-wrap items-center gap-2"><code className="num min-w-0 flex-1 rounded-lg border border-line bg-paper px-3 py-2.5 text-sm [overflow-wrap:anywhere]" data-testid={label === "Key" ? "supplier-key" : "supplier-address"}>{value}</code><Button type="button" kind="secondary" onClick={() => void navigator.clipboard.writeText(value).then(() => set(true))}>{copied ? "Copied" : "Copy"}</Button></div></div>;
}
/** Makes a connection or replaces its key. The key stays on screen until the page is left, and can't be shown again. */
export function KeyForm({ id, address, children }: { id?: string; address: string; children?: ReactNode }) {
  const [state, run, pending] = useActionState<KeyState, FormData>(id ? newSupplierKey : addSupplier, {});
  if (state.ok && state.key) return <div className="space-y-4 rounded-xl border border-line bg-card p-4"><Notice tone="ok" role="status">{state.message}</Notice><Copy label="Address" value={`${address}/${state.id}`} /><Copy label="Key" value={state.key} /><p className="text-[15px] text-muted">Copy the key now. It is not shown again. Send it in a password manager or a message that deletes itself, separately from the address.</p></div>;
  const send = (e: FormEvent<HTMLFormElement>) => { e.preventDefault(); const f = new FormData(e.currentTarget); startTransition(() => run(f)); };
  return <details className="group w-fit rounded-lg border border-line bg-card open:w-full"><summary className="flex min-h-11 cursor-pointer list-none items-center rounded-lg px-4 text-[15px] font-semibold hover:bg-brand-tint [&::-webkit-details-marker]:hidden">{id ? "Replace the key" : "Connect a price supplier"}</summary>
    <form onSubmit={send} className="max-w-xl space-y-4 p-4">{id && <input type="hidden" name="id" value={id} />}{children}<Field label="Reason"><input className="field" name="reason" required minLength={3} maxLength={500} /></Field>{state.message && <Notice tone="bad" role="alert">{state.message}</Notice>}<Button type="submit" disabled={pending} aria-busy={pending}>{pending ? "Working…" : id ? "Make a new key" : "Make the connection"}</Button></form></details>;
}
