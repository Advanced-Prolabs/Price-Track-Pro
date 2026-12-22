import { date, friendly, money } from "@/lib/format";
import type { ChangePreview, CouponTerms, PlanTerms } from "./provider";

type Discount = Pick<CouponTerms, "code" | "percent_off" | "amount_off_cents" | "duration_months">;
export const discounted = (cents: number, c: Discount | null) => !c ? cents : Math.max(0, c.percent_off ? Math.round(cents * (100 - c.percent_off) / 100) : cents - (c.amount_off_cents ?? 0));
export const discountText = (c: Discount) => `${c.percent_off ? `${c.percent_off}%` : money(c.amount_off_cents)} off ${c.duration_months ? (c.duration_months === 1 ? "for the first month" : `for the first ${c.duration_months} months`) : "for as long as you keep the plan"}`;
const withGst = (gst: boolean) => (gst ? ", including GST" : "");
const until = (p: PlanTerms) => `This is a subscription contract. It renews automatically every ${p.billing_interval} until I cancel. I can cancel online at any time without notice, and the plan then runs to the end of the time I have paid for.`;

/** The exact words the customer agrees to. The same text is shown, stored and sent to the payment page. */
export function subscribeTerms(p: PlanTerms, c: Discount | null, gst: boolean) {
  return `I agree to pay ${money(discounted(p.price_cents, c))} today for the ${p.name} plan${c ? ` (${discountText(c)} with code ${c.code}), then ${money(p.price_cents)} a ${p.billing_interval} when the discount ends` : `, then ${money(p.price_cents)} every ${p.billing_interval}`}${withGst(gst)}. ${until(p)}`;
}
export const changeTerms = (p: PlanTerms, v: ChangePreview, gst: boolean) => v.kind === "now"
  ? `I agree to pay ${money(v.dueCents)} today to move to the ${p.name} plan now, then ${money(p.price_cents)} every ${p.billing_interval}${withGst(gst)}. ${until(p)}`
  : `I agree to move to the ${p.name} plan on ${date(v.startsAt)} and pay ${money(p.price_cents)} every ${p.billing_interval} from then${withGst(gst)}. Nothing is charged today. ${until(p)}`;

const ERRORS: Record<string, string> = {
  billing_closed: "Online payment isn't open yet. You haven't been charged.", already_subscribed: "This account already has a paid plan. Open your subscription page to change it.", price_changed: "The price changed while this page was open. Reload it to see the new price.",
  coupon_not_valid: "That code isn't valid or has expired.", plan_not_available: "That plan isn't available.", account_not_active: "Your account is suspended. Contact support.", payment_due: "Your last payment didn't go through. Update your card first, then change plan.",
  plan_cancelling: "Your plan is set to end. Choose to keep it first, then change plan.", same_plan: "You're already on this plan.", card_declined: "Your card was declined, so your plan has not changed. Update your card and try again.", gst_not_included: "This plan can't be sold because its price does not include GST.", no_plan: "You don't have a paid plan.", not_agreed: "Tick the box to agree before you continue.",
};
export const billingMessage = (code: string) => ERRORS[code] ?? friendly(code);
