# Recovery

Start with `/api/health` on the website, `/health` on the tracker, and the newest row in `worker_heartbeats`.

| What you see | Likely cause | What to do |
|---|---|---|
| "Price checks are not running right now" | Tracker or extractor is down | Restart it in Render. Jobs it held return to the queue within 3 minutes. |
| Previews wait forever | No tracker is claiming jobs | Check the tracker log for `claim failed`. It usually means `DATABASE_URL` or its certificate is wrong. |
| One store always fails | The page changed, or the store refused us | Look at `extraction_diagnostics`. If the page changed, fix the adapter. If the store refused, leave it paused and review its terms. |
| Many held prices | A big sale, or a bad adapter | Compare a few with the store. If they are wrong, switch the adapter off. |
| Emails not sent | Provider or domain problem | Look at `last_error` in `notification_deliveries`. After fixing it, set those rows to `pending`. |
| Everything needs to stop | | Set `monitoring_enabled` to `false`. For customers, set `maintenance_mode` to `true`. |

## Wrong prices got into history

1. Switch off the store's adapter.
2. Set the bad `price_observations` to `rejected`, with a reason.
3. Rebuild `price_history_aggregates` for those listings from the confirmed readings that remain.
4. Tell customers who received a wrong alert.

## Restore the database

1. Turn on maintenance mode and stop the tracker.
2. Restore the backup into a **new** Supabase project and check the newest `price_observations`.
3. Point the website and tracker to it, start the tracker, then turn maintenance mode off.

Anything after the backup is lost. Compare payments with Stripe and resend its events for the gap. Accounts deleted after the backup will come back, so delete them again.

## A leaked key

Rotate it at the provider, update Vercel or Render, redeploy, then review `security_events` and the provider's log. If personal information may have been seen, follow the breach plan in `docs/legal`.
