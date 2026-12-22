import type { Metadata } from "next";
import { Logo } from "@/components/logo";
export const metadata: Metadata = { title: "Back soon", robots: { index: false } };
export default () => <main className="grid min-h-dvh place-items-center px-5"><div className="max-w-md"><Logo /><h1 className="mt-8 text-3xl font-bold tracking-tight">We&apos;ll be back soon</h1><p className="mt-3 text-muted">Price Track Pro is closed for a short time while we work on it. Your products, alerts and price history are safe.</p></div></main>;
