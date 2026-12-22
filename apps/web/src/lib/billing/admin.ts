import "server-only";
/** Placeholder with the agreed shape. The payments work replaces this file. */
export type Result = { ok: true } | { ok: false; message: string };
const off = async (): Promise<Result> => ({ ok: false, message: "Payments are not connected yet." });
export const refundInvoice: (o: { invoiceId: string; amountCents: number; reason: string; idempotencyKey: string }) => Promise<Result> = off;
export const syncPlanPrice: (planId: string) => Promise<Result> = off;
export const syncCoupon: (couponId: string) => Promise<Result> = off;
export const cancelProviderSubscription: (o: { subscriptionId: string; atPeriodEnd: boolean }) => Promise<Result> = off;
export const providerHealth: () => Promise<Result> = off;
