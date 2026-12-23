# Requirements and status

Follows the owner's Master Implementation Directive of 22 December 2026 (project message `cmsg_01SMFDAZhUYJtyMtoGCXnX5BMCzUbyCvzKEF4Ngq19hPTw`), which is the authority if this summary differs.

**Tested** means automated tests cover it with made-up shops, a local database and a local mailbox. Real stores were visited on 22 December 2026: see below.

| Area | Status | Notes |
|---|---|---|
| Price engine: several signals, confidence, statuses, unusual changes held | Tested | Real pages: The Good Guys 6 of 6 confirmed, JB Hi-Fi 0 of 6 |
| Store adapters: JB Hi-Fi, The Good Guys, Harvey Norman, Bing Lee, Appliances Online | Appliances Online and The Good Guys work. The other three are switched off | The Good Guys has also refused at times, see below |
| Browser intelligence: learned store rules, tests, approval, rollback, health | Tested | In the admin area under Browser intelligence |
| Capture by the customer at stores that refuse us: extension, agreement, private prices, refresh, alerts | Tested with made-up shops | First real capture at a store that refuses us: JB Hi-Fi, 23 December 2026, by the owner |
| Recording without a click when the customer opens a captured product, and prices due on the icon | Tested with made-up shops | Off until the customer agrees and allows the store. Silent or scheduled browsing is deliberately not built |
| Blocked Retailer Intelligence: requests, reading rules, five classes, approval | Tested | In the admin area. Nothing is approved for reuse |
| Tasks for a person, visible browser, price entry by a person | Tested | |
| Schedules by demand and activity, sale periods, daily browser limit, cost estimates | Tested | Cost is an estimate from the hosting price you enter |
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
| Payments, invoices, refunds, coupons | Tested with a stand-in | Needs Stripe. Never tried against Stripe itself |
| Admin control centre | Tested | Six roles, account access controls, logs, search and an audit log. The owner uses the app free, without a plan |
| Terms, privacy and compliance drafts | Written, not approved | Needs an Australian-qualified lawyer |
| Hosting files and automatic checks | Written | Images build and start here, not deployed |
| Staging and production | Production database installed | The website, tracker and reader need hosting accounts. No staging yet |
| Error log for the website and trackers | Tested | In the admin area. The website needs `SUPABASE_SECRET_KEY` to save errors. No alert when errors rise |
| Load tests, accessibility audit | Not started | |
| OCR, AI help | Not started | |

## Real store pages, 22 December 2026

Third round, late evening in Sydney, through the whole app on a developer machine: paste the link, first look, home screen, next check. Same product at both stores (De'Longhi ECAM45086T).

| Store | Result |
|---|---|
| The Good Guys | Confirmed $1,198 in 7 seconds. The page data alone agreed with the browser, so the check 5 minutes later took 2 seconds |
| Appliances Online | Confirmed $1,704 in 8 seconds. Needs the browser each time, so the check 5 minutes later took 8 seconds |

The Good Guys is open again after this. It may refuse again, and then visits stop by themselves. The full app has not run on hosted servers yet.

Second round, with the rebuilt reader (`pnpm measure:store`), one page about every 10 seconds, stopping at the first refusal:

| Store | Result |
|---|---|
| Appliances Online | 6 of 6 product pages confirmed. The suggested rules passed on 4 other products |
| The Good Guys | Refused: a Cloudflare challenge, even for robots.txt. It had allowed the first round |
| Harvey Norman | Refused: an Imperva challenge |
| Bing Lee | Refused: a DataDome CAPTCHA |
| JB Hi-Fi | Not visited. Its rules require signed requests |

Harvey Norman and Bing Lee are set to restricted. Asking them for permission or a product feed is the way to add them. No other store has been tried.

First round:

Twelve product pages, one request about every 7 seconds, with our own user agent and robots.txt obeyed.

- **The Good Guys:** 6 of 6 confirmed. Structured data and the visible text agreed. No person compared the prices with the site.
- **JB Hi-Fi:** 0 of 6 confirmed, all held as "ambiguous price". Shopify's page analytics (`meta.product`) give prices in cents and the engine read them as dollars. Fixed, with sample pages that copy that structure. The fix has not been tried on the live site.
- **JB Hi-Fi is switched off** (`retailer_access_policies.access = 'restricted'`). Its [rules for automated visitors](https://www.jbhifi.com.au/agents.md) require signed requests (Web Bot Auth). That needs our own domain, a published key and signing in the extractor. None of it is built.
