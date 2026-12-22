"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { money } from "@/lib/format";

export interface Point { listing_id: string; retailer: string; day: string; close_cents: number }
// Fixed order, checked for colour-blind separation on white. A store keeps its colour when others are hidden.
const COLOURS = ["#257de0", "#f47230", "#00b894", "#f2a600"];
const H = 300, L = 62, R = 16, T = 14, B = 30;
const t = (d: string) => Date.parse(d) / 864e5;
const dayText = (d: number) => new Intl.DateTimeFormat("en-AU", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" }).format(new Date(d * 864e5));

export function HistoryChart({ points, target }: { points: Point[]; target?: number | null }) {
  const [days, setDays] = useState(90);
  const [hover, setHover] = useState<number | null>(null);
  const box = useRef<SVGSVGElement>(null), frame = useRef<HTMLDivElement>(null);
  // Drawn at its real width, so the labels keep their size on a phone.
  const [W, setW] = useState(760);
  useEffect(() => { const el = frame.current; if (!el) return; const o = new ResizeObserver(([e]) => setW(Math.max(280, Math.round(e!.contentRect.width)))); o.observe(el); return () => o.disconnect(); }, []);
  const names = useMemo(() => [...new Map(points.map((p) => [p.listing_id, p.retailer])).entries()], [points]);
  const shown = names.slice(0, COLOURS.length);
  const today = Math.floor(Date.now() / 864e5) + 1;
  const first = points.length ? Math.min(...points.map((p) => t(p.day))) : today;
  const from = Math.max(today - days, Math.min(first, today - 7));
  const series = shown.map(([id, name], i) => {
    const all = points.filter((p) => p.listing_id === id).sort((a, b) => t(a.day) - t(b.day));
    // A price holds until the next reading, so carry the last one into the window.
    const before = all.filter((p) => t(p.day) < from).at(-1);
    return { id, name, colour: COLOURS[i]!, pts: [...(before ? [{ d: from, c: before.close_cents }] : []), ...all.filter((p) => t(p.day) >= from).map((p) => ({ d: t(p.day), c: p.close_cents }))] };
  });
  const values = [...series.flatMap((s) => s.pts.map((p) => p.c)), ...(target ? [target] : [])];
  if (!points.length) return <p className="py-10 text-center text-muted">The chart starts after the first confirmed price.</p>;
  const lo = Math.min(...values), hi = Math.max(...values), pad = Math.max((hi - lo) * 0.15, hi * 0.03);
  const raw = (hi - lo + 2 * pad) / 4, mag = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw)!;
  const y0 = Math.max(0, Math.floor((lo - pad) / step) * step), y1 = Math.ceil((hi + pad) / step) * step;
  const X = (d: number) => L + ((d - from) / (today - from)) * (W - L - R), Y = (c: number) => T + ((y1 - c) / (y1 - y0)) * (H - T - B);
  const ticks = Array.from({ length: Math.round((y1 - y0) / step) + 1 }, (_, i) => y0 + i * step);
  const path = (p: { d: number; c: number }[]) => p.map((q, i) => (i ? `H${X(q.d)}V${Y(q.c)}` : `M${X(q.d)} ${Y(q.c)}`)).join("") + (p.length ? `H${X(today)}` : "");
  const at = (p: { d: number; c: number }[], d: number) => p.filter((q) => q.d <= d).at(-1)?.c ?? null;
  const move = (clientX: number) => { const r = box.current!.getBoundingClientRect(); const x = ((clientX - r.left) / r.width) * W; setHover(Math.round(Math.min(today, Math.max(from, from + ((x - L) / (W - L - R)) * (today - from))))); };
  return (
    <figure>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div role="group" data-view-ok aria-label="Time range" className="-mx-1 flex max-w-full gap-0.5 overflow-x-auto px-1 sm:gap-1">{[7, 30, 90, 180, 365].map((n) => <button key={n} type="button" aria-pressed={days === n} onClick={() => setDays(n)} className={`min-h-9 shrink-0 whitespace-nowrap rounded-md px-2 text-sm sm:px-3 font-medium ${days === n ? "bg-brand text-white" : "text-muted hover:bg-brand-tint"}`}>{n === 365 ? "1 year" : `${n} days`}</button>)}</div>
        {shown.length > 1 && <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm">{series.map((s) => <li key={s.id} className="flex items-center gap-1.5"><span aria-hidden className="h-0.5 w-4 rounded" style={{ background: s.colour }} />{s.name}</li>)}</ul>}
      </div>
      <div ref={frame} className="relative">
        <svg ref={box} viewBox={`0 0 ${W} ${H}`} className="w-full touch-pan-y" role="img" aria-label={`Price history over ${days} days. The table below has every value.`} onPointerMove={(e) => move(e.clientX)} onPointerDown={(e) => move(e.clientX)} onPointerLeave={() => setHover(null)}>
          {ticks.map((v) => <g key={v}><line x1={L} x2={W - R} y1={Y(v)} y2={Y(v)} stroke="#d8e1de" /><text x={L - 8} y={Y(v) + 4} textAnchor="end" fontSize="12" fill="#52655f" className="num">{money(v, step >= 100 ? 0 : undefined)}</text></g>)}
          {[from, Math.round((from + today) / 2), today].map((d, i) => <text key={d} x={X(d)} y={H - 8} fontSize="12" fill="#52655f" textAnchor={(["start", "middle", "end"] as const)[i]}>{i === 2 ? "Today" : dayText(d)}</text>)}
          {target ? <g><line x1={L} x2={W - R} y1={Y(target)} y2={Y(target)} stroke="#52655f" strokeWidth="1.5" strokeDasharray="6 4" /><text x={W - R} y={Y(target) - 6} textAnchor="end" fontSize="12" fill="#52655f">Your target {money(target)}</text></g> : null}
          {series.map((s) => <path key={s.id} d={path(s.pts)} fill="none" stroke={s.colour} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />)}
          {series.map((s) => s.pts.length ? <circle key={s.id} cx={X(today)} cy={Y(s.pts.at(-1)!.c)} r="4.5" fill={s.colour} stroke="#fff" strokeWidth="2" /> : null)}
          {hover !== null && <g><line x1={X(hover)} x2={X(hover)} y1={T} y2={H - B} stroke="#52655f" />{series.map((s) => { const c = at(s.pts, hover); return c === null ? null : <circle key={s.id} cx={X(hover)} cy={Y(c)} r="4.5" fill={s.colour} stroke="#fff" strokeWidth="2" />; })}</g>}
        </svg>
        {hover !== null && <div className="pointer-events-none absolute top-2 rounded-lg border border-line bg-card px-3 py-2 text-sm shadow-md" style={X(hover) > W / 2 ? { right: `${100 - (X(hover) / W) * 100 + 2}%` } : { left: `${(X(hover) / W) * 100 + 2}%` }}><p className="font-medium">{dayText(hover)}</p>{series.map((s) => <p key={s.id} className="num flex items-center gap-2 whitespace-nowrap text-muted"><span aria-hidden className="h-0.5 w-3" style={{ background: s.colour }} />{s.name}: {at(s.pts, hover) === null ? "not tracked yet" : money(at(s.pts, hover))}</p>)}</div>}
      </div>
      <figcaption className="mt-2 text-sm text-muted">{from > today - days ? `Records start ${dayText(first)}, so this is not the full history of this product. ` : ""}{names.length > shown.length ? `The chart shows the first ${shown.length} stores. All are in the table.` : ""}</figcaption>
      <details className="mt-3"><summary className="cursor-pointer text-sm font-medium text-brand">Show as a table</summary><div className="mt-2 max-h-72 overflow-auto"><table className="w-full text-left text-sm"><thead><tr className="border-b border-line text-muted"><th className="py-1.5 pr-4 font-medium">Date</th><th className="pr-4 font-medium">Store</th><th className="font-medium">Last price that day</th></tr></thead><tbody>{[...points].reverse().map((p) => <tr key={p.listing_id + p.day} className="border-b border-line/60"><td className="py-1.5 pr-4">{dayText(t(p.day))}</td><td className="pr-4">{p.retailer}</td><td className="num">{money(p.close_cents)}</td></tr>)}</tbody></table></div></details>
    </figure>
  );
}
