import { createHash } from "node:crypto";
import Stripe from "stripe";
import { BillingError, type BillingEvent, type ChangePreview, type CouponTerms, type InvoiceState, type PaymentProvider, type PlanTerms, type SubscriptionState } from "./provider";

const iso = (s: number) => new Date(s * 1000).toISOString();
const id = (x: string | { id: string }) => (typeof x === "string" ? x : x.id);
const hash = (...v: unknown[]) => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 16);
const isMissing = (e: unknown) => e instanceof Stripe.errors.StripeError && e.code === "resource_missing";
const exists = (e: unknown) => e instanceof Stripe.errors.StripeError && e.code === "resource_already_exists";
const monthly = (cents: number, interval: string) => (interval === "year" ? cents / 12 : cents);
const STATUS: Record<string, SubscriptionState["status"]> = { active: "active", trialing: "active", past_due: "past_due", unpaid: "past_due", canceled: "cancelled", incomplete: "incomplete", incomplete_expired: "expired", paused: "expired" };
/** Statuses at which another subscription would charge the customer twice. */
const OPEN = new Set(["active", "trialing", "past_due", "unpaid", "paused"]);

export class StripeProvider implements PaymentProvider {
  readonly name = "stripe";
  private taxRate?: string;
  constructor(private readonly stripe: Stripe, private readonly webhookSecret: string, readonly live: boolean) {}

  async health() { return { live: (await this.stripe.balance.retrieve()).livemode }; }

  async ensurePrice(p: PlanTerms) {
    // Australian consumer law wants one total price, so a price that leaves GST out is never sold.
    if (!p.gst_inclusive) throw new BillingError("gst_not_included");
    const key = `ptp:${p.id}:${p.price_cents}:${p.currency}:${p.billing_interval}`;
    const found = (await this.stripe.prices.list({ lookup_keys: [key], active: true, limit: 1 })).data[0];
    if (found) return found.id;
    const product = `ptp_plan_${p.id}`, about = { name: `Price Track Pro ${p.name}`, ...(p.description ? { description: p.description } : {}) };
    try { await this.stripe.products.create({ id: product, ...about, metadata: { plan_id: p.id } }); } catch (e) { if (!exists(e)) throw e; await this.stripe.products.update(product, about); }
    return (await this.stripe.prices.create({ product, currency: p.currency.toLowerCase(), unit_amount: p.price_cents, recurring: { interval: p.billing_interval }, tax_behavior: "inclusive", lookup_key: key, metadata: { plan_id: p.id } }, { idempotencyKey: `price-${hash(key)}` })).id;
  }

  /** Australian GST, 10%, already inside the price. None while the business is not registered. */
  private async gst(registered: boolean): Promise<string[]> {
    if (!registered) return [];
    if (this.taxRate) return [this.taxRate];
    let rate: string | undefined;
    for await (const r of this.stripe.taxRates.list({ active: true, inclusive: true, limit: 100 })) if (r.metadata?.ptp === "gst") { rate = r.id; break; }
    rate ??= (await this.stripe.taxRates.create({ display_name: "GST", percentage: 10, inclusive: true, country: "AU", jurisdiction: "AU", tax_type: "gst", metadata: { ptp: "gst" } }, { idempotencyKey: "gst-inclusive" })).id;
    this.taxRate = rate;
    return [rate];
  }

  async ensureCoupon(c: CouponTerms, currency: string) {
    // Stripe coupons cannot be edited, so changed terms make a new one.
    const ref = `ptp_${hash(c.id, c.percent_off, c.amount_off_cents, c.duration_months, c.max_redemptions, c.expires_at)}`;
    try { await this.stripe.coupons.retrieve(ref); return ref; } catch (e) { if (!isMissing(e)) throw e; }
    const left = c.max_redemptions === null ? null : c.max_redemptions - c.redemptions;
    if (left !== null && left < 1) throw new BillingError("coupon_not_valid");
    try {
      await this.stripe.coupons.create({ id: ref, name: c.code.slice(0, 40), ...(c.percent_off ? { percent_off: c.percent_off } : { amount_off: c.amount_off_cents!, currency: currency.toLowerCase() }),
        ...(c.duration_months ? { duration: "repeating" as const, duration_in_months: c.duration_months } : { duration: "forever" as const }), ...(left ? { max_redemptions: left } : {}), ...(c.expires_at ? { redeem_by: Math.floor(Date.parse(c.expires_at) / 1000) } : {}) });
    } catch (e) { if (!exists(e)) throw e; }
    return ref;
  }

