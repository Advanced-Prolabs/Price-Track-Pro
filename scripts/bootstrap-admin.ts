/**
 * Makes one registered customer the owner (super_admin).
 *   OWNER_EMAIL=... DATABASE_URL=... pnpm admin:bootstrap
 * The person first creates an account on the website and confirms the address, so no password is
 * ever created, shown or stored here. The role does nothing until they turn on two-step sign-in.
 */
import pg from "pg";

const need = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`${k} is required`); return v; };
const email = need("OWNER_EMAIL").trim().toLowerCase(), url = need("DATABASE_URL"), local = /127\.0\.0\.1|localhost/.test(url);
const db = new pg.Client({ connectionString: url, ssl: local ? undefined : process.env.DATABASE_CA ? { ca: process.env.DATABASE_CA } : { rejectUnauthorized: process.env.DATABASE_SSL_VERIFY !== "false" } });
await db.connect();
try {
  await db.query("begin");
  await db.query(`select pg_advisory_xact_lock(hashtext('owner_bootstrap'))`);
  const owners = (await db.query(`select u.email from user_roles r join auth.users u on u.id = r.user_id where r.role_code = 'super_admin'`)).rows;
  if (owners.some((o) => o.email === email)) console.log("That person is already the owner.");
  else if (owners.length) throw new Error("There is already an owner. They can add administrators from the admin area.");
  else {
    const user = (await db.query(`select id, email_confirmed_at from auth.users where email = $1`, [email])).rows[0];
    if (!user?.email_confirmed_at) throw new Error("No confirmed account has that address. Create one on the website first.");
    await db.query(`insert into user_roles (user_id, role_code) values ($1, 'super_admin')`, [user.id]);
    await db.query(`insert into administrator_audit_logs (action, target_type, target_id, after, reason) values ('role.grant', 'user', $1, '{"role":"super_admin"}', 'First owner, set by the bootstrap script')`, [user.id]);
    console.log("Owner role given. Next: turn on two-step sign-in in Account settings, then open /admin.");
  }
  await db.query("commit");
} catch (e) { await db.query("rollback"); console.error((e as Error).message); process.exitCode = 1; } finally { await db.end(); }
