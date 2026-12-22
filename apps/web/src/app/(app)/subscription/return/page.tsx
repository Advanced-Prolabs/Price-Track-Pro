import { redirect } from "next/navigation";
import { billingDb, payments } from "@/lib/billing";
import { syncSubscription } from "@/lib/billing/sync";
import { requireUser } from "@/lib/session";
/** Where the payment page sends people back. Reads the result from the provider, so it is right even if the webhook is late. */
export default async function Return({ searchParams }: { searchParams: Promise<{ session_id?: string }> }) {
  const { user, viewing } = await requireUser(), { session_id } = await searchParams, pay = payments();
  if (viewing) redirect("/subscription");
  let done = "waiting";
  if (pay && session_id && /^cs_\w+$/.test(session_id)) try {
    const ref = await pay.finishedCheckout(session_id, user.id);
    if (ref) { await syncSubscription(billingDb(), pay, ref); done = "started"; }
  } catch (e) { console.error("billing return", e); }
  redirect(`/subscription?done=${done}`);
}
