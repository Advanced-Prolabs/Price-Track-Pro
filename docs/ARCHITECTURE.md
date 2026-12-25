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

**Stores can say no.** The extractor names itself honestly, follows robots.txt, and does not solve CAPTCHAs, rotate proxies or sign in. A refusal is recorded and pauses every check of that store for its own `cooldown_hours` (24 by default), doubled each time it refuses again. An administrator can switch to reviewed stores only. A product there says that it can't be tracked.

**Customer capture was removed.** For one day, customers could send a page from their own browser at a store that refuses us. The extension, pages, functions and admin section are gone. Prices recorded that way stay as listings with an `owner_id`: private to that customer, never checked, left out of everything shared, and shown as a product that can't be tracked. `browser_maintenance` still deletes page copies and capture records on their dates.

**Store rules are learned, tested, then approved by a person.** After the first confirmed price at a store, one more visit suggests a configuration: price element, structured data paths, how long to wait. The tracker tests it on other products, and against known prices where there are any. A suggestion that ever contradicts a known price fails. A passing one waits for an administrator, who can also go back to an earlier version. Prices sent by customers are never used. Rules that aren't approved yet are used only in tests, and never write history.

**One way to read a price, two ways to open the browser.** The automatic browser has no window. The visible one runs on a virtual screen inside the extractor, for a person settling an unclear price. Both use the same readiness checks, signals, confidence and history. The website never talks to the extractor: steps and pictures pass through Postgres, and the tracker relays them. There is one visible browser at a time.

**The visible browser can look, not act.** It can scroll, click, go back and point at a price. It can't type, sign in, buy or open another site, and it closes when a store asks for a human check. It follows robots.txt and the store's spacing.

**Any product link can be tracked.** One paste is one step: `track_link` queues a first look, and `private.follow_link` adds the page to the customer's list whatever that look finds. `monitoring_state` is the only source for what customers read: monitoring, verification pending, unavailable, gone, failing or late. A page counts as monitored only after a confirmed price. A store's own crawl delay and limit still win, one check serves every customer, and an unchanged price is stored every six hours.

**No fixed interval.** The next check is the longest of three times: what the customer's plan allows, what the store allows, and what our capacity allows. A store nobody has reviewed is checked once an hour at most; an administrator can change that for each store, with a reason. Above 80% of capacity every wait doubles, and above 100% it is four times as long. A store's crawl delay and `Retry-After` always win.

**Each store can have its own browser settings.** `AdapterConfig.browser` holds the window size, language, time zone and whether the window is visible. Both kinds of window use the same extraction. There is no setting for another name, and an unknown one is refused.

**One tracker works at a time.** A visible browser session lives in one price reader, so a second tracker waits, wherever it runs. The heartbeat row is a lease that runs out by itself when a computer sleeps or goes offline.

**The cheapest permitted source that is right.** `planSources` orders the store's feed, page data, public product data and the browser. A cheap source is trusted for 24 hours after it agreed with the browser, and set aside for seven days after a disagreement. Success, time, confidence and cost are counted for each source and store. Feeds and data providers are set up in the admin area with a written reason why we may use them. Their keys are tracker settings named `SOURCE_<NAME>`, never database values.

**An outside price supplier sends; it is never fetched.** Under Browser intelligence, Price suppliers, an administrator makes a connection: an address, a key shown once, the stores it covers and a written reason why its prices may be used. The supplier signs each message with HMAC-SHA256, and `supplier_event` checks the signature inside Postgres, so the website holds no extra secret. An accepted price becomes an entry in that store's feed (`data_sources.supplier_id`), which the tracker reads like any other feed, with the same checks on its size. The supplier sees only the public links at its own stores, never a customer. New connections start in test mode, where nothing is recorded. `scripts/price-feed/price-feed.mjs` tries a connection.

**A supplier's staff are asked when we can't get a price.** An administrator enters an address on the connection. After a scheduled check finds no price, `private.ask_suppliers` sends the product there, signed with the same key, and again after each later check that finds none. Where we don't visit the store, it asks at the store's own time between checks. Postgres sends it through `pg_net`, so the tracker needs no update. A connection is either entered by staff or automated, chosen once. Staff read the page in an ordinary browser, and each price carries their reference and the time they saw it. A message that a program wrote is refused there. An automated tool gets no products from a store that refuses automated checks, unless a person has recorded the store's permission by setting its access to Allowed.

