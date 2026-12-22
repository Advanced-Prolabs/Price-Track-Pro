import Link from "next/link";
/** The mark is a price line that steps down: the shape every chart in the product uses. */
export const Logo = ({ href = "/" }: { href?: string }) => (
  <Link href={href} className="flex items-center gap-2.5 text-lg font-bold tracking-tight"><svg width="28" height="28" viewBox="0 0 32 32" aria-hidden><rect width="32" height="32" rx="7" fill="#0b5d4e" /><path d="M6 11h7v7h7v-4h6" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" /><circle cx="26" cy="14" r="2.6" fill="#f2a600" /></svg>Price Track Pro</Link>
);
