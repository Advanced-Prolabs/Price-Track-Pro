# Architecture

```
customer ─ website (Vercel) ─ Supabase (accounts, data, rules, job queue)
                                   │
                              tracker (Render) ─ email and SMS providers
                                   │ private network, bearer token
                              extractor (Render) ─ filtering proxy ─ stores
```

## Decisions

**Rules live in the database.** Trials, plan limits, ownership and roles are enforced by Postgres functions, triggers and row-level security. A customer who calls the API directly meets the same rules as on the website.

**The extractor holds no secrets.** It opens pages we don't control, so it gets no database or payment keys and refuses to start if they are present. All its traffic, Chromium included, leaves through one proxy. The proxy resolves each name, refuses non-public addresses, and connects to the exact address it checked.

**Postgres is the queue.** `claim_job` takes one job at a time and keeps to each store's concurrency and delay. A unique index allows one live check per page, however many customers track it. Redis can wait until volume calls for it.

**A price needs agreement.** Signals fall into groups: structured data, a store adapter, visible text, embedded or network data. Confirmed needs a score of at least 60 from at least two groups. A sudden large change is held until a second reading agrees. Probable, unverified and failed readings never enter price history.

**Exact variants stay apart.** Listings share a product only through a barcode or an exact brand and model. Sizes and colours are separate products in one family. Unsure matches go to review.

**Stores can say no.** The extractor names itself honestly, follows robots.txt, and does not solve CAPTCHAs, rotate proxies or sign in. A refusal is recorded and pauses every check of that store for a day. An administrator can switch to reviewed stores only.

**Alerts fire once.** A rule fires on a confirmed price, then waits until the price moves away and back. Each message has a unique key. An SMS whose outcome is unknown is not repeated.

## Security

- Two-step sign-in is enforced by the API itself (`private.check_request`) as well as by pages. Anyone who has turned it on must finish it. Administrators choose whether to use it, unless the owner requires it for all (`admin_requires_mfa`).
- Pages use a per-request script nonce and can't be framed.
- Changes by administrators are written to a log that can't be edited or deleted.
- Staff can send a reset link or require a new password or two-step sign-in. The owner can also set a password, when adding a person or later. It is stored only as a hash and never logged, and the person is asked to replace it unless the owner turns that off. A forced new password or two-step set-up is enforced by the pages, not by the API.
- The `owner` plan has no limits and belongs to anyone with the super administrator role, and to accounts an administrator exempts from needing a plan. It can't be sold, granted or edited. Store rules and spacing between requests still apply.
- `app_logs` strips email addresses, long numbers, query strings and keys before saving, keeps at most 100 rows a minute, and clears after 90 days.

## Limits today

- One database claims jobs, so throughput is bounded by `max_concurrent_jobs` and store delays. It has not been load tested.
- OCR, AI help and entry of a price by a person are not built.
