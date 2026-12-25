# Data, retention and supplier register

Draft for legal review. This describes what the code does at commit `195f778`. Update it, and the privacy policy, whenever a table, supplier or region changes.

## Personal information and how long it stays

| What | Where | Removed when | Gap |
|---|---|---|---|
| Email, password hash, sessions with IP address and browser, two-step factors | Supabase `auth` | Account deleted | Auth audit logs are kept separately. Check their setting. |
| Name, time zone, mobile number | `profiles` | Account deleted | No clean-up of inactive accounts |
| Verification codes (hashed) | `phone_verifications` | Daily job, 1 day after expiry | None |
| Products tracked, rules, alerts | `monitored_products`, `monitored_listings`, `monitoring_rules`, `alerts` | Account or item deleted; alerts after 13 months | None |
| Notifications and delivery records | `notification_events`, `notification_deliveries` | Account deleted, or 13 months | None |
| Links being previewed | `url_previews` | Daily job, 7 days | A link may hold personal details. Only common ones are stripped. |
| Accepted versions and consents | `terms_acceptances`, `privacy_consents` | Account deleted | Contract evidence is lost. Legal question 6. |
| Trial record with coded email | `trial_records` | 24 months after the trial ends, once the account is gone | None |
| Support messages | `support_requests` | Text cleared with the account; closed ones after 24 months | An open one from a deleted account stays, without text |
| Wrong-match reports | `product_match_reviews` | Text cleared with the account; closed ones after 24 months | Same |
| Invoices | `invoices` | Never. The account link is removed. | Fine for 5 years; set an end date. Without the link, finding a former customer's invoice needs the payment provider. |
| Payment events | `payment_events` | Never. The account link is removed. | Billing branch keeps only the provider's reference |
| Subscription agreement: wording, price, time | `billing_agreements` (billing branch) | Never. The name is removed. | Needs an end date. With invoices, it can still be matched to a person through Stripe, so treat it as personal information. |
| Staff action log | `administrator_audit_logs` | Never. It cannot be changed. | Can include account number and old values. Do not write contact details to it. |
| Pages that customers captured in their own browser, cleaned (`captures.page`) | `captures` | Daily job, 7 days (`capture_page_days`). Capture was removed on 23 December 2026, so no new ones arrive. | The clean-up was automatic and can have missed a personal detail in ordinary text |
| Record of each past capture: person, store, time, result | `captures` | Daily job, 365 days (`capture_log_days`), or account deleted | None |
| Prices captured in the past | `product_listings` with an `owner_id`, and their `price_observations` and `price_history_aggregates` | Account deleted, or a daily job once the product is removed and 90 days have passed since the last capture | Visible to that customer, and to staff with `operations.read` |
| Security events | `security_events` | 24 months | None |
| Use counters, which can include a mobile number | `private.rate_limits` | Daily job, 2 days | None |
| Messages from outside price suppliers and our requests to them (links, prices and a staff reference, nothing about a customer) | `supplier_events`, `supplier_asks` | Daily job, 90 days | None |
| Failed-page diagnostics (mostly not personal) | `extraction_diagnostics` | Daily job, 30 days | None |

Shared price records (`products`, `product_listings`, `price_observations`, `price_history_aggregates`) hold no customer number, except for prices captured in the past, which belong to one customer. The shared ones stay after an account is deleted. `capture_profiles` and the tables beside it still hold how a store's pages are built, with no personal information. Nothing uses or deletes them.

### End dates still to be set, for the owner and lawyer to confirm

| Record | Suggestion |
|---|---|
| Inactive accounts with no paid plan | Warn after 24 months, delete 30 days later |
| Invoices, payment events and subscription agreements | 7 years, which covers tax and company records |
| Staff action log | 7 years |

## Suppliers and overseas handling

None of these agreements has been confirmed as signed. A supplier may be used with real customers only after its data agreement is accepted and recorded here.

| Supplier | Personal information | Where | Basis and action |
|---|---|---|---|
| Supabase | All customer records | Project is in Sydney. The company and support staff may be elsewhere. | Accept the data agreement. Free plan has no automatic backups; Pro keeps 7 days ([pricing](https://supabase.com/pricing.md)). Use Pro for launch. |
| Vercel | Web requests, IP address, page data in transit | Sydney, set in `apps/web/vercel.json`. Routing and delivery run worldwide ([Vercel](https://vercel.com/docs/functions/configuring-functions/region.md)). | Check the region after the first deployment. Accept the data agreement. |
| Render | Email, mobile number, alert content in transit | Singapore, set in `render.yaml` | Accept the data agreement |
| Resend | Email address, message content | United States, whatever sending region is chosen. Kept 30 days ([Resend](https://resend.com/security/gdpr)) | Accept the data agreement |
| Twilio | Mobile number, SMS text | United States by default ([Twilio regions](https://www.twilio.com/docs/global-infrastructure/understanding-twilio-regions.md)). Shown for 13 months, then kept until deleted ([Twilio](https://support.twilio.com/hc/en-us/articles/223181008-Twilio-SMS-message-and-traffic-storage)) | Accept the data agreement. Set the shortest retention and turn off archives. |
| Stripe | Billing contact and card details | To confirm in its agreement | Not in use yet. Billing branch sends email, account number, and agreement and coupon references. |

### Cross-border assessment (APP 8)

- **Risk level:** moderate to low. Contact details and shopping interests, with no sensitive information. Interests can still reveal private matters, such as a health product.
- **Recipients:** established providers with data agreements. Confirm that each covers sub-suppliers, breach notice, deletion and limits on use.
- **Already in place:** the main database is in Australia, and the service that opens store pages receives only a link and a variant, never an account.
- **To reduce it:** keep the website in Sydney, and keep names out of SMS and out of links.
- **Responsibility:** assume that we answer for an overseas supplier's mistakes. Countries are named in the privacy policy, as APP 1.4 requires.
- **Result:** acceptable once the agreements are accepted. Approved by {{name}} on {{date}}.
