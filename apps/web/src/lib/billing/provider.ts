/** What the rest of the site knows about taking payment. Stripe is one implementation of it. */
export interface PlanTerms { id: string; code: string; name: string; description: string; price_cents: number; currency: string; gst_inclusive: boolean; billing_interval: "month" | "year" }
export interface CouponTerms { id: string; code: string; percent_off: number | null; amount_off_cents: number | null; duration_months: number | null; max_redemptions: number | null; redemptions: number; expires_at: string | null }

/** The provider's current view of a subscription, in the shape public.billing_sync_subscription expects. */
export interface SubscriptionState {
  provider: string; id: string; customer_id: string; user_id: string | null; coupon_id: string | null; status: "active" | "past_due" | "cancelled" | "expired" | "incomplete";
  plan_id: string | null; price_id: string; price_cents: number; interval: "month" | "year"; period_start: string; period_end: string; cancelling: boolean; cancelled_at: string | null; scheduled_plan_id: string | null; scheduled_at: string | null;
}
export interface InvoiceState {
  provider: string; id: string; subscription_ref: string | null; user_id: string | null; number: string | null; status: "draft" | "open" | "paid" | "void" | "uncollectible";
  total_cents: number; gst_cents: number; refunded_cents: number; currency: string; hosted_url: string | null; issued_at: string; paid_at: string | null;
}
/** Only identifiers are taken from an event. The current state is always read back from the provider. */
export interface BillingEvent { id: string; type: string; objectId: string; subscriptionRef?: string; invoiceRef?: string; paymentRef?: string; dispute?: boolean }
export interface ChangePreview { kind: "now" | "at_renewal"; dueCents: number; startsAt: string | null; prorationDate: number }

export interface PaymentProvider {
  readonly name: string;
  /** True when real cards are charged. */
  readonly live: boolean;
  health(): Promise<{ live: boolean }>;
  /** Makes sure the provider sells this plan at exactly this price. Returns its price id. */
  ensurePrice(plan: PlanTerms): Promise<string>;
  ensureCoupon(coupon: CouponTerms, currency: string): Promise<string>;
  startCheckout(o: { userId: string; email: string; customerId: string | null; plan: PlanTerms; coupon: CouponTerms | null; agreementId: string; terms: string; gst: boolean; successUrl: string; cancelUrl: string }): Promise<string>;
  finishedCheckout(sessionId: string, userId: string): Promise<string | null>;
  previewChange(ref: string, plan: PlanTerms, prorationDate?: number): Promise<ChangePreview>;
  /** Returns an address when the bank wants the customer to approve the payment first. */
  changePlan(ref: string, plan: PlanTerms, preview: ChangePreview, key: string): Promise<{ payUrl: string | null }>;
  /** Puts GST on a running subscription's future invoices, or takes it off. The price stays the same. */
  setGst(ref: string, gst: boolean): Promise<void>;
  keepPlan(ref: string): Promise<void>;
  cancel(ref: string, atPeriodEnd: boolean): Promise<void>;
  cardUpdateUrl(customerId: string, returnUrl: string): Promise<string>;
  subscription(ref: string): Promise<SubscriptionState>;
  invoice(ref: string): Promise<InvoiceState>;
  invoiceForPayment(paymentRef: string): Promise<string | null>;
  refund(o: { invoiceRef: string; cents: number; reason: string; key: string }): Promise<void>;
  /** Throws when the signature is wrong. Null when the event is of no interest. */
  readEvent(body: string, signature: string): BillingEvent | null;
}
/** A refusal with a reason the customer can act on. */
export class BillingError extends Error { constructor(readonly code: string) { super(code); } }
