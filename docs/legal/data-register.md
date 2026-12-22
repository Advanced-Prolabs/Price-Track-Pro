# Data, retention and supplier register

Draft for legal review. This describes what the code does at commit `635e352`. Update it, and the privacy policy, whenever a table, supplier or region changes.

## Personal information and how long it stays

| What | Where | Removed when | Gap |
|---|---|---|---|
| Email, password hash, sessions with IP address and browser, two-step factors | Supabase `auth` | Account deleted | Auth audit logs are kept separately. Check their setting. |
| Name, time zone, mobile number | `profiles` | Account deleted | No clean-up of inactive accounts |
| Verification codes (hashed) | `phone_verifications` | Daily job, 1 day after expiry | A failed SMS keeps the number and expired code in `notification_deliveries` |
| Products tracked, rules, alerts | `monitored_products`, `monitored_listings`, `monitoring_rules`, `alerts` | Account or item deleted | Alerts have no age limit |
| Notifications and delivery records | `notification_events`, `notification_deliveries` | Account deleted | No age limit |
| Links being previewed | `url_previews` | Daily job, 7 days | A link may hold personal details. Only common ones are stripped. |
| Accepted versions and consents | `terms_acceptances`, `privacy_consents` | Account deleted | Contract evidence is lost. Legal question 6. |
| Trial record with coded email | `trial_records` | Never. The account link is removed. | Needs an end date |
| Support messages | `support_requests` | Never. The account link is removed. | Free text can still identify the person |
| Wrong-match reports | `product_match_reviews` | Never. The account link is removed. | Same |
| Invoices | `invoices` | Never. The account link is removed. | Fine for 5 years; set an end date. Without the link, finding a former customer's invoice needs the payment provider. |
| Payment events | `payment_events` | Never. The account link is removed. | Billing branch keeps only the provider's reference |
| Subscription agreement: wording, price, time | `billing_agreements` (billing branch) | Never. The name is removed. | Needs an end date. With invoices, it can still be matched to a person through Stripe, so treat it as personal information. |
| Staff action log | `administrator_audit_logs` | Never. It cannot be changed. | Can include account number and old values. Do not write contact details to it. |
| Security events | `security_events` | Never | Needs an end date |
| Use counters, which can include a mobile number | `private.rate_limits` | Daily job, 2 days | None |
| Failed-page diagnostics (mostly not personal) | `extraction_diagnostics` | Daily job, 30 days | None |

Shared price records (`products`, `product_listings`, `price_observations`, `price_history_aggregates`) hold no customer number. They stay after an account is deleted.

### Suggested end dates, for the owner and lawyer to confirm

| Record | Suggestion |
|---|---|
| Inactive accounts with no paid plan | Warn after 24 months, delete 30 days later |
| Notifications, deliveries and alerts | 13 months |
| Coded trial email | 24 months after the trial ends |
| Support messages and match reports | 24 months after closing. When an account is deleted, remove the text of closed ones. |
| Security events | 24 months |
| Invoices, payment events and subscription agreements | 7 years, which covers tax and company records |
| Staff action log | 7 years |

## Suppliers and overseas handling

None of these agreements has been confirmed as signed. A supplier may be used with real customers only after its data agreement is accepted and recorded here.

| Supplier | Personal information | Where | Basis and action |
|---|---|---|---|
| Supabase | All customer records | Project is in Sydney. The company and support staff may be elsewhere. | Accept the data agreement. Free plan has no automatic backups; Pro keeps 7 days ([pricing](https://supabase.com/pricing.md)). Use Pro for launch. |
| Vercel | Web requests, IP address, page data in transit | **New projects run in Washington, D.C. unless changed** ([Vercel](https://vercel.com/docs/functions/configuring-functions/region.md)) | Set the function region to Sydney (`syd1`). Accept the data agreement. |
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
- **Result:** acceptable once the agreements are accepted and the website region is set. Approved by {{name}} on {{date}}.
