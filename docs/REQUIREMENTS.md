# Requirements and status

Follows the owner's Master Implementation Directive of 22 December 2026 (project message `cmsg_01SMFDAZhUYJtyMtoGCXnX5BMCzUbyCvzKEF4Ngq19hPTw`), which is the authority if this summary differs.

**Tested** means automated tests cover it with made-up shops, a local database and a local mailbox. No real store has been read yet.

| Area | Status | Notes |
|---|---|---|
| Price engine: several signals, confidence, statuses, unusual changes held | Tested | Accuracy on real stores is unknown |
| Store adapters: JB Hi-Fi, The Good Guys, Harvey Norman, Bing Lee, Appliances Online | Written, not validated | Written from general knowledge of the sites |
| robots.txt, refusals, CAPTCHA detection, honest identity | Tested | |
| Protection from links to internal systems | Tested | |
| Products, variants and matching across stores | Tested | |
| Shared history and statistics (7 to 365 days) | Tested | |
| Alerts: up, down, percent, new low, back in stock, cheapest, discount | Tested | |
| Queue: one check per page, retries, dead jobs, recovery | Tested | No load test |
| Email alerts | Tested locally | Needs an email provider |
| SMS alerts and phone verification | Tested with a stand-in | Needs Twilio |
| Accounts: verification, reset, two-step sign-in, export, deletion | Tested | |
| 30-day trial, reminders, no automatic charge | Tested | |
| Plans and limits | Tested | Prices are suggestions |
| Opting out without signing in, end dates for old records | Tested | Periods need the lawyer's view |
| Dashboard, comparisons, history, notifications, support | Tested | |
| Payments, invoices, refunds, coupons | In progress elsewhere | Tables are ready |
| Admin control centre | In progress elsewhere | Roles and audit log are ready |
| Terms, privacy and compliance drafts | In progress elsewhere | Needs an Australian-qualified lawyer |
| Hosting files and automatic checks | Written | Images not built yet, not deployed |
| Staging and production | Not started | Needs hosting accounts |
| Error tracking, load tests, accessibility audit | Not started | |
| OCR, AI help, price entry by a person | Not started | |
