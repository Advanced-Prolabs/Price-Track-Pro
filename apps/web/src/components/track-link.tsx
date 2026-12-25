"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { trackLink } from "@/actions/products";
import { money, reason, UNAVAILABLE } from "@/lib/format";
import { Button, Card, Field, Notice } from "./ui";

interface Result { tracked?: string | null; reason?: string | null; status?: string; searching?: boolean; elsewhere?: string | null; retailer?: string; title?: string; variant_label?: string; variants?: { key: string; label: string; amountCents: number | null }[]; latest?: { status: string; amount_cents: number; currency: string } | null }
type Preview = { id: string; status: string; result: Result | null; running?: boolean };

/** Paste a link and it is tracked. What the first look shows is told in one plain message. */
export function TrackLink({ target, compact }: { target?: { id: string; name: string }; compact?: boolean }) {
  const router = useRouter(), form = useRef<HTMLFormElement>(null);
  const [url, setUrl] = useState(""), [id, setId] = useState<string | null>(null), [r, setR] = useState<Result | null>(null), [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(false), [paused, setPaused] = useState(false), [closed, setClosed] = useState<string | null>(null);
  const start = async (variant = "") => {
    setBusy(true); setPaused(false); setClosed(null); setError(null); setR(null); setId(null);
    const x = await trackLink(url, variant, target?.id).catch(() => ({ message: "We couldn't reach the server. Try again.", id: undefined, closed: undefined }));
    if (x.closed) { setClosed(x.closed); setBusy(false); } else if (x.id) setId(x.id); else { setError(x.message ?? "Try again."); setBusy(false); }
  };
  useEffect(() => {
    if (!id) return; let stop = false; const began = Date.now();
    const poll = async () => {
      const d = await fetch(`/api/previews/${id}`).then((x) => (x.ok ? (x.json() as Promise<Preview>) : null)).catch(() => null); if (stop) return;
      if (d && d.status !== "pending") { setR(d.result ?? {}); setBusy(false); router.refresh(); return; }
      if (d?.running === false) { setPaused(true); setBusy(false); router.refresh(); return; }
      if (Date.now() - began > 150_000) { setError("We haven't opened this page yet. Price checks may be paused. It is on your dashboard, and the product appears there once we've read the page."); setBusy(false); return; }
      setTimeout(poll, 1500);
    }; void poll(); return () => { stop = true; };
  }, [id, router]);
  const options = (r?.variants ?? []).filter((v) => v.label), choose = options.length > 1 && !r?.tracked && ["variant_required", "variant_not_found"].includes(r?.reason ?? "");
  const l = r?.latest, name = r?.title ?? "This product", page = r?.tracked ? <Link href={`/products/${r.tracked}`} className="font-semibold underline">Open the product</Link> : null;
  return <Card><form ref={form} onSubmit={(e: FormEvent) => { e.preventDefault(); void start(); }} className="flex flex-col gap-3 sm:flex-row sm:items-end"><div className="flex-1"><Field label="Product link"><input className="field" type="text" inputMode="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://www.store.com.au/product" required maxLength={2000} /></Field></div><Button type="submit" disabled={busy} aria-busy={busy}>{busy ? "Checking…" : target ? "Add this store" : "Track price"}</Button></form>
    {!compact && <p className="mt-2 text-sm text-muted">Paste the page of one product from any online store.</p>}
    <div aria-live="polite" className="mt-4 space-y-4 empty:hidden">
      {closed && <Notice tone="warn"><p className="font-semibold">Products at {closed} can&apos;t be tracked.</p><p>This store doesn&apos;t allow automatic price checks, so nothing was added. Paste the same product from another store.</p></Notice>}
      {busy && <Notice>We&apos;re looking for the price. This can take up to a minute.</Notice>}{paused && <Notice tone="warn"><p className="font-semibold">Your link is saved, but price checks aren&apos;t running right now.</p><p>We haven&apos;t opened the page yet. We&apos;ll open it when checks start again, and the product then appears in your list.</p></Notice>}{error && <Notice tone="bad">{error}</Notice>}
      {r && (l?.status === "confirmed" && r.tracked ? <Notice tone="ok"><p className="font-semibold">Monitoring has started. {name} is {l.currency === "AUD" ? money(l.amount_cents) : `${l.currency} ${(l.amount_cents / 100).toFixed(2)}`} at {r.retailer}.</p>{l.currency !== "AUD" && <p>This price isn&apos;t in Australian dollars, so price alerts won&apos;t work for it.</p>}<p>{page}</p></Notice>
        : r.tracked && r.elsewhere ? <Notice><p className="font-semibold">We can't read the price at {r.retailer ?? "this store"}, so we're looking for the same model at other stores.</p><p>{reason(r.reason)} If a store that allows our checks lists model {r.elsewhere}, we add it with that store's own price. The first time can take about 10 minutes. {page}</p></Notice>
        : r.tracked && r.searching ? <Notice><p className="font-semibold">We can't read the price at {r.retailer ?? "this store"}, so we're searching for it.</p><p>{reason(r.reason)} A price found by search appears on the product in a few minutes, marked as not verified at the store. {page}</p></Notice>
        : r.tracked && UNAVAILABLE.includes(r.reason ?? "") ? <Notice tone="warn"><p className="font-semibold">This product can&apos;t be tracked at {r.retailer ?? "this store"}.</p><p>{reason(r.reason)} It stays in your list, but its price isn&apos;t being checked. {page} to look for another store.</p></Notice>
        : r.tracked ? <Notice><p className="font-semibold">Verification pending.</p><p>{l ? `We saw ${money(l.amount_cents)}, but can't confirm it yet.` : reason(r.reason)} We&apos;ll keep checking, and monitoring starts once a price is confirmed. {page}</p></Notice>
        : <Notice tone="warn"><p className="font-semibold">{r.title ?? "Nothing was added"}</p><p>{reason(r.reason)}</p></Notice>)}
      {choose && <Field label="Which option do you want?"><select className="field" defaultValue="" onChange={(e) => e.target.value && void start(e.target.value)}><option value="" disabled>Choose an option</option>{options.map((v) => <option key={v.key} value={v.key}>{v.label}{v.amountCents ? `, ${money(v.amountCents)}` : ""}</option>)}</select></Field>}
    </div></Card>;
}

/** Keeps the figures on screen up to date while the page is being looked at. */
export function Live({ seconds }: { seconds: number }) {
  const router = useRouter();
  useEffect(() => { const t = setInterval(() => { if (document.visibilityState === "visible" && !(document.activeElement instanceof HTMLSelectElement)) router.refresh(); }, seconds * 1000); return () => clearInterval(t); }, [router, seconds]);
  return null;
}
