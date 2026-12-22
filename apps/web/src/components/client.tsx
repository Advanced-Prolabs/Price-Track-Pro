"use client";
import { useActionState, useEffect, type ReactNode } from "react";
import { useFormStatus } from "react-dom";
import { useRouter } from "next/navigation";
import { Button, Notice } from "./ui";

export interface FormState { ok?: boolean; message?: string; to?: string }
export type FormAction = (s: FormState, f: FormData) => Promise<FormState>;

export function Submit({ children, busy, kind, className }: { children: ReactNode; busy?: string; kind?: "primary" | "secondary" | "danger" | "quiet"; className?: string }) {
  const { pending } = useFormStatus();
  return <Button type="submit" kind={kind} disabled={pending} aria-busy={pending} className={className}>{pending ? (busy ?? "Working…") : children}</Button>;
}
/** A form that reports its own result. Works before scripts load, because the action runs on the server. */
export function ActionForm({ action, children, className, confirm: ask }: { action: FormAction; children: ReactNode; className?: string; confirm?: string }) {
  const [state, run] = useActionState(action, {});
  const router = useRouter();
  useEffect(() => { if (state.to) router.push(state.to); }, [state, router]);
  return (
    <form action={run} className={className} onSubmit={(e) => { if (ask && !window.confirm(ask)) e.preventDefault(); }}>
      {children}
      {state.message && <div className="mt-3"><Notice tone={state.ok ? "ok" : "bad"} role={state.ok ? "status" : "alert"}>{state.message}</Notice></div>}
    </form>
  );
}
