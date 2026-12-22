import Link from "next/link";
import type { ComponentProps, ReactNode } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { change, money } from "@/lib/format";

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");
const kinds = { primary: "bg-brand text-white hover:bg-brand-dark", secondary: "border border-line bg-card text-ink hover:bg-brand-tint", danger: "border border-up/40 bg-card text-up hover:bg-up-tint", quiet: "text-brand hover:bg-brand-tint" };
const btn = (k: keyof typeof kinds, c?: string) => cx("inline-flex min-h-11 items-center justify-center gap-2 rounded-lg px-4 text-[15px] font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-55", kinds[k], c);
export const Button = ({ kind = "primary", className, ...p }: ComponentProps<"button"> & { kind?: keyof typeof kinds }) => <button {...p} className={btn(kind, className)} />;
export const ButtonLink = ({ kind = "primary", className, ...p }: ComponentProps<typeof Link> & { kind?: keyof typeof kinds }) => <Link {...p} className={btn(kind, className)} />;
export const Card = ({ className, ...p }: ComponentProps<"section">) => <section {...p} className={cx("rounded-xl border border-line bg-card p-5", className)} />;
export const PageHead = ({ title, lead, children }: { title: string; lead?: ReactNode; children?: ReactNode }) => (
  <header className="mb-6 flex flex-wrap items-end justify-between gap-4"><div className="max-w-2xl"><h1 className="text-2xl font-bold tracking-tight sm:text-3xl">{title}</h1>{lead && <p className="mt-1.5 text-muted">{lead}</p>}</div>{children && <div className="flex flex-wrap gap-2">{children}</div>}</header>
);
export const Empty = ({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) => (
  <div className="rounded-xl border border-dashed border-line bg-card px-6 py-12 text-center"><h2 className="text-lg font-semibold">{title}</h2><p className="mx-auto mt-1 max-w-md text-muted">{children}</p>{action && <div className="mt-5">{action}</div>}</div>
);
const tones = { ok: "bg-down-tint text-down", warn: "bg-warn-tint text-warn", bad: "bg-up-tint text-up", wait: "bg-brand-tint text-brand-dark", plain: "bg-paper text-muted" };
export const Badge = ({ tone = "plain", children }: { tone?: keyof typeof tones; children: ReactNode }) => <span className={cx("inline-block rounded-md px-2 py-0.5 text-[13px] font-medium", tones[tone])}>{children}</span>;
export const Notice = ({ tone = "wait", children, role }: { tone?: keyof typeof tones; children: ReactNode; role?: "alert" | "status" }) => <div role={role} className={cx("rounded-lg px-4 py-3 text-[15px]", tones[tone])}>{children}</div>;
export const Field = ({ label, hint, error, children }: { label: string; hint?: ReactNode; error?: string; children: ReactNode }) => (
  <label className="block"><span className="mb-1.5 block text-[15px] font-medium">{label}</span>{children}{hint && <span className="mt-1.5 block text-sm text-muted">{hint}</span>}{error && <span role="alert" className="mt-1.5 block text-sm text-up">{error}</span>}</label>
);
/** Direction is given by arrow and word as well as colour. */
export function Change({ from, to }: { from: number | null; to: number | null }) {
  const c = change(from, to);
  if (c === null) return <span className="text-sm text-muted">No change</span>;
  const down = c < 0, Icon = down ? ArrowDown : ArrowUp;
  return <span className={cx("num inline-flex items-center gap-1 text-sm font-semibold", down ? "text-down" : "text-up")}><Icon size={15} aria-hidden /><span className="sr-only">{down ? "Down" : "Up"}</span>{Math.abs(c)}%</span>;
}
export const Price = ({ cents, was, className }: { cents: number | null; was?: number | null; className?: string }) => (
  <span className={cx("num", className)}>{cents === null ? <span className="text-base font-normal text-muted">No confirmed price</span> : <>{money(cents)}{was ? <s className="ml-2 text-sm font-normal text-muted"><span className="sr-only">Advertised as reduced from </span>{money(was)}</s> : null}</>}</span>
);
