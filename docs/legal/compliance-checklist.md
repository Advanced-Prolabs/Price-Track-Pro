# Compliance checklist

Draft for legal review. Checked against the code at commit `56ea2b3` on 22 December 2026. Recheck before launch.

**Status:** **Done** = in the code and confirmed by reading it. **Drafted** = written, awaiting a lawyer. **Missing** = not in the code. **Owner** = a business decision or action.

## Must be finished before launch

| # | Item | Status | Who |
|---|---|---|---|
| 1 | A lawyer approves the terms, privacy policy and acceptable use rules | Drafted | Owner |
| 2 | **Replace the made-up business details** in admin Configuration: legal name, ABN, address, state, contact email and GST status | Placeholders until the owner does this. The legal pages highlight them. | Owner |
| 3 | Email alerts and trial reminders can be stopped without signing in | Done | |
| 4 | SMS alerts have an opt-out, and STOP replies are acted on | Done in code. Test it with the real sender. | Owner |
| 5 | Every message shows the business's legal name and contact details | Built. Send nothing to real customers until item 2 is done. | Owner |
| 6 | SMS sender name registered, or a normal number used | Owner | Owner |
| 7 | Terms of each launch store read and recorded; only acceptable stores switched on | Not started. Turn on `reviewed_stores_only` until this is done. It is off by default. | Owner |
| 8 | Supplier data agreements accepted (Supabase, Vercel, Render, Resend, Twilio, Stripe) | Owner | Owner |
| 9 | Website functions run in Sydney | Set in `vercel.json`. Confirm after deployment. | Hosting |
| 10 | Sign-up says 18 or over and gives a short privacy notice | Done. Add the business name when known. | App |
| 11 | Subscription facts shown beside the Subscribe button, and online cancellation | Done in code: `/subscription/confirm` and `/subscription`. Not yet tried with a real Stripe account. | Owner |
| 12 | GST registration decided; prices and invoices match it | Owner | Owner, Billing |
| 13 | Breach plan names filled in and practised | Drafted | Owner |
| 14 | Paid database plan with daily backups | Owner | Owner |

Do not open SMS until 4, 5 and 6 are done. Do not open payments until 11 and 12 are done.

## Privacy

| Item | Status | Evidence or gap |
|---|---|---|
| Collects only what is needed | Done | Name optional; phone only for SMS; no tracking or analytics code |
| Privacy policy matches the app | Drafted | `/legal/privacy`. Recheck when billing or admin is added. |
| Automated decisions described | Drafted | `/legal/privacy`, "Automatic decisions" |
| Shared prices do not reveal customers | Done | Shared tables have no customer number; database rules and `tests/db/security.test.ts` |
| Each customer sees only their own records | Done | Row-level security in migration `000400` |
| Encryption in transit | Done | HTTPS is enforced by header. Certificates come from the hosts. |
| Encryption at rest | Relies on Supabase | Confirm in its agreement |
| Staff access limited by role | Done | `private.has_permission` |
| Two-step sign-in for staff | Optional | Each administrator chooses. The owner can require it for all in Configuration (`admin_requires_mfa`). Consider requiring it before staff other than the owner get access |
| Passwords set by staff | Done | The customer is told by email and, unless staff turn it off, must choose a new one at the next sign-in. Keep that on. |
| Staff viewing a customer's account | Done, owner only | Read only, for up to an hour, with a reason in the staff log. The privacy policy says so. |
| Staff changes recorded and unchangeable | Done | Every admin change needs a reason and goes to a log that cannot be edited |
| Download my data | Done | `export_my_data`. Sign-in records and the coded email are given on request. |
| Correct my data | Partly | No self-service email change. Staff can change it from the customer's admin page. |
| Delete my account | Done | The text of support messages and match reports is cleared too |
| Retention periods | Partly | `private.apply_retention`. No end date for inactive accounts, invoices, payment events or the staff log. |
| Supplier register and overseas assessment | Drafted | [data-register.md](data-register.md) |
| Privacy request steps | Drafted | [privacy-requests.md](privacy-requests.md) |
| Breach plan | Drafted | [breach-response.md](breach-response.md) |
| Incident log | Done | `privacy_incidents`, in the admin legal page. Names of affected people must not go in it. |

## Terms and consent

