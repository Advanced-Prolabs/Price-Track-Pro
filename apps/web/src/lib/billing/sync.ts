import type { SupabaseClient } from "@supabase/supabase-js";
import type { BillingEvent, PaymentProvider } from "./provider";

async function call<T>(db: SupabaseClient, fn: string, args: object = {}): Promise<T> {
  const { data, error } = await db.rpc(fn, args);
  if (error) throw new Error(`${fn}: ${error.message}`);
  return data as T;
}
const issue = (db: SupabaseClient, key: string, user: string | null, subject: string, message: string) => call(db, "billing_raise_issue", { p_key: key, p_user: user, p_subject: subject, p_message: message });

/** Copies one subscription from the provider into the database. Safe to repeat and to run out of order. */
export async function syncSubscription(db: SupabaseClient, pay: PaymentProvider, ref: string): Promise<string | null> {
  const copy = async (r: string) => { const at = await call<string>(db, "billing_clock"), s = await pay.subscription(r); return { s, result: await call<string>(db, "billing_sync_subscription", { s, p_at: at }) }; };
  let { s, result } = await copy(ref);
  if (result.startsWith("duplicate:")) {
    // The other plan may have ended without our hearing of it, so check before calling this one a duplicate.
    await copy(result.slice("duplicate:".length));
    ({ s, result } = await copy(ref));
  }
  const live = s.status === "active" || s.status === "past_due";
  if (result.startsWith("duplicate:")) {
    await pay.cancel(ref, false);
    await issue(db, `duplicate:${ref}`, s.user_id, "Second plan cancelled, refund needed", `This account paid for a second plan while one was already running. The second one (${ref}) was cancelled straight away. Its payment still needs to be refunded.`);
  } else if (result === "no_account" && live && !s.cancelling) {
    await pay.cancel(ref, false);
    await issue(db, `no_account:${ref}`, null, "Payment without an account, refund needed", `Subscription ${ref} was paid for, but its account no longer exists. It was cancelled straight away. Its payment still needs to be refunded.`);
  }
  return s.user_id;
}
export async function syncInvoice(db: SupabaseClient, pay: PaymentProvider, ref: string): Promise<string | null> {
  const at = await call<string>(db, "billing_clock"), i = await pay.invoice(ref);
  if (i.subscription_ref) await syncSubscription(db, pay, i.subscription_ref);
  if (i.status !== "draft") await call(db, "billing_sync_invoice", { i, p_at: at });
  return i.user_id;
}

/** Handles one verified event. Throws if anything is left undone, so that the provider sends it again. */
export async function handleEvent(db: SupabaseClient, pay: PaymentProvider, e: BillingEvent): Promise<"done" | "repeat"> {
  if (!(await call<boolean>(db, "billing_event_begin", { p_provider: pay.name, p_event: e.id, p_type: e.type, p_payload: { object: e.objectId } }))) return "repeat";
  let user: string | null = null;
  try {
    if (e.subscriptionRef) user = await syncSubscription(db, pay, e.subscriptionRef);
    const inv = e.invoiceRef ?? (e.paymentRef ? await pay.invoiceForPayment(e.paymentRef) : null);
    if (inv) user = await syncInvoice(db, pay, inv);
    // No customer is attached, because customers can read their own support requests.
    if (e.dispute) await issue(db, `dispute:${e.objectId}`, null, "Card payment disputed", `A customer's bank opened a dispute (${e.objectId}) about invoice ${inv ?? "unknown"}. Answer it in the payment provider's dashboard before its deadline.`);
  } catch (err) {
    await db.rpc("billing_event_finish", { p_provider: pay.name, p_event: e.id, p_user: user, p_error: (err as Error).message });
    throw err;
  }
  await call(db, "billing_event_finish", { p_provider: pay.name, p_event: e.id, p_user: user, p_error: null });
  return "done";
}
