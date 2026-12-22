import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { Notice } from "@/components/ui";
import { supabase } from "@/lib/supabase/server";
import { DOCUMENTS, isDraft } from "../_documents";
import { complete, readBusiness, type Business, type Field } from "../_documents/business";
import type { Block } from "../_documents/types";

type Props = { params: Promise<{ kind: string }> };
const find = (kind: string) => (Object.hasOwn(DOCUMENTS, kind) ? DOCUMENTS[kind]! : notFound());
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-");

export async function generateMetadata({ params }: Props): Promise<Metadata> { return { title: find((await params).kind).title }; }

/** Turns [words](/path) into links and fills in {{business details}}, highlighting any not yet confirmed. */
function inline(text: string, business: Business): ReactNode[] {
  return text.split(/(\[[^\]]+\]\([^)]+\)|\{\{[^}]+\}\})/).map((part, i) => {
    const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part);
    if (link) return <Link key={i} href={link[2]!} className="font-medium text-brand underline">{link[1]}</Link>;
    if (!part.startsWith("{{")) return part;
    const f = business[part.slice(2, -2) as Field];
    return f.known ? f.text : <mark key={i} className="rounded bg-warn-tint px-1 text-warn">[{f.text}]</mark>;
  });
}
function Body({ block, business }: { block: Block; business: Business }) {
  if (typeof block === "string") return <p>{inline(block, business)}</p>;
  if (Array.isArray(block)) return <ul className="list-disc space-y-1.5 pl-5">{block.map((t) => <li key={t}>{inline(t, business)}</li>)}</ul>;
  // On a phone each row becomes a small group, so nothing scrolls sideways. The roles keep it a table for screen readers.
  return <table role="table" className="block w-full text-[15px] sm:table"><thead role="rowgroup" className="sr-only sm:not-sr-only sm:table-header-group"><tr role="row">{block.head.map((h) => <th role="columnheader" key={h} scope="col" className="border-b border-line py-2 pr-4 text-left font-semibold">{h}</th>)}</tr></thead>
    <tbody role="rowgroup" className="block sm:table-row-group">{block.rows.map((r) => <tr role="row" key={r[0]} className="block border-b border-line py-3 sm:table-row sm:py-0">{r.map((c, i) => <td role="cell" key={i} className={`block align-top sm:table-cell sm:py-2.5 sm:pr-4 ${i === 0 ? "font-medium sm:w-2/5" : "text-muted"}`}>{inline(c, business)}</td>)}</tr>)}</tbody></table>;
}

export default async function Legal({ params }: Props) {
  const { kind } = await params, doc = find(kind);
  const db = await supabase(), [{ data }, { data: details }] = await Promise.all([db.rpc("current_legal_versions"), db.rpc("business_details")]);
  const current: string | undefined = data?.[kind], business = readBusiness(details);
  return <article className="mx-auto max-w-3xl px-5 py-12">
    <h1 className="text-3xl font-bold tracking-tight">{doc.title}</h1><p className="mt-1 text-sm text-muted">Version {doc.version}</p>
    <div className="mt-5 space-y-3">
      {isDraft(doc) && <Notice tone="warn">This is a draft. An Australian-qualified lawyer has not reviewed it yet. The service is not open to the public yet.</Notice>}
      {!complete(business) && <Notice tone="warn">The highlighted business details are placeholders, not a real business. They will be replaced before launch.</Notice>}
      {current && current !== doc.version && <Notice tone="bad">This page shows version {doc.version}, but the version on record is {current}.</Notice>}
    </div>
    <p className="mt-6">{inline(doc.intro, business)}</p>
    <nav aria-label="On this page" className="mt-6 rounded-xl border border-line bg-card p-5"><h2 className="mb-2 font-semibold">On this page</h2><ol className="list-decimal gap-x-8 space-y-1 pl-5 text-[15px] sm:columns-2">{doc.sections.map((s) => <li key={s.title}><a href={`#${slug(s.title)}`} className="text-brand hover:underline">{s.title}</a></li>)}</ol></nav>
    {doc.sections.map((s, i) => <section key={s.title} id={slug(s.title)} className="scroll-mt-6 pt-9"><h2 className="mb-3 text-xl font-semibold">{i + 1}. {s.title}</h2><div className="space-y-3">{s.body.map((b, j) => <Body key={j} block={b} business={business} />)}</div></section>)}
    <p className="mt-10 border-t border-line pt-5 text-sm text-muted">See also: {Object.entries(DOCUMENTS).filter(([k]) => k !== kind).map(([k, d], i) => <span key={k}>{i > 0 && ", "}<Link href={`/legal/${k}`} className="text-brand underline">{d.title}</Link></span>)}</p>
  </article>;
}
