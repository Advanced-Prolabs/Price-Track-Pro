# Architecture

```
customer ─ website (Vercel) ─ Supabase (accounts, data, rules, job queue)
                                   │
     tracker (Render, or Docker on one computer) ─ email and SMS providers
                                   │ private network, bearer token
                              extractor (same place) ─ filtering proxy ─ stores
```

## Decisions

**Rules live in the database.** Trials, plan limits, ownership and roles are enforced by Postgres functions, triggers and row-level security. A customer who calls the API directly meets the same rules as on the website.

**The extractor holds no secrets.** It opens pages we don't control, so it gets no database or payment keys and refuses to start if they are present. All its traffic, Chromium included, leaves through one proxy. The proxy resolves each name, refuses non-public addresses, and connects to the exact address it checked.

**Postgres is the queue.** `claim_job` takes one job at a time and keeps to each store's concurrency and delay. A unique index allows one live check per page, however many customers track it. Redis can wait until volume calls for it.

**A price needs agreement.** Signals fall into groups: structured data, a store adapter, visible text, embedded or network data. Confirmed needs a score of at least 60 from at least two groups. A sudden large change is held until a second reading agrees. Probable, unverified and failed readings never enter price history.

**Exact variants stay apart.** Listings share a product only through a barcode or an exact brand and model. Sizes and colours are separate products in one family. Unsure matches go to review.

**Stores can say no.** The extractor names itself honestly, follows robots.txt, and does not solve CAPTCHAs, rotate proxies or sign in. A refusal is recorded and pauses every check of that store for its own `cooldown_hours` (24 by default), doubled each time it refuses again. An administrator can switch to reviewed stores only.

**Store rules are learned, tested, then approved by a person.** After the first confirmed price at a store, one more visit suggests a configuration: price element, structured data paths, how long to wait. The tracker tests it on other products, and against known prices where there are any. A suggestion that ever contradicts a known price fails. A passing one waits for an administrator, who can also go back to an earlier version. Prices sent by customers are never used. Rules that aren't approved yet are used only in tests, and never write history.

**One way to read a price, two ways to open the browser.** The automatic browser has no window. The visible one runs on a virtual screen inside the extractor, for a person settling an unclear price. Both use the same readiness checks, signals, confidence and history. The website never talks to the extractor: steps and pictures pass through Postgres, and the tracker relays them. There is one visible browser at a time.

**The visible browser can look, not act.** It can scroll, click, go back and point at a price. It can't type, sign in, buy or open another site, and it closes when a store asks for a human check. It follows robots.txt and the store's spacing.

**Any product link can be tracked.** One paste is one step: `track_link` queues a first look, and `private.follow_link` adds the page to the customer's list whatever that look finds. `monitoring_state` is the only source for what customers read: monitoring, verification pending, unavailable, gone, failing or late. A page counts as monitored only after a confirmed price. A store's own crawl delay and limit still win, one check serves every customer, and an unchanged price is stored every six hours.

**No fixed interval.** The next check is the longest of three times: what the customer's plan allows, what the store allows, and what our capacity allows. A store nobody has reviewed is checked once an hour at most; an administrator can change that for each store, with a reason. Above 80% of capacity every wait doubles, and above 100% it is four times as long. A store's crawl delay and `Retry-After` always win.

**Each store can have its own browser settings.** `AdapterConfig.browser` holds the window size, language, time zone and whether the window is visible. Both kinds of window use the same extraction. There is no setting for another name, and an unknown one is refused.

**One tracker works at a time.** A visible browser session lives in one price reader, so a second tracker waits, wherever it runs. The heartbeat row is a lease that runs out by itself when a computer sleeps or goes offline.

**The cheapest permitted source that is right.** `planSources` orders the store's feed, page data, public product data and the browser. A cheap source is trusted for 24 hours after it agreed with the browser, and set aside for seven days after a disagreement. Success, time, confidence and cost are counted for each source and store. Feeds and data providers are set up in the admin area with a written reason why we may use them. Their keys are tracker settings named `SOURCE_<NAME>`, never database values.

**Every failure has a type and a plan.** `failure.ts` has 16 types. Technical ones are retried after growing waits, with another permitted method where one exists. A refusal, sign-in, human check or robots rule stops visits at once, raises a task and tells administrators. It is never retried under another name or address. A person can then record a price they saw, with where and when, which never switches visits back on.

**The browser behaves, but doesn't pretend.** It scrolls, moves the mouse, opens details and accepts an ordinary cookie notice so that lazy pages load. A store's cookies stay in memory for a day at most, never for a customer. It always sends our own bot name.

**Stores that change are noticed.** Page structure is stored as a fingerprint. Repeated failures at a store that used to work raise a task, start a new study of its pages and leave the old rules in place until a new version is approved.

