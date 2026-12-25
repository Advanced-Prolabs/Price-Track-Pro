# Deployment

Staging and production each get their own Supabase project, Vercel environment and Render services. Never point staging at the production database.

## 1. Supabase

1. `pnpm supabase link --project-ref <ref>`, then run each new file named in `supabase/our-migrations.txt` in the SQL Editor. Don't use `pnpm supabase db push`: it also installs the files of the analyst's app.
2. Authentication settings:
   - Site URL: the website address. Redirect URLs: `<website>/auth/confirm**`.
   - Confirm email on. Minimum password length 10. Leaked password check on (Pro plan).
   - Two-step sign-in with an authenticator app on. Phone sign-in off.
   - Email templates: copy `supabase/templates/confirmation.html` and `recovery.html` into the "Confirm signup" and "Reset password" templates. The default links work only in the browser that asked for them.
   - Custom SMTP. The built-in sender is only for testing.
3. Use the Pro plan for launch. The free plan pauses after a week without use and has no automatic backups.

## 2. Email and SMS

- Verify the sending domain with the email provider (SPF, DKIM, DMARC).
- Twilio: point the number's incoming message webhook and status callback to `<website>/api/webhooks/twilio`.
- Set `business_name` and `business_contact` in system settings. Every message shows them.

## 3. Render: extractor and tracker

Create a blueprint from `render.yaml`. It asks only for `DATABASE_URL`, which is the session pooler address from Supabase with the database password in it. Supabase's root certificate is built in. Change the two website addresses in `render.yaml` when the site gets its own domain. Add the email and SMS values by hand once those accounts exist.

After the first deploy, check that the extractor's log says `extractor ready` and the tracker's says `tracker ready`. The extractor tests its browser when it starts and stops with `the browser cannot start` if the host blocks Chromium's sandbox. Docker's default limits do block it, and we haven't yet confirmed how Render behaves. If Render refuses it, run the extractor on a small virtual machine or a host that gives each app its own (such as Fly.io), with Playwright's published seccomp profile. `CHROMIUM_SANDBOX=false` removes a layer of protection against hostile pages, so use it only on a machine that can reach nothing private.

## 4. Vercel: website

Root directory `apps/web`. Set the website block from `.env.example`. `SUPABASE_SECRET_KEY` is server-only, so never give it a `NEXT_PUBLIC_` name. The Hobby plan doesn't allow commercial use, so use Pro.

## 5. First owner

Register on the website, confirm the address, then run once:

```bash
OWNER_EMAIL=you@example.com DATABASE_URL=... pnpm admin:bootstrap
```

Then open `/admin`. We recommend turning on two-step sign-in under My sign-in there.

## 6. Before opening to the public

- [ ] A lawyer has approved the terms and privacy policy, and new versions are published
- [ ] Each store's terms have been reviewed, or `reviewed_stores_only` is on
- [ ] Each listed store has been checked against its live site
- [ ] A test purchase, refund and cancellation went through in Stripe test mode
- [ ] A backup was restored into a spare project

## Optional: price search for stores that refuse us

This is off and nothing else needs it. Google may ask for money up front: at sign-up it asked us for a $40 hold on the card, and it needs billing details even for free use. Without it, the app follows the same model at stores that allow our checks.

Google's [Agent Search](https://cloud.google.com/generative-ai-app-builder/pricing) gives 10,000 free website searches a month, then charges. The tracker stops at 9,000 (`research_monthly_requests`). Have someone read Google's service terms for storing results before opening to the public: we keep raw answers for 7 days and prices found for good.

1. Run the database file for `20261223004000_price_research.sql`.
2. In Google Cloud, make a project with billing on, and set a budget alert. Turn on the Discovery Engine API.
3. In AI Applications, create a data store of the kind "Website content". Leave advanced website indexing **off**. Add one address per store: `www.jbhifi.com.au/*`, `www.harveynorman.com.au/*`, `www.binglee.com.au/*`, `www.thegoodguys.com.au/*`, `www.myer.com.au/*`, `www.abcbullion.com/*`.
4. Create a search app for websites with Enterprise edition on and connect that data store.
5. Under APIs and services, Credentials, make an API key limited to the Discovery Engine API.
6. Give the tracker both settings, in `alerts.env` beside the Docker start file or in Render, and start it again. Its log then says `"search":"google"`.

