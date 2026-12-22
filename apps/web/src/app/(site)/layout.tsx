import Link from "next/link";
import { Logo } from "@/components/logo";
import { ButtonLink } from "@/components/ui";
import { getUser } from "@/lib/session";
export default async function Site({ children }: { children: React.ReactNode }) {
  const user = await getUser();
  return <div className="flex min-h-dvh flex-col">
    <header className="border-b border-line bg-card"><div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-x-6 gap-y-2 px-5 py-3"><Logo /><nav aria-label="Main" className="flex items-center gap-1 text-[15px]"><Link href="/pricing" className="rounded-lg px-3 py-2 font-medium hover:bg-brand-tint">Pricing</Link><Link href="/help" className="hidden rounded-lg px-3 py-2 font-medium hover:bg-brand-tint sm:block">Help</Link>{user ? <ButtonLink href="/dashboard">Open dashboard</ButtonLink> : <><Link href="/login" className="rounded-lg px-3 py-2 font-medium hover:bg-brand-tint">Sign in</Link><ButtonLink href="/register">Start free</ButtonLink></>}</nav></div></header>
    <main className="flex-1">{children}</main>
    <footer className="border-t border-line bg-card"><div className="mx-auto flex max-w-6xl flex-wrap gap-x-6 gap-y-2 px-5 py-6 text-sm text-muted"><p className="mr-auto max-w-xl">Price Track Pro watches prices. It does not sell products, and a store can change its price at any time.</p><Link href="/legal/terms" className="hover:underline">Terms</Link><Link href="/legal/privacy" className="hover:underline">Privacy</Link><Link href="/legal/acceptable_use" className="hover:underline">Acceptable use</Link><Link href="/bot" className="hover:underline">For retailers</Link></div></footer>
  </div>;
}
