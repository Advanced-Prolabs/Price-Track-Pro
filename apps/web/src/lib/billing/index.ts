import "server-only";
import { supabaseAdmin } from "@/lib/supabase/admin";
import type { PaymentProvider } from "./provider";
import { businessDetails, mayCharge } from "./gst";
import { stripeFromEnv } from "./stripe";

let provider: PaymentProvider | null | undefined;
/** The payment provider, or null while payment is not open. */
export function payments(): PaymentProvider | null {
  if (provider === undefined) provider = process.env.SUPABASE_SECRET_KEY ? stripeFromEnv(process.env) : null;
  return provider;
}
/** Whether new plans can be sold. Customers who already pay can still manage their plan when this is false. */
export async function salesOpen(): Promise<boolean> {
  const pay = payments();
  return pay !== null && (!pay.live || mayCharge(true, await businessDetails(billingDb())));
}
/** Writes billing records. Give it only what the provider itself reported, never what a customer sent. */
export const billingDb = supabaseAdmin;
export const PLAN_FIELDS = "id,code,name,description,price_cents,currency,gst_inclusive,billing_interval";
export interface PaidPlan { id: string; plan_id: string; status: "active" | "past_due"; provider_subscription_id: string; provider_customer_id: string; current_period_end: string; grace_until: string | null; cancel_at_period_end: boolean; price_cents: number; billing_interval: "month" | "year"; scheduled_at: string | null; plan: { code: string; name: string }; scheduled: { code: string; name: string } | null }
export const PAID_FIELDS = "id,plan_id,status,provider_subscription_id,provider_customer_id,current_period_end,grace_until,cancel_at_period_end,price_cents,billing_interval,scheduled_at,plan:subscription_plans!subscriptions_plan_id_fkey(code,name),scheduled:subscription_plans!subscriptions_scheduled_plan_id_fkey(code,name)";
