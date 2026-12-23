import { BellRing, LineChart, ShieldCheck } from "lucide-react";
import { ButtonLink, Notice } from "@/components/ui";
export default async function Home({ searchParams }: { searchParams: Promise<{ deleted?: string }> }) {
  return <>
    {(await searchParams).deleted && <div className="mx-auto max-w-6xl px-5 pt-5"><Notice tone="ok" role="status">Your account has been deleted.</Notice></div>}
    <section className="mx-auto grid max-w-6xl items-center gap-10 px-5 py-14 lg:grid-cols-[1.05fr_1fr] lg:py-20">
      <div><h1 className="text-4xl font-bold leading-[1.08] tracking-tight sm:text-5xl">Know when the price moves, up or down.</h1><p className="mt-5 max-w-xl text-lg text-muted">Paste a product link from an online store. We check the price for you, keep its history, and tell you when it reaches your number.</p><p className="mt-3 max-w-xl text-muted">Many large stores don&apos;t allow automatic price checks. After you paste a link, we tell you whether we can check that store.</p><div className="mt-7 flex flex-wrap gap-3"><ButtonLink href="/register">Start a 30-day free trial</ButtonLink><ButtonLink href="/pricing" kind="secondary">See plans</ButtonLink></div><p className="mt-3 text-sm text-muted">No card needed. The trial ends by itself and never turns into a paid plan.</p></div>
      <figure className="rounded-2xl border border-line bg-card p-5"><figcaption className="mb-2 text-sm text-muted">Example only. Not a real product or price.</figcaption>
        <svg viewBox="0 0 480 250" role="img" aria-label="Example chart: a price steps down from $1,299 to $949 and crosses a $999 target" className="w-full" fontSize="13" fill="#52655f">
          {[40, 95, 150, 205].map((y, i) => <g key={y}><line x1="54" x2="470" y1={y} y2={y} stroke="#d8e1de" /><text x="46" y={y + 4} textAnchor="end">${(1400 - i * 150).toLocaleString("en-AU")}</text></g>)}
          <line x1="54" x2="470" y1="187" y2="187" stroke="#52655f" strokeWidth="1.5" strokeDasharray="6 4" /><text x="58" y="181">Your target $999</text>
          <path d="M54 77H170V96H250V77H330V132H400V205H470" fill="none" stroke="#0b5d4e" strokeWidth="2.5" strokeLinejoin="round" /><circle cx="470" cy="205" r="5" fill="#f2a600" stroke="#fff" strokeWidth="2" /><text x="464" y="228" textAnchor="end" fill="#10231f" fontWeight="600">Now $949</text>
        </svg></figure>
    </section>
    <section className="border-t border-line bg-card"><div className="mx-auto grid max-w-6xl gap-8 px-5 py-14 md:grid-cols-3">
      {[[ShieldCheck, "Prices are checked, not guessed", "A price counts only when separate parts of the page agree. Unusual changes are checked again before you hear about them."], [LineChart, "One product, several stores", "Compare the same model side by side. Different sizes and colours stay separate."], [BellRing, "Alerts that stop repeating", "Choose a price or a percentage. You get one message when it happens, by email or SMS."]].map(([I, h, t]) => { const Icon = I as typeof ShieldCheck; return <div key={h as string}><Icon className="text-brand" aria-hidden /><h2 className="mt-3 text-lg font-semibold">{h as string}</h2><p className="mt-1 text-muted">{t as string}</p></div>; })}
    </div></section></>;
}