**A page can be looked at from the inside.** A diagnosis (`/v1/diagnose`, job kind `diagnose`) is one ordinary visit with a recorder beside it: console, requests, timing, browser settings, and where the product sits in the page's own GET answers. `visit.ts` in the engine cleans everything first, so no cookie, header, parameter value or answer is stored. A refusal ends it and leaves only the refusal. Nothing is requested a second time. What it finds can become a proposed store version, which is tested and approved like any other. In a data path, `*` is the entry of a list that is this page's product.

**Differences are explained, not disguised.** A person can put their own browser's settings and a HAR file beside our visit. The file is read in their browser and only a cleaned list is sent. Language, time zone and window size can be set for each store. Our name and the sign that we are automated are shown as differences that never change.

**Rules in use are tested again.** After each new release, after a change of `RULES_VERSION`, and every week, the approved version of each store is replayed on its saved pages. No store is visited. A wrong reading raises a task, and the rules stay in use until a person decides.

**A store that refuses can still be followed by the customer.** An MV3 extension (`apps/extension`) reads the one page that a customer has open, after they press Capture Product. It has `activeTab`, `scripting`, `storage`, `alarms` and our own site. It has no standing right to a store unless the customer allows that one store. The page loads once more so that its own GET answers can be heard. `cleanCapture` in the engine removes personal parts in the browser, again on the website and again in the tracker. `/api/capture` accepts only our extension's origin with a signed-in session and an agreement on record.

**The customer does the browsing, always.** With its own agreement (`capture_on_visit`) and Chrome's permission for that one store, the extension also records a price when the customer opens the page of a product they captured before. It compares addresses with a list kept in the browser, reads what is on the screen, and sends it only when the price is certain, at most every six hours. It never opens, reloads or schedules a store's page, in a hidden tab or otherwise: an unattended visit from a customer's browser would be a way around a store's refusal. Its one hourly request goes to our own website, for the number on the icon.

**A captured price belongs to one customer.** It is an ordinary listing with an `owner_id` and a key that starts with `~`, so history, rules and alerts work unchanged. It is never scheduled, never shown to others and left out of every shared list, statistic and comparison. A page without structured price data asks the customer "Is this the price?", and an amount that isn't on the page can't be typed in. `monitoring_state` says captured, due for a refresh or capture needed, and never that we monitor it.

**What captures teach is shared, and holds no values.** `capture_profiles` holds reading rules, used only after they agreed on three products. `capture_endpoints` holds where a store's own requests keep the price, as host, path pattern, parameter names and the shape of the answer. `private.eligibility` gives each one of five classes. Only `APPROVED_REUSABLE` can become a data source for the tracker. It needs an administrator, a written permission and a daily limit, and a request with a sign-in or session can never have it. A 401, 403 or 429 switches it off.

**Alerts fire once.** A rule fires on a confirmed price, then waits until the price moves away and back. Each message has a unique key. An SMS whose outcome is unknown is not repeated.

## Security

- Two-step sign-in is enforced by the API itself (`private.check_request`) as well as by pages. Anyone who has turned it on must finish it. Administrators choose whether to use it, unless the owner requires it for all (`admin_requires_mfa`).
- The owner can view the app as a customer without their password. `admin_view_as` records the start and the reason, and `private.check_request` then answers requests that carry the `x-view-as` header as that customer, in a read-only transaction. It lasts an hour, never works for administrators' accounts, and the website refuses every form and the data export meanwhile.
- Pages use a per-request script nonce and can't be framed.
- Changes by administrators are written to a log that can't be edited or deleted.
- Staff can send a reset link or require a new password or two-step sign-in. The owner can also set a password, when adding a person or later. It is stored only as a hash and never logged, and the person is asked to replace it unless the owner turns that off. A forced new password or two-step set-up is enforced by the pages, not by the API.
- The `owner` plan has no limits and belongs to anyone with the super administrator role, and to accounts an administrator exempts from needing a plan. It can't be sold, granted or edited. Store rules and spacing between requests still apply.
- `app_logs` strips email addresses, long numbers, query strings and keys before saving, keeps at most 100 rows a minute, and clears after 90 days.

- Every browser visit is thrown away. A store's own first-party cookies are kept in the extractor's memory for up to a day and are never written to disk or the database. No passwords or signed-in sessions are kept, for stores or for customers. Pictures of failed readings are deleted after 14 days, diagnoses with their pictures after 30, and those of a visible session an hour after it ends. Up to 10 page copies per store that a person has confirmed are kept, to test new rules against.
- Redirects are checked before the browser follows them, so a store page can't lead it to another site or an internal address.

## Limits today

- A capture may miss an answer that a page asks for in the first few milliseconds, before the extension's recorder is in place. The page's own text and data are always read.
- The browser doesn't tell the extension whether an answer depended on a cookie. Only sign-in headers and session parameters are noticed, so a person has to check a request in a private window before it is approved.

- One database claims jobs, so throughput is bounded by `max_concurrent_jobs` and store delays. It has not been load tested.
- OCR and AI help are not built. The place for AI is to suggest a configuration, which would go through the same tests and approval.
- Reading a real page takes about 6 to 7 seconds of browser time and 1.2 MB (Appliances Online). Visits that need no browser are far cheaper.
