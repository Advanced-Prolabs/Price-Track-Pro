import type { Metadata } from "next";
export const metadata: Metadata = { title: "Help" };
const QA = [
  ["Which stores can I track?", "Most public product pages with an Australian price. Some stores do not allow automated checks. When you paste a link we tell you straight away whether we can read it."],
  ["Is the price I see what I will pay?", "It is the advertised price at the time shown beside it. Delivery, member prices and coupons are not included, and a store can change its price at any time. Check the store before you buy."],
  ["Why does a price say it is being checked again?", "The page showed a price far from its recent range. We wait for a second reading so that a mistake on the page does not become an alert."],
  ["How far back does the history go?", "To the first time we confirmed the price for any customer. It is not the full history of the product, and the chart shows the start date."],
  ["What happens when my trial ends?", "Checks stop and nothing is charged. Your products stay saved if you choose a plan later."],
];
export default () => <div className="mx-auto max-w-2xl px-5 py-12"><h1 className="mb-6 text-3xl font-bold tracking-tight">Help</h1><dl className="space-y-6">{QA.map(([q, a]) => <div key={q}><dt className="text-lg font-semibold">{q}</dt><dd className="mt-1 text-muted">{a}</dd></div>)}</dl></div>;
