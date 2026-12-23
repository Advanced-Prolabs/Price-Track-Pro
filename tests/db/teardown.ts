import { db } from "./helpers";

/** Test data uses names of real stores. Nothing may be due afterwards, so a tracker started later on this database never visits a made-up page. */
export default () => async () => {
  await db.query(`update monitored_products set status = 'paused'`); await db.query(`delete from monitoring_jobs where status in ('queued', 'running')`); await db.query(`update product_listings set next_check_at = null`); await db.end();
};