| Item | Status | Evidence or gap |
|---|---|---|
| Must accept terms at sign-up | Done | `actions/auth.ts`, checked on the server |
| Version, time and method recorded | Done | `terms_acceptances` |
| Current version accepted before a trial | Done | `private.has_accepted` |
| Existing customers asked to accept a new version | Done | `legal_to_accept`, when `requires_reacceptance` is set |
| Acceptable use rules recorded separately at sign-up | Not needed | The terms include them. Lawyer to confirm. |
| Proof kept after account deletion | For the lawyer | It is deleted with the account |
| Acceptable use link in the footer | Done | |

## Messages

| Item | Status | Evidence or gap |
|---|---|---|
| Marketing separate and off by default | Done | `privacy_consents`. No marketing sending exists yet. |
| Alerts do not depend on marketing consent | Done | Separate settings |
| Consent date, method, channel and wording recorded | Done | `privacy_consents`. The wording comes from the form, so the server should set it. |
| Mobile number verified before SMS | Done | 6-digit code |
| Quiet hours and monthly SMS limit | Done | `apps/worker/src/record.ts` |
| Preference checked again just before sending | Done | `apps/worker/src/notify.ts` |

## Trial, billing and claims

| Item | Status | Evidence or gap |
|---|---|---|
| 30-day trial, dates shown, no card, no automatic charge | Done | `activate_trial`; welcome page |
| Reminders 7 days and 1 day before | Done | `private.daily_maintenance` |
| Price after the trial shown first | Done | Welcome and pricing pages |
| 30 days' notice of a price increase | Not needed yet | Billing says existing subscribers keep their agreed price. A notice must be built before raising it. |
| 30 days' notice of terms changes | Missing | The draft terms promise it |
| Failed payments | Done | The plan continues for 7 days and the email gives the date. No late fee. |
| Refunds | Done, by hand | Ending a plan does not refund automatically. Staff must refund unused time whenever the terms promise it. |
| End date set on a paid account | Watch | It stops the plan early but does not cancel or refund it. Do both by hand. |
| GST wording | Done | Off until GST registration is set in the business details, which needs real details first. Stripe prints its own copy of the name and ABN, so set both. |
| No card surcharge | Drafted | Terms promise it |
| Observation time and store shown with a price | Done | Emails include the time. SMS does not, though it links to the page. |
| Uncertain prices not shown as confirmed | Done | `lib/format.ts` and its tests |
| No unproven accuracy claims | Done | None found on the public pages |

## Store access

| Item | Status | Evidence or gap |
|---|---|---|
| Identifies itself | Done | `PriceTrackPro` with a contact page |
| Follows robots.txt | Done | Checked before each page and redirect, refreshed daily |
| Stops when refused; no CAPTCHA solving or disguise | Done | `packages/engine/src/access.ts` and `failure.ts`. Waits 24 hours by default, longer after each further refusal. At an unreviewed store, three in a row stop it until a person decides. The browser looks for a human check before it clicks or moves the pointer. |
| Store terms read | Missing | No store reviewed. Any link can be tracked, up to once an hour at an unreviewed store, unless `reviewed_stores_only` is on. |
| Cookie notices | For the lawyer | Accepted by the browser at the owner's request; cookies kept in memory for up to a day |
| Customer capture | For the lawyer | Built, with agreement first and each page sent by the customer. On by default (`capture_enabled`), and can be switched off in the admin area. See question 9 in the [assessment](assessment.md) before offering it to the public. |
| Feeds and data companies | None connected | A written reason is required for each. Add any new company to the supplier register first if it receives personal information. |
| Prices entered by staff | Done | Who, where and when are recorded, and only staff can read that |
| Hosting suppliers' own rules on scraping | Open | Supabase bans storing scraped data that breaks a store's terms or robots.txt, or has no explicit authorisation. Vercel bans scrapers, so none runs there. See section 7 of the [assessment](assessment.md). |
| Can switch a store off or slow it down | Done | Admin retailers page |
| Contact address for stores | Missing | `/bot` explains robots.txt but gives no email |
| Store images not shown | Done | Address stored, image not displayed |

## Dates to watch

| Date | What |
|---|---|
| Now to mid-2027 | Regulations on subscription information and reminder timing |
| 1 July 2027 | Unfair trading and subscription rules start |
| 10 December 2027 | Children's Online Privacy Code starts |
| No date yet | Second round of Privacy Act reform |
