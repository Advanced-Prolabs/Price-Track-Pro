# Price Track Pro price checker in Docker: every step

This folder runs the two programs that do the work behind the website, on one computer with Docker:

| Container | What it does | Gets the database address? |
|---|---|---|
| `reader` | Opens store pages in a real browser (Chromium). Refuses home-network addresses. | No, never |
| `tracker` | Schedules checks, runs the price analyst, sends alerts. | Yes, kept in a Docker volume |

The **website** (Vercel) and this checker never talk to each other directly. They meet in the **database** (Supabase). The website writes what customers follow; the checker reads it, looks at the pages, and writes prices back. The analyst's results go back through the website's own receiver, `<website>/api/webhooks/prices/<connection id>`, signed with that connection's key.

```
 customer -> Website (Vercel) <--------------------------+
                  |                                       | signed price message (analyst)
                  v                                       |
            Database (Supabase) <---- tracker (Docker) ---+---> reader (Docker) ---> store pages
```

Nothing has to be opened on your router. Both containers only call out.

## 0. What you need

- Docker Desktop (Windows/macOS) or Docker Engine with the compose plugin (Linux). About 1 GB of disk and 2 GB of memory for the reader.
- The Supabase **Session pooler** address and the database password for the project.
- The website's public address (the default is `https://price-track-pro-web.vercel.app`; change `APP_URL` in `app/docker/compose.yaml` if yours differs).

## 1. Prepare the database (once)

The analyst needs the two newest database files. In the Supabase SQL Editor, run, in this order, the files from the repository's `supabase/migrations` folder that your project has not run yet. For the analyst these are the last three:

1. `20261225001000_supplier_event_types.sql`
2. `20261225002000_price_requests.sql`
3. `20261225003000_analyst_setting.sql`

(Everything older must already be there. The checker tells you when something is missing.)

## 2. Start it

**Windows:** double-click `Start price checker.cmd`.
**macOS / Linux:** run `./start.sh` in this folder.

The first start downloads about 1 GB and can take 10 minutes. It then asks once for the database address and password, saves them inside a Docker volume, and starts both containers. It also makes two random secrets inside the volume: the reader's bearer token and the analyst's task secret. You never type either.

When it works, the last line says `Running. Paste a product link at <website>`.

## 3. Check that it is healthy

```bash
docker compose -f app/docker/compose.yaml ps          # both services "healthy"
docker compose -f app/docker/compose.yaml logs tracker | grep -E "tracker ready|analyst"
docker compose -f app/docker/compose.yaml logs reader  | grep -E "extractor ready|task endpoint ready"
```

Expected: `tracker ready`, `extractor ready`, and `task endpoint ready` (port 8082). In the website's admin area the tracker also shows as working.

Only one tracker runs against a database at a time. If you also have one on Render, this one waits and takes over by itself a minute after the other stops.

## 4. Turn on automatic price research (optional, off by default)

The ordinary checks work as soon as the checker is running. The analyst is a second path and does nothing until you switch it on:

1. In the website's admin area, open **Price suppliers** and add a connection (name, the basis on which its prices may be used, the stores it covers). Copy the key shown once. Set it **Live** when you are happy with the test results.
2. In **System settings**, set `analyst_enabled` to `true`.
3. Within a few seconds the tracker queues the pages customers follow at those stores, the reader looks at them, and each result is delivered through the connection above. Watch **Price suppliers > recent messages**.

A store that is restricted or blocked is never visited, whatever is queued.

## 5. Everyday commands

| Do this | Command |
|---|---|
| Stop | `Stop price checker.cmd`, or `docker compose -f app/docker/compose.yaml down` |
| Watch | `Show activity.cmd`, or `docker compose -f app/docker/compose.yaml logs -f --tail 50` |
| Update | Replace the `app` folder with a newer one and start again. The saved address is kept. |
| Forget the saved database address | `docker volume rm ptp-checker_database` |
| Email/SMS alerts | Put an `alerts.env` file next to the start file (see the Read me) and start again. |

## 6. If something goes wrong

| What you see | What it means / what to do |
|---|---|
| `Supabase didn't accept that password` | Wrong password. A newly reset one can take a minute. |
| `Couldn't reach the database` | No internet, or the address is not the **Session pooler** one (contains `pooler.supabase.com:5432`). |
| `the ninth database file hasn't been run yet` | Run the missing migration files from step 1. |
| Tracker log: `analyst reader unreachable` | The reader is not up yet, or `EXTRACTOR_TASK_SECRET_FILE` differs between the two containers. Run `docker compose ... down`, then start again. |
| Tracker log: `reader_unauthorised` | The task secret differs between tracker and reader. Remove the `ptp-checker_token` volume and start again. |
| Reader exits with `the browser cannot start` | The host blocks Chromium's sandbox. Docker Desktop is fine. On Ubuntu run `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`. |
| Analyst never runs | Check `analyst_enabled` is `true`, that a **live** connection covers the store, and that the store is not restricted. |
| A price arrives as `noted:...` | The message was understood but not recorded (for example the page showed no price). That is correct behaviour. |

## 7. Security notes

- The reader has no database address and no payment keys, drops all capabilities, runs Playwright's seccomp profile, and refuses private, loopback and cloud-metadata addresses.
- The reader's task port (8082) is not published to your network. It is reachable only by the tracker, over Docker's private network, and only with a valid signature.
- Secrets live in Docker volumes, never in the folder or in an image.

## 8. Running the database tests yourself

```bash
pnpm install
pnpm test:analyst      # starts its own temporary PostgreSQL, applies every migration, runs 15 proofs including a real browser
pnpm test:db           # the older suite; needs `pnpm db:start` (Supabase in Docker)
```

`pnpm test:analyst` needs only PostgreSQL's programs (`apt-get install postgresql`, or set `PG_BIN`) and Chromium (`pnpm --filter @ptp/web exec playwright install chromium`). To use a server you already have, set `ANALYST_ADMIN_DATABASE_URL=postgres://user:pass@host:5432/postgres`; a temporary database is created and dropped.