  /** Stripe titles every document "Invoice". The ATO needs the words "Tax invoice" once GST is charged. */
  private async labelInvoices(customer: string, gst: boolean) { await this.stripe.customers.update(customer, { invoice_settings: { custom_fields: gst ? [{ name: "Document", value: "Tax invoice" }] : "" } }); }
  async setGst(ref: string, gst: boolean) {
    const s = await this.stripe.subscriptions.retrieve(ref, { expand: ["schedule"] }), rates = await this.gst(gst), tax = rates.length ? rates : ("" as const);
    if (s.status === "canceled" || s.status === "incomplete_expired") return;
    await this.labelInvoices(id(s.customer), gst);
    const sched = typeof s.schedule === "object" ? s.schedule : null;
    // A waiting plan change carries its own tax setting and would otherwise bring the old one back.
    if (sched) await this.stripe.subscriptionSchedules.update(sched.id, { proration_behavior: "none", phases: sched.phases.map((p) => ({ items: p.items.map((i) => ({ price: id(i.price), quantity: i.quantity ?? 1 })), start_date: p.start_date, end_date: p.end_date, proration_behavior: "none" as const, default_tax_rates: tax, discounts: p.discounts.map((d) => (d.discount ? { discount: id(d.discount) } : { coupon: id(d.coupon!) })) })) });
    else await this.stripe.subscriptions.update(ref, { default_tax_rates: tax, proration_behavior: "none" });
  }

  async startCheckout(o: Parameters<PaymentProvider["startCheckout"]>[0]) {
    // The key gives one customer record for one person, even if they press the button twice.
    const customer = o.customerId ?? (await this.stripe.customers.create({ email: o.email, metadata: { user_id: o.userId } }, { idempotencyKey: `customer-${hash(o.userId, o.email)}` })).id;
    // Ask Stripe, not our copy: a payment made moments ago in another tab may not have reached us yet.
    for await (const s of this.stripe.subscriptions.list({ customer, status: "all", limit: 100 })) if (OPEN.has(s.status)) throw new BillingError("already_subscribed");
    for await (const s of this.stripe.checkout.sessions.list({ customer, status: "open", limit: 100 })) await this.stripe.checkout.sessions.expire(s.id).catch(() => { throw new BillingError("already_subscribed"); });
    const [price, tax, coupon] = await Promise.all([this.ensurePrice(o.plan), this.gst(o.gst), o.coupon ? this.ensureCoupon(o.coupon, o.plan.currency) : null]);
    await this.labelInvoices(customer, o.gst);
    const metadata = { user_id: o.userId, agreement_id: o.agreementId, ...(o.coupon ? { coupon_id: o.coupon.id } : {}) };
    const s = await this.stripe.checkout.sessions.create({
      mode: "subscription", customer, client_reference_id: o.userId, line_items: [{ price, quantity: 1 }], allowed_payment_method_types: ["card"], subscription_data: { metadata, ...(tax.length ? { default_tax_rates: tax } : {}) },
      ...(coupon ? { discounts: [{ coupon }] } : {}), custom_text: { submit: { message: o.terms.slice(0, 1200) } }, success_url: o.successUrl, cancel_url: o.cancelUrl, expires_at: Math.floor(Date.now() / 1000) + 31 * 60, metadata,
    });
    if (!s.url) throw new Error("Stripe returned no checkout address");
    return s.url;
  }
  async finishedCheckout(sessionId: string, userId: string) {
    const s = await this.stripe.checkout.sessions.retrieve(sessionId);
    return s.client_reference_id === userId && s.status === "complete" && s.subscription ? id(s.subscription) : null;
  }

