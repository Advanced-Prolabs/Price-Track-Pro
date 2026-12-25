import type pg from "pg";
import nodemailer from "nodemailer";
import { describeAlert, money } from "./record";

export interface Message { to: string; subject: string; text: string; html: string; idempotencyKey: string; headers?: Record<string, string> }
export interface EmailProvider { name: string; send(m: Message): Promise<string | null> }
/** `replies` is false for a sender name, which customers cannot answer. */
export interface SmsProvider { name: string; replies?: boolean; send(m: { to: string; text: string }): Promise<string | null> }
/** `permanent` means trying again cannot help, such as a number that does not exist. */
export class SendError extends Error { constructor(msg: string, readonly permanent: boolean) { super(msg); } }

const post = async (url: string, init: RequestInit) => {
  const r = await fetch(url, { ...init, method: "POST", signal: AbortSignal.timeout(15_000) });
  const body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) throw new SendError(`HTTP ${r.status} ${String(body.message ?? "")}`.slice(0, 300), r.status >= 400 && r.status < 500 && r.status !== 429 && r.status !== 401 && r.status !== 403);
  return body;
};
export const resend = (key: string, from: string): EmailProvider => ({ name: "resend", send: async (m) =>
  String((await post("https://api.resend.com/emails", { headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "idempotency-key": m.idempotencyKey }, body: JSON.stringify({ from, to: [m.to], subject: m.subject, text: m.text, html: m.html, headers: m.headers }) })).id ?? "") || null });
