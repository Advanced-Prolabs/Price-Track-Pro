import { billingDb, payments } from "@/lib/billing";
import type { BillingEvent } from "@/lib/billing/provider";
import { handleEvent } from "@/lib/billing/sync";

export const maxDuration = 60;
export async function POST(req: Request) {
  const pay = payments(); if (!pay) return new Response("payments are not set up", { status: 503 });
  let event: BillingEvent | null;
  try { event = pay.readEvent(await req.text(), req.headers.get("stripe-signature") ?? ""); } catch { return new Response("bad signature", { status: 400 }); }
  if (!event) return new Response(null, { status: 204 });
  // Any answer other than 2xx makes the provider send the event again.
  try { return Response.json({ result: await handleEvent(billingDb(), pay, event) }); } catch (e) { console.error("billing webhook", event.id, event.type, e); return new Response("not handled", { status: 500 }); }
}