  private async current(ref: string) {
    const s = await this.stripe.subscriptions.retrieve(ref), item = s.items.data[0];
    if (!item) throw new Error(`subscription ${ref} has no item`);
    return { s, item };
  }
  async previewChange(ref: string, plan: PlanTerms, prorationDate = Math.floor(Date.now() / 1000)): Promise<ChangePreview> {
    const { s, item } = await this.current(ref);
    if (s.status !== "active" && s.status !== "trialing") throw new BillingError("payment_due");
    if (s.cancel_at_period_end || s.cancel_at) throw new BillingError("plan_cancelling");
    const price = await this.ensurePrice(plan);
    if (item.price.id === price) throw new BillingError("same_plan");
    // Less money a month waits for the renewal, so nobody loses time they have paid for.
    if (monthly(plan.price_cents, plan.billing_interval) <= monthly(item.price.unit_amount ?? 0, item.price.recurring?.interval ?? "month")) return { kind: "at_renewal", dueCents: 0, startsAt: iso(item.current_period_end), prorationDate };
    const inv = await this.stripe.invoices.createPreview({ subscription: ref, subscription_details: { items: [{ id: item.id, price }], proration_behavior: "always_invoice", proration_date: prorationDate } });
    return { kind: "now", dueCents: inv.amount_due, startsAt: null, prorationDate };
  }
  async changePlan(ref: string, plan: PlanTerms, v: ChangePreview, key: string) {
    const { s, item } = await this.current(ref), price = await this.ensurePrice(plan);
    if (s.schedule) await this.stripe.subscriptionSchedules.release(id(s.schedule));
    if (v.kind === "now") {
      // The new plan starts only once it is paid for. Until then the customer keeps the old one.
      const r = await this.stripe.subscriptions.update(ref, { items: [{ id: item.id, price }], proration_behavior: "always_invoice", proration_date: v.prorationDate, payment_behavior: "pending_if_incomplete", expand: ["latest_invoice"] }, { idempotencyKey: `change-${key}` });
      if (!r.pending_update) return { payUrl: null };
      const url = typeof r.latest_invoice === "object" ? r.latest_invoice?.hosted_invoice_url : null;
      if (!url) throw new BillingError("card_declined");
      return { payUrl: url };
    }
    const sched = await this.stripe.subscriptionSchedules.create({ from_subscription: ref }, { idempotencyKey: `schedule-${key}` }), now = sched.phases[0]!;
    const shared = { default_tax_rates: (now.default_tax_rates ?? []).map(id), discounts: now.discounts.map((d) => (d.discount ? { discount: id(d.discount) } : { coupon: id(d.coupon!) })) };
    try {
      await this.stripe.subscriptionSchedules.update(sched.id, { end_behavior: "release", proration_behavior: "none", phases: [
        { ...shared, items: now.items.map((i) => ({ price: id(i.price), quantity: i.quantity ?? 1 })), start_date: now.start_date, end_date: now.end_date },
        { ...shared, items: [{ price, quantity: 1 }], proration_behavior: "none", duration: { interval: plan.billing_interval, interval_count: 1 } },
      ] });
    } catch (e) { await this.stripe.subscriptionSchedules.release(sched.id).catch(() => {}); throw e; }
    return { payUrl: null };
  }
  async keepPlan(ref: string) {
    const { s } = await this.current(ref);
    if (s.schedule) await this.stripe.subscriptionSchedules.release(id(s.schedule));
    if (s.cancel_at_period_end) await this.stripe.subscriptions.update(ref, { cancel_at_period_end: false });
    else if (s.cancel_at) await this.stripe.subscriptions.update(ref, { cancel_at: "" });
  }
  async cancel(ref: string, atPeriodEnd: boolean) {
    const { s } = await this.current(ref);
    if (s.status === "canceled" || s.status === "incomplete_expired") return;
    if (s.schedule) await this.stripe.subscriptionSchedules.release(id(s.schedule));
    if (atPeriodEnd) await this.stripe.subscriptions.update(ref, { cancel_at_period_end: true }); else await this.stripe.subscriptions.cancel(ref);
  }
  async cardUpdateUrl(customer: string, returnUrl: string) {
    // Cancelling and changing plans stay on our own pages, where the terms are shown.
    let conf: string | undefined;
    for await (const c of this.stripe.billingPortal.configurations.list({ active: true, limit: 100 })) if (c.metadata?.ptp === "card") { conf = c.id; break; }
    conf ??= (await this.stripe.billingPortal.configurations.create({ features: { payment_method_update: { enabled: true }, invoice_history: { enabled: true } }, metadata: { ptp: "card" } }, { idempotencyKey: "portal-card" })).id;
    return (await this.stripe.billingPortal.sessions.create({ customer, configuration: conf, return_url: returnUrl })).url;
  }

