import type { Metadata } from "next";
import { headers } from "next/headers";
import { APP_URL } from "@/lib/env";
import "./globals.css";

export const metadata: Metadata = { metadataBase: new URL(APP_URL), title: { default: "Price Track Pro", template: "%s | Price Track Pro" }, description: "Track prices at Australian online stores that allow it, and get told when they rise or fall." };
export default async function Root({ children }: { children: React.ReactNode }) {
  await headers(); // Every page is rendered per request so it can carry its own script nonce.
  return <html lang="en-AU"><body>{children}</body></html>;
}
