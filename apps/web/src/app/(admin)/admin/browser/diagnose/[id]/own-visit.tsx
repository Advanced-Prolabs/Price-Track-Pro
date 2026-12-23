"use client";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { describeBrowser, readHar, type OwnVisit } from "@ptp/engine/visit";
import { attachVisit } from "@/actions/browser";
import { Button, Notice } from "@/components/ui";

/** Looks again until the visit has finished. */
export function Waiting() {
  const router = useRouter(); useEffect(() => { const t = setInterval(() => router.refresh(), 2500); return () => clearInterval(t); }, [router]);
  return <Notice tone="wait" role="status">Our browser is looking at the page. This usually takes less than half a minute.</Notice>;
}
/** Measures this browser, or reads a file that it saved. The file is read here and never leaves the computer. */
export function OwnBrowser({ id, visit }: { id: string; visit: OwnVisit | null }) {
  const router = useRouter(), file = useRef<HTMLInputElement>(null), [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null), empty: OwnVisit = { host: null, app: null, traits: null, requests: [], timing: null };
  const save = async (v: OwnVisit | null) => { setBusy(true); setProblem(await attachVisit(id, v && JSON.stringify(v)).catch(() => "That didn't work. Try again.")); router.refresh(); setBusy(false); };
  const har = async (f: File | undefined) => {
    if (!f) return; setProblem(null); if (f.size > 150_000_000) return setProblem("This file is too large. Clear the network panel, reload the page once and save it again.");
    try { await save({ ...readHar(await f.text()), traits: visit?.traits ?? null }); } catch { setProblem("This isn't a HAR file. Save it from the network panel of your browser's developer tools."); } finally { if (file.current) file.current.value = ""; }
  };
  return <div className="space-y-4"><div className="flex flex-wrap gap-2"><Button type="button" kind="secondary" disabled={busy} onClick={() => void save({ ...(visit ?? empty), traits: describeBrowser() })}>{visit?.traits ? "Measure this browser again" : "Measure this browser"}</Button>
    <Button type="button" kind="secondary" disabled={busy} onClick={() => file.current?.click()}>{visit?.requests.length ? "Choose another HAR file" : "Add a HAR file"}</Button>{visit && <Button type="button" kind="secondary" disabled={busy} onClick={() => void save(null)}>Remove my visit</Button>}
    <input ref={file} type="file" accept=".har,application/json" aria-label="HAR file" className="sr-only" tabIndex={-1} onChange={(e) => void har(e.target.files?.[0])} /></div>
    {problem && <Notice tone="bad" role="alert">{problem}</Notice>}
    <details className="text-[15px]"><summary className="cursor-pointer font-medium text-brand">How to save a HAR file, and what is kept</summary><div className="mt-2 max-w-2xl space-y-2 text-muted"><p>Open the product page in your own browser, press F12, choose Network, reload the page once, and use “Export HAR” or “Save all as HAR”.</p><p>The file itself can hold your cookies, so it stays on your computer. Only a cleaned list is saved: method, host, path, names of parameters, status, size and time. No cookies, headers, values or answers. Measuring notes settings such as language, time zone and window size, and nothing that only serves to recognise your computer.</p><p>Your visit is only compared. Our browser never uses it to open a page.</p></div></details></div>;
}
