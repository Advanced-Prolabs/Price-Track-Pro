"use client";
import { startTransition, useActionState, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { CheckCircle2 } from "lucide-react";
import type { FormAction, FormState } from "@/components/client";
import { Button, Field, Notice } from "@/components/ui";

interface Props { action: FormAction; label: string; kind?: "primary" | "secondary" | "danger"; children?: ReactNode; hidden?: Record<string, string>; reason?: boolean; reasonHint?: string; className?: string }
/** Keeps what was typed when the server says no. The result is announced at the bottom of the screen, because the row it came from may be gone. */
export function AdminForm({ action, label, kind = "primary", children, hidden = {}, reason = true, reasonHint, className }: Props) {
  const form = useRef<HTMLFormElement>(null);
  const [state, run, pending] = useActionState<FormState, FormData>(async (s, f) => {
    const r = await action(s, f);
    if (r.ok) { form.current?.reset(); form.current?.closest("details")?.removeAttribute("open"); window.dispatchEvent(new CustomEvent("admin-done", { detail: r.message })); }
    return r;
  }, {});
  const send = (e: FormEvent<HTMLFormElement>) => { e.preventDefault(); const f = new FormData(e.currentTarget); startTransition(() => run(f)); };
  return <form ref={form} onSubmit={send} className={className ?? "space-y-4"}>
    {Object.entries(hidden).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}{children}
    {reason && <Field label="Reason" hint={reasonHint}><input className="field" name="reason" required minLength={3} maxLength={500} autoComplete="off" /></Field>}
    <Button kind={kind} disabled={pending} aria-busy={pending}>{pending ? "Working…" : label}</Button>
    {state.message && !state.ok && !pending && <Notice tone="bad" role="alert">{state.message}</Notice>}
  </form>;
}
/** A change that stays folded away until it is wanted. */
export function Act({ open: label, title, tone, ...p }: Props & { open: string; title?: string; tone?: "danger" }) {
  return <details className="group w-fit rounded-lg border border-line bg-card open:w-full">
    <summary className={`flex min-h-11 cursor-pointer list-none items-center rounded-lg px-4 text-[15px] font-semibold hover:bg-brand-tint group-open:border-b group-open:border-line group-open:rounded-b-none [&::-webkit-details-marker]:hidden ${tone === "danger" ? "text-up" : ""}`}>{label}</summary>
    <div className="max-w-xl p-4">{title && <p className="mb-4 text-muted">{title}</p>}<AdminForm kind={tone === "danger" ? "danger" : "primary"} {...p} /></div>
  </details>;
}

export function Done() {
  const [msg, set] = useState<string | null>(null);
  useEffect(() => { let t: ReturnType<typeof setTimeout>; const on = (e: Event) => { set((e as CustomEvent<string>).detail || "Saved."); clearTimeout(t); t = setTimeout(() => set(null), 7000); }; window.addEventListener("admin-done", on); return () => { window.removeEventListener("admin-done", on); clearTimeout(t); }; }, []);
  return <div role="status" className="pointer-events-none fixed inset-x-0 bottom-5 z-20 flex justify-center px-5">{msg && <p className="flex items-center gap-2 rounded-lg bg-ink px-4 py-3 text-[15px] text-white shadow-lg"><CheckCircle2 size={18} aria-hidden />{msg}</p>}</div>;
}
