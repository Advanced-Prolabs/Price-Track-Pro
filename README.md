# Price Track Pro

Tracks product prices at Australian online stores, keeps their history, and tells customers when a price goes up or down.

A price is recorded as confirmed only when separate parts of the page agree. When a page can't be read, or a store doesn't allow it, the app says so and never guesses.

## Parts

| Folder | What it is | Runs on |
|---|---|---|
| `apps/web` | Website (Next.js) | Vercel, Sydney |
| `apps/worker` | Tracker: schedule, price checks, alerts, email and SMS | Render |
| `apps/extractor` | Opens store pages. Has no database access. | Render, private |
| `packages/engine` | Reads a price from a page and decides how far to trust it | Library |
| `supabase` | Database, access rules and business rules | Supabase, Sydney |

More detail: [architecture](docs/ARCHITECTURE.md), [requirements and status](docs/REQUIREMENTS.md), [deployment](docs/runbooks/deployment.md), [recovery](docs/runbooks/recovery.md).

## Run it on your computer

You need Node 22, pnpm 10 and Docker.

```bash
pnpm install
node scripts/our-database.mjs start # local Supabase; prints the keys
cp .env.example apps/web/.env.local # fill in the website block
pnpm dev:web
```

`pnpm test:e2e` starts everything, with two made-up shops in place of real stores.

The local database and GitHub's checks load only the files named in `supabase/our-migrations.txt`. Add each new database file to that list. The repository also holds files for the analyst's app, which has its own database. They are left out, so the checks say nothing about them. `pnpm db:start` and `pnpm db:reset` load every file, so don't use them here.

## Checks

```bash
pnpm typecheck
pnpm test       # engine, extractor, website
pnpm test:db    # database rules and tracker; needs the local database above
pnpm test:e2e   # full journeys in a browser; needs the local database above
pnpm measure:store https://www.store.com.au/product/a https://www.store.com.au/product/b
                # reads real pages politely and reports what it found; check the store's terms first
```
