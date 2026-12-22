import { APP_URL } from "@/lib/env";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { validTwilio } from "@/lib/twilio";

export async function POST(req: Request) {
  const token = process.env.TWILIO_AUTH_TOKEN; if (!token) return new Response("SMS receipts are not set up", { status: 503 });
  const f = Object.fromEntries([...(await req.formData())].map(([k, v]) => [k, String(v)]));
  if (!validTwilio(token, req.headers.get("x-twilio-signature") ?? "", `${APP_URL}/api/webhooks/twilio`, f)) return new Response("bad signature", { status: 403 });
  if (!f.MessageStatus && f.From) {
    // A reply from a customer. Twilio also blocks the number itself; this keeps our own record and switch in step.
    const stop = f.OptOutType === "STOP" || /^\s*(stop|stopall|unsubscribe|cancel|end|quit|opt ?out)\b/i.test(f.Body ?? "");
    const { error } = stop ? await supabaseAdmin().rpc("sms_opt_out", { p_phone: f.From }) : { error: null };
    return new Response(error ? null : "<Response/>", { status: error ? 500 : 200, headers: { "content-type": "text/xml" } });
  }
  const status = f.MessageStatus, id = f.MessageSid; if (!id) return new Response("missing", { status: 400 });
  const db = supabaseAdmin().from("notification_deliveries");
  const r = status === "delivered" ? await db.update({ status: "delivered", delivered_at: new Date().toISOString() }).eq("provider_message_id", id)
    : status === "failed" || status === "undelivered" ? await db.update({ status: "failed", last_error: `carrier error ${f.ErrorCode ?? "unknown"}` }).eq("provider_message_id", id).neq("status", "delivered") : { error: null };
  return new Response(null, { status: r.error ? 500 : 204 });
}
