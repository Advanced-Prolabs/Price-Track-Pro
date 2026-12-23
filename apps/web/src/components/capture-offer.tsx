import Link from "next/link";
import { ButtonLink, Notice } from "./ui";

/** Kept with the customer's agreement, so that it is always clear what they agreed to. */
export const CAPTURE_WORDING = "When I press Capture Product, send the cleaned copy of that one product page to Price Track Pro, so that its price can be recorded for me. Price Track Pro may learn from it how the store's pages are built, without my prices or details.";
export const VISIT_WORDING = "When I open the page of a product that I captured before, at a store where I turned this on, send the cleaned copy of that page to Price Track Pro without asking me each time, at most once in six hours.";
const outside = { target: "_blank", rel: "noopener noreferrer nofollow" };
/** Opens the store's own page in the customer's browser. The extension does the rest. */
export const RefreshLink = ({ url, first }: { url: string; first?: boolean }) => <a href={url} {...outside} className="font-semibold text-brand underline">{first ? "Open product" : "Refresh Product"}</a>;
export const CaptureOffer = ({ url, product }: { url: string; product: string }) => <Notice><p className="font-semibold">This retailer requires assisted product capture. Open the product in your browser and click Capture Product. Price Track Pro will do the rest.</p>
  <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2"><ButtonLink href={url} {...outside}>Open product</ButtonLink><Link href="/capture" className="font-medium underline">Set up the Capture Product button</Link><Link href={`/products/${product}`} className="font-medium underline">See it in your list</Link></div></Notice>;
