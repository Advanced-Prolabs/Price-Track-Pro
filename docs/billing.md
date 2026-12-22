# Billing

Paid plans are sold through Stripe. The website keeps a copy of each subscription and invoice, and Stripe is always the source of truth. Payment stays closed, and the site says so, until the keys below are set.

## Turning payment on

Set these on the website (Vercel), for production only once the sandbox checks below have passed.

| Setting | Where it comes from |
|---|---|
| `STRIPE_SECRET_KEY` | Stripe Dashboard, Developers, API keys. Use a sandbox key on staging and a live key in production. |
| `STRIPE_WEBHOOK_SECRET` | Created with the webhook below. It starts with `whsec_`. |
| `SUPABASE_SECRET_KEY`, `NEXT_PUBLIC_APP_URL` | Already needed by the site. Payment does not open without the first. |

Staging and production need separate databases. A sandbox customer saved in the database does not exist in live mode.

Fill in the real business details in the admin area too. With a live Stripe key, new sales stay closed while those details are placeholders. GST registration is part of the same details: until it is on, no page or invoice mentions GST.

In Stripe:

1. Complete the business profile: legal name, ABN, support email (the same as in the admin area, because Stripe prints its own copy on invoices), and the ABN under invoice settings so that it prints on invoices.
2. Add a webhook to `https://<site>/api/webhooks/stripe` with these events: `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `customer.subscription.pending_update_applied`, `customer.subscription.pending_update_expired`, `invoice.finalized`, `invoice.paid`, `invoice.payment_failed`, `invoice.payment_action_required`, `invoice.updated`, `invoice.voided`, `invoice.marked_uncollectible`, `charge.refunded`, `refund.created`, `refund.updated`, `refund.failed`, `charge.dispute.created`.
3. Under subscription settings, choose to cancel a subscription when all payment retries have failed.
4. Do not add a card surcharge.

Products, prices, the GST rate, coupons and the card-update page are created by the site when first needed. Do not create them by hand.

## How it works

- **Before paying**, `/subscription/confirm` shows the plan, the total, the renewal and how to cancel. The customer ticks a box. The exact words, price and time are stored in `billing_agreements`. Card details are typed only on Stripe's page.
- **Events** are checked for a valid signature and then used only as a hint: the site reads the current state back from Stripe and saves it. Repeated, late and out-of-order events are therefore harmless. A failed event answers 500, and Stripe sends it again. `payment_events` holds the object id and the last error.
- **Access** is decided only by `private.entitlement` in the database.
- **Trials** never collect a card and never become paid plans. Buying a plan ends the trial.
- **A bigger plan** starts at once and charges the difference that was shown. If the payment is declined, the old plan stays. **A cheaper plan** starts at the next renewal.
- **Too much for the new plan:** the newest products beyond the limit, products with too many stores, and alerts the plan does not include are paused. SMS is taken off alerts. Nothing is deleted, and the customer is told.
- **Failed renewal:** the plan keeps working for `payment_grace_days` (7), counted from the first failure.
- **Cancelling** takes effect at the end of the paid time and can be undone until then.
- **Prices:** a new price applies to new subscribers. Existing subscribers keep the price they agreed to. Raising it for them is not built, and would need notice and consent.
- **Refunds** go through `refundInvoice` in `apps/web/src/lib/billing/admin.ts`, which issues a Stripe credit note. The invoice changes to refunded only when Stripe says so.
- **Needs a person:** a second payment for one account, or a payment for a deleted account, is cancelled at once and put in the support queue for a refund. Card disputes go there too.
- **Renewal reminders** come from `private.billing_maintenance()`, `renewal_reminder_days` (7) before each renewal. The tracker runs it every hour.

## Tests

`pnpm test:db` and `pnpm test:e2e` run the real Stripe library against `tests/billing/fake-stripe.ts`. That stand-in follows Stripe's documentation, but it is not Stripe, so nothing here has yet been tried against Stripe itself.

Check these in a Stripe sandbox before going live:

1. Subscribe with `4242 4242 4242 4242`. The plan starts, and the invoice shows "Tax invoice", the legal name, the ABN and the GST.
2. Subscribe with a card that needs approval (`4000 0025 0000 3155`).
3. Upgrade, and compare the charge with the amount shown. Then attach `4000 0000 0000 0341` and upgrade again: the old plan stays.
4. Move to a cheaper plan and use a Stripe test clock to pass the renewal.
5. With a test clock, fail a renewal, then pay it from the subscription page.
6. Cancel, undo it, cancel again, and pass the end date.
7. Make a part refund and a full refund from the admin area.
8. Use a coupon with a time limit through its last discounted month.

## If something looks wrong

- Payments not reaching the site: look for rows in `payment_events` where `processed_at` is null, read `error`, fix the cause, then resend the event from the Stripe Dashboard.
- One customer looks wrong: `resyncSubscription` copies their state from Stripe again.
- A leaked key: roll it in Stripe, update Vercel, redeploy. Do the same for the webhook secret.
- GST registration changed: the admin form runs `syncGstSetting`, which updates every running subscription. If it reports a failure, save the form again. Invoices already issued do not change.
