"use client";
import { useEffect, useState, type MouseEvent, type ReactNode, type SyntheticEvent } from "react";
import { Eye } from "lucide-react";
import { Button } from "./ui";
/** Stays on screen on every page, so nobody mistakes the customer's account for their own. */
export function ViewingBar({ name, until }: { name: string; until: string }) {
  return <aside aria-label="Viewing as a customer" className="sticky top-0 z-20 flex flex-wrap items-center justify-between gap-x-6 gap-y-2 bg-ink px-5 py-2.5 text-[15px] text-white lg:px-9"><p className="flex min-w-0 items-center gap-2.5"><Eye size={18} aria-hidden className="shrink-0" /><span className="min-w-0 [overflow-wrap:anywhere]">Viewing as <strong>{name}</strong>. You can look but not change anything. Ends at {until}.</span></p><form method="post" action="/admin/viewing"><Button kind="secondary">Stop viewing</Button></form></aside>;
}
/** Explains a blocked button instead of letting it fail. The server refuses the change either way. */
export function LookOnly({ children }: { children: ReactNode }) {
  const [shown, set] = useState(0);
  useEffect(() => { if (!shown) return; const t = setTimeout(() => set(0), 5000); return () => clearTimeout(t); }, [shown]);
  const stop = (e: SyntheticEvent) => { e.preventDefault(); e.stopPropagation(); set(Date.now()); };
  const submit = (e: SyntheticEvent) => { if ((e.target as Element).getAttribute("role") !== "search") stop(e); };
  // Search forms, and buttons that only change what is shown, keep working.
  const click = (e: MouseEvent) => { const b = (e.target as Element).closest("button, a[href='/settings/export']"); if (b && !b.closest("[data-view-ok], form[role=search]")) stop(e); };
  return <div onSubmitCapture={submit} onClickCapture={click}>{children}<div role="status" className="pointer-events-none fixed inset-x-0 bottom-5 z-20 flex justify-center px-5">{shown > 0 && <p className="rounded-lg bg-ink px-4 py-3 text-[15px] text-white shadow-lg">That&apos;s off while you view as a customer.</p>}</div></div>;
}