**Every failure has a type and a plan.** `failure.ts` has 16 types. Technical ones are retried after growing waits, with another permitted method where one exists. A refusal, sign-in, human check or robots rule stops visits at once, raises a task and tells administrators. It is never retried under another name or address. A person can then record a price they saw, with where and when, which never switches visits back on.

**The browser behaves, but doesn't pretend.** It scrolls, moves the mouse, opens details and accepts an ordinary cookie notice so that lazy pages load. A store's cookies stay in memory for a day at most, never for a customer. It always sends our own bot name.

**Stores that change are noticed.** Page structure is stored as a fingerprint. Repeated failures at a store that used to work raise a task, start a new study of its pages and leave the old rules in place until a new version is approved.

**A page can be looked at from the inside.** A diagnosis (`/v1/diagnose`, job kind `diagnose`) is one ordinary visit with a recorder beside it: console, requests, timing, browser settings, and where the product sits in the page's own GET answers. `visit.ts` in the engine cleans everything first, so no cookie, header, parameter value or answer is stored. A refusal ends it and leaves only the refusal. Nothing is requested a second time. What it finds can become a proposed store version, which is tested and approved like any other. In a data path, `*` is the entry of a list that is this page's product.

**Differences are explained, not disguised.** A person can put their own browser's settings and a HAR file beside our visit. The file is read in their browser and only a cleaned list is sent. Language, time zone and window size can be set for each store. Our name and the sign that we are automated are shown as differences that never change.

**Rules in use are tested again.** After each new release, after a change of `RULES_VERSION`, and every week, the approved version of each store is replayed on its saved pages. No store is visited. A wrong reading raises a task, and the rules stay in use until a person decides.

**The same model is followed where it may be read.** When a followed store refuses us, `elsewhere.ts` looks for the exact model number at stores that allow our checks. It uses pages we already know, then the page lists (sitemaps) that those stores publish in robots.txt, read once a week with the store's spacing. A page that shows the model in its address is opened once, as an ordinary visit, and `isSameModel` refuses other endings, parts, used goods and bundles. Up to three stores are added to the customer's product, marked `auto`, within their plan. The price is always named as that store's own. A store that the customer removes isn't added again. It needs no account or key. The schedule queues each round as a job of the kind `elsewhere` (`private.queue_elsewhere`), only while somebody needs it and only for a tracker whose heartbeat lists that ability (`turn.ts`).

**A store that can't be read can also be searched.** This part is optional and off without a key. When a store refuses, is restricted or can't be read, the tracker runs a `research` job: it asks Google's Agent Search, an official service over Google's own index, about that one store. `research.ts` in the engine decides by fixed rules, without AI, so it can't invent a price. It wants the exact model, refuses parts, used goods, other variants and other stores' prices, and names every way to fail. The result is saved in `price_observations` with the channel `search`, the status `probable`, the query, the address and every candidate. It never becomes `current_cents`, never enters the daily history, and always reads as not verified at the store. `research_hours`, `research_monthly_requests`, `research_daily_runs` and the two confidence limits are system settings. Each question is a row in `search_requests`: the audit record, the cache and the count.

**The search service can be replaced.** `SearchProvider` has two methods. We don't read Google's result pages, a chat website, or a store's page through a cache, because those get round a refusal. A paid service with AI can be added there later.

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

- One database claims jobs, so throughput is bounded by `max_concurrent_jobs` and store delays. It has not been load tested.
- Looking elsewhere needs a model number in the link or name, and in the other store's address. It can't help with a store's own products, unbranded goods, or products that only refusing stores sell.
- Price search covers only the stores listed in the Google data store. It sees no Google Shopping prices, many results show no price, and a result can be days old.
- OCR and AI help are not built. The place for AI is to suggest a configuration, which would go through the same tests and approval.
- Reading a real page takes about 6 to 7 seconds of browser time and 1.2 MB (Appliances Online). Visits that need no browser are far cheaper.
