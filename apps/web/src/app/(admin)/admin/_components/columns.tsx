"use client";
import { useEffect, useRef, useState } from "react";
import { money } from "@/lib/format";
export interface Column { label: string; tick?: string; values: number[] }
// The same checked order as the customer price chart.
const COLOURS = ["#257de0", "#f47230", "#00b894", "#f2a600"], H = 240, L = 64, R = 8, T = 12, B = 28;
const show = (n: number, unit: "count" | "money") => unit === "money" ? money(n) : n.toLocaleString("en-AU");
/** Stacked columns with a tooltip for each and the same numbers in a table. */
export function Columns({ data, series, unit = "count", title }: { data: Column[]; series: string[]; unit?: "count" | "money"; title: string }) {
  const frame = useRef<HTMLDivElement>(null), [W, setW] = useState(760), [hover, setHover] = useState<number | null>(null);
  useEffect(() => { const el = frame.current; if (!el) return; const o = new ResizeObserver(([e]) => setW(Math.max(260, Math.round(e!.contentRect.width)))); o.observe(el); return () => o.disconnect(); }, []);
  const total = (c: Column) => c.values.reduce((a, b) => a + b, 0), max = Math.max(...data.map(total), 0);
  if (!max) return <p className="py-10 text-center text-muted">Nothing recorded in this period yet.</p>;
  const raw = max / 4, mag = 10 ** Math.floor(Math.log10(raw)), floor = unit === "money" ? 100 : 1, step = Math.max(floor, [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw && Number.isInteger(s / floor)) ?? Math.ceil(raw / floor) * floor), top = Math.ceil(max / step) * step;
  const slot = (W - L - R) / data.length, w = Math.min(24, Math.max(3, slot * 0.7)), y = (v: number) => T + (1 - v / top) * (H - T - B), X = (i: number) => L + slot * i + slot / 2, every = Math.ceil(data.length / Math.max(2, Math.floor((W - L) / 72)));
  const h = hover === null ? null : data[hover]!;
  return <figure>
    {series.length > 1 && <ul className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-sm">{series.map((s, i) => <li key={s} className="flex items-center gap-1.5"><span aria-hidden className="size-2.5 rounded-sm" style={{ background: COLOURS[i] }} />{s}</li>)}</ul>}
    <div ref={frame} className="relative"><svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label={`${title}. The table below has every value.`} onPointerLeave={() => setHover(null)}>
      {Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step).map((v) => <g key={v}><line x1={L} x2={W - R} y1={y(v)} y2={y(v)} stroke="#d8e1de" /><text x={L - 8} y={y(v) + 4} textAnchor="end" fontSize="12" fill="#52655f">{unit === "money" ? money(v, 0) : show(v, unit)}</text></g>)}
      {data.map((c, i) => { let sum = 0; const last = c.values.findLastIndex((v) => v > 0); return <g key={c.label} opacity={hover === null || hover === i ? 1 : 0.55}>{c.values.map((v, s) => { if (!v) return null; const y1 = y(sum + v), y0 = y(sum) - (sum ? 2 : 0), r = s === last ? Math.min(4, w / 2, Math.max(0, y0 - y1)) : 0, x = X(i) - w / 2; sum += v; return y0 > y1 ? <path key={s} fill={COLOURS[s]} d={`M${x} ${y0}V${y1 + r}q0 ${-r} ${r} ${-r}h${w - 2 * r}q${r} 0 ${r} ${r}V${y0}z`} /> : null; })}
        {i % every === 0 && <text x={X(i)} y={H - 8} textAnchor="middle" fontSize="12" fill="#52655f">{c.tick ?? c.label}</text>}<rect x={X(i) - slot / 2} y={T} width={slot} height={H - T - B} fill="transparent" onPointerEnter={() => setHover(i)} onPointerDown={() => setHover(i)} /></g>; })}
    </svg>{h && <div className="pointer-events-none absolute top-2 z-10 rounded-lg border border-line bg-card px-3 py-2 text-sm shadow-md" style={X(hover!) > W / 2 ? { right: W - X(hover!) + 14 } : { left: X(hover!) + 14 }}><p className="font-semibold">{h.label}</p>{series.map((s, i) => <p key={s} className="num flex items-center gap-2"><span aria-hidden className="size-2.5 rounded-sm" style={{ background: COLOURS[i] }} />{s}<span className="ml-auto pl-3 font-medium">{show(h.values[i]!, unit)}</span></p>)}</div>}</div>
    <details className="mt-2 text-sm"><summary className="cursor-pointer font-medium text-brand">Show as a table</summary><div className="mt-2 max-h-72 overflow-auto"><table className="num w-full text-left"><thead className="text-muted"><tr>{["", ...series].map((s) => <th key={s} className="py-1 pr-4 font-medium">{s}</th>)}</tr></thead><tbody>{data.map((c) => <tr key={c.label} className="border-t border-line/70"><th className="py-1 pr-4 font-medium">{c.label}</th>{c.values.map((v, i) => <td key={i} className="pr-4">{show(v, unit)}</td>)}</tr>)}</tbody></table></div></details>
  </figure>;
}