```
SEARCH_GOOGLE_APP=projects/PROJECT/locations/global/collections/default_collection/engines/APP
SEARCH_GOOGLE_KEY=...
```

A new store needs its address added in step 3, or it finds nothing.

## Connecting an outside price supplier
Install the database file first, then the website. In the admin area open Browser intelligence, Price suppliers, and make the connection. Give the address and the key to the supplier by separate private routes: the key is shown once. They run `node scripts/price-feed/price-feed.mjs test`, `practice` and `products`. Set the connection live only after those work. Close stops it at once and for good. A replaced key keeps working for 24 hours for what they send. Requests we send are signed with the new key at once. For prices that people type in, choose Entered by staff, and enter their address under Where we ask. Never choose it for a tool that reads pages by itself. The written reason must be a right to use the prices: a supplier that copies pages from a store that refused us isn't a permitted source.

## Database files in the checks

GitHub's checks load only the files named in `supabase/our-migrations.txt`. Add each new database file to that list, or it won't be loaded. The repository also holds files for the analyst's app, which has its own database. They are left out, so the checks say nothing about them. Don't run them on the live database.

To test on your own computer, use `node scripts/our-database.mjs start`, or `reset` to begin again. `pnpm db:start` and `pnpm db:reset` load every file.

## Rolling back

Website: promote the previous deployment in Vercel. Services: roll back in Render. Database: migrations only move forward, so write a new one that undoes the change.

## Running the checker on your own computer
Until Render is set up, the same reader and tracker can run on a Windows computer with Microsoft Edge. Vercel's fair use rules exclude scrapers, and Supabase's acceptable use policy excludes scraping that goes against a store's terms or robots.txt or has no explicit authorisation, so neither hosts the reader. That Supabase rule also covers storing such data, so ask the stores for permission, or use their feeds, before opening to the public.

Build it with `node scripts/checker/build.mjs <folder> <path to a Windows node.exe>`, using a node.exe whose SHA-256 matches nodejs.org. The reader runs as its own process, listens on 127.0.0.1 only and never receives the database password. The address is saved in the person's Windows user folder; `"Start price checker.cmd" --forget` asks for it again. `--self-test` opens one page without a database. Don't run it against a test database that holds made-up product pages: it would visit them.

## Running everything in Docker on one computer
`docker/compose.yaml` runs what `render.yaml` describes, from the same two Dockerfiles, on a computer with Docker Desktop. Use this, the zip file above or Render. A second tracker waits, because only one works at a time: its heartbeat row is a lease of 45 seconds. A tracker that was asleep or offline stops claiming jobs before its lease can run out.

`node docker/build.mjs <folder>` makes the folder for Windows: start, stop and activity files, and the source that the images are built from. Nothing secret is in it. The start file builds the images, asks for the database address once, and starts both parts. They start again by themselves with Docker Desktop, unless they were stopped with the stop file.

- **Secrets:** the database address is in the volume `ptp-checker_database`, which only the tracker and the setup step mount. The reader shares a random token with the tracker and nothing else. `docker inspect` and the images show neither.
- **Browser sandbox:** `docker/seccomp.json` is Playwright's published profile for v1.63.0. Docker's default one blocks the sandbox. Don't switch the sandbox off to make it start.
- **Home network:** no ports are published, and the reader's address checks refuse private addresses, `host.docker.internal` included. `docker/check.mjs` checks this inside the container, and looks inside a hidden and a visible browser. It runs in Checks.
- **Email and SMS:** put the settings from `render.yaml`'s last comment in `alerts.env` beside the start file.
- **Not covered by Checks:** Docker Desktop itself. GitHub's Windows machines can't run Linux containers, so only the start file runs there, with a stand-in for Docker.