export const smtp = (url: string, from: string): EmailProvider => { const t = nodemailer.createTransport(url); return { name: "smtp", send: async (m) => (await t.sendMail({ from, to: m.to, subject: m.subject, text: m.text, html: m.html, headers: m.headers, messageId: `<${m.idempotencyKey}@pricetrackpro>` })).messageId }; };
export const twilio = (sid: string, token: string, sender: string, callback?: string): SmsProvider => ({ name: "twilio", replies: /^(\+|MG)/.test(sender), send: async (m) => {
  const body = new URLSearchParams({ To: m.to, Body: m.text, ...(sender.startsWith("MG") ? { MessagingServiceSid: sender } : { From: sender }), ...(callback ? { StatusCallback: callback } : {}) });
  return String((await post(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, { headers: { authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}` }, body })).sid ?? "") || null;
} });

/** Real providers when their credentials exist. Without them the channel stays switched off. */
export function providersFromEnv(e: NodeJS.ProcessEnv): { email: EmailProvider | null; sms: SmsProvider | null } {
  const from = e.EMAIL_FROM ?? "";
  return {
    email: from && e.RESEND_API_KEY ? resend(e.RESEND_API_KEY, from) : from && e.SMTP_URL ? smtp(e.SMTP_URL, from) : null,
    sms: e.TWILIO_ACCOUNT_SID && e.TWILIO_AUTH_TOKEN && e.TWILIO_SENDER ? twilio(e.TWILIO_ACCOUNT_SID, e.TWILIO_AUTH_TOKEN, e.TWILIO_SENDER, e.APP_URL ? `${e.APP_URL}/api/webhooks/twilio` : undefined) : null,
  };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const when = (iso: string) => new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Sydney", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(new Date(iso));

export function render(template: string, d: Record<string, any>, app: string): { subject: string; lines: string[]; button?: [string, string]; sms: string } {
  if (template === "phone_code") return { subject: "", lines: [], sms: `${d.code} is your Price Track Pro code. It expires in 10 minutes. If you did not ask for it, ignore this message.` };
  if (template === "trial_ending") return { subject: `Your free trial ends ${when(d.ends_at)}`, lines: ["You will not be charged. If you want monitoring to continue, choose a plan before then."], button: ["See plans", `${app}/subscription`], sms: "" };
  if (template === "trial_ended") return { subject: "Your free trial has ended", lines: ["Monitoring is paused and nothing has been charged. Your products are saved if you choose a plan."], button: ["See plans", `${app}/subscription`], sms: "" };
  if (template === "price_alert") {
    const { title, body } = describeAlert(d as Parameters<typeof describeAlert>[0]);
    const link = `${app}/products/${d.monitored_product_id}`;
    const target = d.threshold_cents ? `Your target: ${money(d.threshold_cents)}.` : d.threshold_pct ? `Your alert: ${Number(d.threshold_pct)}% change.` : "";
    return { subject: title, lines: [body, target, `${d.searched ? "Found in search results" : "Checked and confirmed"} ${when(d.observed_at)}. The retailer may have changed the price since, so check it before you buy.`].filter(Boolean), button: ["View price history", link], sms: `${`Price Track Pro: ${title}. ${d.type === "back_in_stock" ? "" : body}`.trim().slice(0, 220)} ${link}` };
  }
  return { subject: String(d.title ?? "Price Track Pro"), lines: [String(d.body ?? "")], button: d.link ? ["Open Price Track Pro", `${app}${d.link}`] : undefined, sms: "" };
}

export interface Sender { business: string; contact: string }
/** Which switch a message obeys. Messages without one, such as receipts, are always sent. */
const switchFor = (template: string) => template === "price_alert" ? "email_alerts" : template.startsWith("trial_") ? "email_reminders" : null;

export function toEmail(template: string, d: Record<string, any>, app: string, unsubscribeToken?: string, from: Sender = { business: "", contact: "" }): { subject: string; text: string; html: string; headers?: Record<string, string> } {
  const r = render(template, d, app), kind = switchFor(template), stop = kind && unsubscribeToken ? `${app}/unsubscribe?t=${unsubscribeToken}&k=${kind}` : null;
  const foot = `Sent by ${[from.business || "Price Track Pro", from.contact].filter(Boolean).join(", ")}.`, stopText = kind === "email_alerts" ? "Stop price alert emails" : "Stop trial reminder emails";
  const text = [...r.lines, r.button ? `${r.button[0]}: ${r.button[1]}` : "", foot, stop ? `${stopText}: ${stop}` : "", `Account settings: ${app}/settings`].filter(Boolean).join("\n\n");
  const a = (href: string, t: string) => ` <a href="${esc(href)}" style="color:#5b6b79">${t}</a>`;
  const html = `<!doctype html><html lang="en"><body style="margin:0;background:#f4f6f8;font-family:Arial,sans-serif;color:#14202b"><div style="max-width:560px;margin:0 auto;padding:32px 20px"><div style="background:#fff;border-radius:10px;padding:28px"><h1 style="font-size:20px;margin:0 0 16px">${esc(r.subject)}</h1>${r.lines.map((l) => `<p style="font-size:15px;line-height:1.5;margin:0 0 14px">${esc(l)}</p>`).join("")}${r.button ? `<p style="margin:22px 0 0"><a href="${esc(r.button[1])}" style="background:#0b5d4e;color:#fff;text-decoration:none;padding:11px 18px;border-radius:7px;display:inline-block">${esc(r.button[0])}</a></p>` : ""}</div><p style="font-size:12px;line-height:1.6;color:#5b6b79;padding:16px 4px">${esc(foot)}${stop ? a(stop, stopText) : ""}${a(`${app}/settings`, "Account settings")}</p></div></body></html>`;
  return { subject: r.subject, text, html, ...(stop ? { headers: { "List-Unsubscribe": `<${app}/api/unsubscribe?t=${unsubscribeToken}&k=${kind}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } } : {}) };
}
export function toSms(template: string, d: Record<string, any>, app: string, unsubscribeToken: string, replies: boolean, from: Sender): string {
  const { sms } = render(template, d, app);
  if (template === "phone_code") return sms;
  // Added after the text is shortened, so the way out is never cut off.
  return `${sms}${from.business ? ` ${from.business}.` : ""} ${replies ? "Reply STOP to opt out" : `Opt out: ${app}/unsubscribe?t=${unsubscribeToken}&k=sms_alerts`}`;
}

export interface DispatchOptions { email: EmailProvider | null; sms: SmsProvider | null; appUrl: string; batch?: number }

/** Sends waiting messages. Each is claimed first, so two workers cannot send the same one. */
export async function dispatch(db: pg.Pool, o: DispatchOptions): Promise<number> {
  const channels = [...(o.email ? ["email"] : []), ...(o.sms ? ["sms"] : [])];
  if (!channels.length) return 0;
  // An SMS whose outcome is unknown is not repeated. Email carries an idempotency key, so it may be.
  await db.query(`update notification_deliveries set status = 'failed', last_error = 'delivery outcome unknown', data = case when template = 'phone_code' then '{}' else data end where channel = 'sms' and status = 'sending' and next_attempt_at < now()`);
  const about = Object.fromEntries((await db.query(`select key, value from system_settings where key in ('business_name', 'business_contact')`)).rows.map((x) => [x.key, String(x.value)]));
  const from: Sender = { business: about.business_name ?? "", contact: about.business_contact ?? "" };
  const { rows } = await db.query(
    `update notification_deliveries d set status = 'sending', attempts = attempts + 1, next_attempt_at = now() + interval '5 minutes' from (select id from notification_deliveries where status in ('pending', 'sending') and next_attempt_at <= now() and channel = any ($1) order by next_attempt_at for update skip locked limit $2) q
     where d.id = q.id returning d.*, (select email from auth.users u where u.id = d.user_id) as email, (select phone_e164 from profiles p where p.id = d.user_id and phone_verified_at is not null) as phone,
       (select to_jsonb(np) from notification_preferences np where np.user_id = d.user_id) as prefs,
       (select jsonb_build_object('title', e.title, 'body', e.body, 'link', e.link) from notification_events e where e.id = d.event_id) as event`, [channels, o.batch ?? 20]);
  await Promise.all(rows.map(async (d) => {
    const set = (sql: string, ...v: unknown[]) => db.query(`update notification_deliveries set ${sql} where id = $1`, [d.id, ...v]);
    const wanted = d.channel === "sms" ? (d.template === "price_alert" ? "sms_alerts" : null) : switchFor(d.template);
    // Preferences may have changed since the message was queued.
    if (wanted && !d.prefs?.[wanted]) return void (await set(`status = 'unsubscribed', last_error = 'switched off by customer'`));
    const to = d.channel === "email" ? d.email : d.template === "phone_code" ? d.data.to : d.phone;
    if (!to) return void (await set(`status = 'suppressed', last_error = 'no verified address'`));
    if (d.template === "phone_code" && Date.now() - d.created_at.getTime() > 600_000) return void (await set(`status = 'suppressed', last_error = 'code expired', data = '{}'`));
    try {
      const data = { ...d.event, ...d.data };
      const id = d.channel === "email" ? await o.email!.send({ to, ...toEmail(d.template, data, o.appUrl, d.prefs?.unsubscribe_token, from), idempotencyKey: d.id }) : await o.sms!.send({ to, text: toSms(d.template, data, o.appUrl, d.prefs?.unsubscribe_token, o.sms!.replies ?? true, from) });
      await set(`status = 'sent', sent_at = now(), provider = $2, provider_message_id = $3, last_error = null${d.template === "phone_code" ? ", data = '{}'" : ""}`, d.channel === "email" ? o.email!.name : o.sms!.name, id);
    } catch (e) {
      const dead = (e instanceof SendError && e.permanent) || d.attempts >= 5;
      await set(`status = $2, next_attempt_at = now() + make_interval(secs => $3), last_error = $4${dead && d.template === "phone_code" ? ", data = '{}'" : ""}`, dead ? "failed" : "pending", 30 * 4 ** (d.attempts - 1), (e as Error).message.slice(0, 300));
    }
  }));
  return rows.length;
}
