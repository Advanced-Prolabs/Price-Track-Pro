import { readdirSync, readFileSync } from "node:fs";

/** Memory and processor time of this service and every browser process it started. Linux only; null elsewhere. */
export function treeUsage(root = process.pid): { mb: number; cpuSeconds: number; processes: number } | null {
  try {
    const parent = new Map<number, number>(), cpu = new Map<number, number>();
    for (const d of readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue;
      try { const s = readFileSync(`/proc/${d}/stat`, "utf8"), f = s.slice(s.lastIndexOf(")") + 2).split(" "); parent.set(Number(d), Number(f[1])); cpu.set(Number(d), (Number(f[11]) + Number(f[12]) + Number(f[13]) + Number(f[14])) / 100); } catch { /* ended while we looked */ }
    }
    const mine = [...parent.keys()].filter((p) => { for (let q: number | undefined = p, i = 0; q && i < 12; q = parent.get(q), i++) if (q === root) return true; return false; });
    let kb = 0, sec = 0;
    for (const p of mine) {
      sec += cpu.get(p) ?? 0;
      // Browser processes share memory. The proportional figure counts each shared part once.
      try { kb += Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${p}/smaps_rollup`, "utf8"))?.[1] ?? 0); } catch { try { kb += Number(/^VmRSS:\s+(\d+)/m.exec(readFileSync(`/proc/${p}/status`, "utf8"))?.[1] ?? 0); } catch { /* ended */ } }
    }
    return { mb: Math.round(kb / 1024), cpuSeconds: Math.round(sec * 10) / 10, processes: mine.length };
  } catch { return null; }
}
