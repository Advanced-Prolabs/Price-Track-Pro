"use client";
import { useEffect, useState, type FormEvent } from "react";
import { confirmPreview, rejectPreview, requestPreview } from "@/actions/products";
import { dateTime, every, money, reason, STOCK } from "@/lib/format";
import { ActionForm, Submit } from "./client";
import { Badge, Button, Card, Field, Notice } from "./ui";
interface Result { reason?: string; retailer?: string; title?: string; brand?: string; model?: string; product?: string; match_confidence?: number; other_retailers?: number; variant_label?: string; shared?: boolean; variants?: { key: string; label: string; amountCents: number | null }[]; latest?: { status: string; amount_cents: number; currency: string; original_cents: number | null; stock: string; confidence: number; observed_at: string } | null }
type Preview = { id: string; status: "pending" | "ready" | "failed"; result: Result | null };
export function AddProduct({ minInterval, target }: { minInterval: number; target?: { id: string; name: string } }) {
  const [url, setUrl] = useState(""), [id, setId] = useState<string | null>(null), [p, setP] = useState<Preview | null>(null), [error, setError] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const start = async (variant = "") => { setBusy(true); setError(null); setP(null); setId(null); const r = await requestPreview(url, variant).catch(() => ({ message: "We couldn't reach the server. Try again.", id: undefined })); if (r.id) setId(r.id); else { setError(r.message ?? "Try again."); setBusy(false); } };
  useEffect(() => {
    if (!id) return; let stop = false; const began = Date.now();
    const poll = async () => {
      const d = await fetch(`/api/previews/${id}`).then((r) => (r.ok ? (r.json() as Promise<Preview>) : null)).catch(() => null); if (stop) return;
      if (d && d.status !== "pending") { setP(d); setBusy(false); return; }
      if (Date.now() - began > 150_000) { setError("This check is taking too long. Try again in a few minutes."); setBusy(false); return; }
      setTimeout(poll, 1500);
    }; void poll(); return () => { stop = true; };
  }, [id]);
  const r = p?.result, l = r?.latest, options = (r?.variants ?? []).filter((v) => v.label);
  const pick = options.length > 1 && (r?.reason === "variant_required" || r?.reason === "variant_not_found" || r?.variant_label);
  return <div className="space-y-5"><Card><form onSubmit={(e: FormEvent) => { e.preventDefault(); void start(); }} className="flex flex-col gap-3 sm:flex-row sm:items-end"><div className="flex-1"><Field label="Product link"><input className="field" type="text" inputMode="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://www.store.com.au/product" required maxLength={2000} /></Field></div><Button type="submit" disabled={busy} aria-busy={busy}>{busy ? "Checking…" : "Check price"}</Button></form><p className="mt-2 text-sm text-muted">Use the page of one product, not a search or category page.</p></Card>
    <div aria-live="polite" className="space-y-5">{busy && <Notice>Opening the page and checking the price. This can take up to a minute.</Notice>}{error && <Notice tone="bad">{error}</Notice>}
      {p?.status === "failed" && <Notice tone="warn"><p className="font-semibold">{r?.title ?? r?.retailer ?? "We couldn't use this link"}</p><p>{reason(r?.reason)}</p></Notice>}
      {pick && <Card><Field label="Which option do you want?"><select className="field" defaultValue="" onChange={(e) => e.target.value && void start(e.target.value)}><option value="" disabled>{r?.variant_label ? `Now showing ${r.variant_label}` : "Choose an option"}</option>{options.map((v) => <option key={v.key} value={v.key}>{v.label}{v.amountCents ? `, ${money(v.amountCents)}` : ""}</option>)}</select></Field></Card>}
      {p?.status === "ready" && l && <Card><p className="text-sm text-muted">{r?.retailer}</p><h2 className="mt-0.5 text-xl font-semibold">{r?.title ?? r?.product}</h2>
        <p className="num mt-3 text-3xl font-bold">{l.currency === "AUD" ? money(l.amount_cents) : `${l.currency ?? "Unknown currency"} ${(l.amount_cents / 100).toFixed(2)}`}{l.original_cents ? <s className="ml-3 text-lg font-normal text-muted">{money(l.original_cents)}</s> : null}</p>
        <div className="mt-3 flex flex-wrap gap-2"><Badge tone={l.status === "confirmed" ? "ok" : "warn"}>{l.status === "confirmed" ? "Confirmed" : l.status === "probable" ? "Likely, not confirmed" : "Could not be verified"} ({l.confidence}% confidence)</Badge><Badge>{STOCK[l.stock] ?? STOCK.unknown}</Badge>{r?.variant_label && <Badge>{r.variant_label}</Badge>}</div>
        <dl className="mt-4 grid grid-cols-[auto_1fr] gap-x-5 gap-y-1 text-[15px]"><dt className="text-muted">Brand and model</dt><dd>{[r?.brand, r?.model].filter(Boolean).join(" ") || "Not stated on the page"}</dd><dt className="text-muted">Checked</dt><dd>{dateTime(l.observed_at)}{r?.shared ? ", from a recent shared check" : ""}</dd><dt className="text-muted">Other stores</dt><dd>{r?.other_retailers ? `We already know ${r.other_retailers} other ${r.other_retailers === 1 ? "store" : "stores"} for this product` : "None known yet"}</dd></dl>
        {l.status !== "confirmed" && <div className="mt-4"><Notice tone="warn">{r?.reason ? reason(r.reason) : "We found a price, but only one part of the page supports it."} You can still track it. Alerts start after a price is confirmed.</Notice></div>}
        {l.currency !== "AUD" && <div className="mt-4"><Notice tone="warn">This price is not in Australian dollars, so alerts will not work for it.</Notice></div>}
        <ActionForm action={confirmPreview} className="mt-5 border-t border-line pt-5"><input type="hidden" name="preview" value={p.id} /><input type="hidden" name="monitored" value={target?.id ?? ""} />
          {!target && <div className="mb-4 grid gap-4 sm:grid-cols-2"><Field label="Name in your list"><input className="field" name="name" defaultValue={(r?.product ?? r?.title ?? "").slice(0, 200)} maxLength={200} required /></Field><Field label="Check the price"><select className="field" name="interval" defaultValue={Math.max(1440, minInterval)}>{[360, 720, 1440, 2880, 10080].filter((m) => m >= minInterval).map((m) => <option key={m} value={m}>{every(m)}</option>)}</select></Field></div>}
          <div className="flex flex-wrap gap-3"><Submit busy="Saving…">{target ? `Add to ${target.name}` : "Track this price"}</Submit><Button type="button" kind="secondary" onClick={() => { void rejectPreview(p.id, "Wrong product or price"); setP(null); setError("Thanks. We've sent this page to our team, and nothing was added."); }}>This is wrong</Button></div></ActionForm></Card>}</div></div>;
}