  async subscription(ref: string): Promise<SubscriptionState> {
    const s = await this.stripe.subscriptions.retrieve(ref, { expand: ["schedule"] }), item = s.items.data[0];
    if (!item) throw new Error(`subscription ${ref} has no item`);
    const sched = typeof s.schedule === "object" && s.schedule && ["active", "not_started"].includes(s.schedule.status) ? s.schedule : null;
    const next = sched?.phases.find((p) => p.start_date >= item.current_period_end), nextPrice = next?.items[0]?.price;
    const nextPlan = nextPrice ? (await this.stripe.prices.retrieve(id(nextPrice))).metadata.plan_id ?? null : null;
    return {
      provider: this.name, id: s.id, customer_id: id(s.customer), user_id: s.metadata.user_id ?? null, coupon_id: s.metadata.coupon_id ?? null, status: STATUS[s.status] ?? "expired", plan_id: item.price.metadata.plan_id ?? null, price_id: item.price.id,
      price_cents: item.price.unit_amount ?? 0, interval: item.price.recurring?.interval === "year" ? "year" : "month", period_start: iso(item.current_period_start), period_end: iso(item.current_period_end),
      cancelling: s.cancel_at_period_end || s.cancel_at !== null, cancelled_at: s.canceled_at ? iso(s.canceled_at) : null, scheduled_plan_id: nextPlan, scheduled_at: next && nextPlan ? iso(next.start_date) : null,
    };
  }
  async invoice(ref: string): Promise<InvoiceState> {
    const i = await this.stripe.invoices.retrieve(ref);
    let refunded = 0;
    if (i.status === "paid") for await (const p of this.stripe.invoicePayments.list({ invoice: ref, status: "paid", limit: 100, expand: ["data.payment.payment_intent.latest_charge"] })) {
      const pi = p.payment.payment_intent, charge = typeof pi === "object" ? pi.latest_charge : p.payment.charge;
      if (charge) refunded += (typeof charge === "object" ? charge : await this.stripe.charges.retrieve(charge)).amount_refunded;
    }
    const sub = i.parent?.subscription_details;
    return {
      provider: this.name, id: ref, subscription_ref: sub ? id(sub.subscription) : null, user_id: sub?.metadata?.user_id ?? null, number: i.number, status: (i.status ?? "draft") as InvoiceState["status"], total_cents: i.total, gst_cents: (i.total_taxes ?? []).reduce((n, t) => n + t.amount, 0),
      refunded_cents: refunded, currency: i.currency.toUpperCase(), hosted_url: i.hosted_invoice_url ?? null, issued_at: iso(i.status_transitions.finalized_at ?? i.created), paid_at: i.status_transitions.paid_at ? iso(i.status_transitions.paid_at) : null,
    };
  }
  async invoiceForPayment(paymentRef: string) {
    const p = (await this.stripe.invoicePayments.list({ payment: { type: "payment_intent", payment_intent: paymentRef }, limit: 1 })).data[0];
    return p ? id(p.invoice as string | { id: string }) : null;
  }
  async refund(o: { invoiceRef: string; cents: number; reason: string; key: string }) {
    // A credit note returns the money and gives the customer the adjustment note GST rules expect.
    await this.stripe.creditNotes.create({ invoice: o.invoiceRef, amount: o.cents, refund_amount: o.cents, memo: "Refund", metadata: { reason: o.reason.slice(0, 500) } }, { idempotencyKey: `refund-${o.key}` });
  }

  readEvent(body: string, signature: string): BillingEvent | null {
    const e = this.stripe.webhooks.constructEvent(body, signature, this.webhookSecret), base = { id: e.id, type: e.type };
    const o = e.data.object as { id: string; subscription?: string | { id: string } | null; payment_intent?: string | { id: string } | null };
    if (e.type.startsWith("customer.subscription.")) return { ...base, objectId: o.id, subscriptionRef: o.id };
    if (e.type === "checkout.session.completed") return o.subscription ? { ...base, objectId: o.id, subscriptionRef: id(o.subscription) } : null;
    if (/^invoice\.(finalized|paid|payment_failed|payment_action_required|voided|marked_uncollectible|updated)$/.test(e.type)) return { ...base, objectId: o.id, invoiceRef: o.id };
    if (/^(charge\.refunded|refund\.(created|updated|failed)|charge\.dispute\.created)$/.test(e.type)) return o.payment_intent ? { ...base, objectId: o.id, paymentRef: id(o.payment_intent), dispute: e.type === "charge.dispute.created" } : null;
    return null;
  }
}

/** Null until the owner adds the keys. STRIPE_API_BASE is for tests and works only with this computer. */
export function stripeFromEnv(e: Record<string, string | undefined>): StripeProvider | null {
  if (!e.STRIPE_SECRET_KEY || !e.STRIPE_WEBHOOK_SECRET) return null;
  const base = e.STRIPE_API_BASE ? new URL(e.STRIPE_API_BASE) : null;
  if (base && base.hostname !== "127.0.0.1") throw new Error("STRIPE_API_BASE may only point at 127.0.0.1");
  return new StripeProvider(new Stripe(e.STRIPE_SECRET_KEY, { maxNetworkRetries: 2, timeout: 20_000, telemetry: false, ...(base ? { host: base.hostname, port: base.port, protocol: "http" as const } : {}) }), e.STRIPE_WEBHOOK_SECRET, /^(sk|rk)_live_/.test(e.STRIPE_SECRET_KEY));
}
