import { createHmac, randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A small stand-in for Stripe, for tests only. The real Stripe library talks to it over HTTP, so our own code runs unchanged.
 * It copies the parts of Stripe's documented behaviour that billing relies on. It is not proof that Stripe itself agrees:
 * docs/billing.md lists what to try in a real Stripe sandbox before taking money.
 */
type Obj = Record<string, any>;
const now = () => Math.floor(Date.now() / 1000), rid = (p: string) => `${p}_${randomBytes(9).toString("hex")}`;
const DAY = 86_400, length = (interval: string) => (interval === "year" ? 365 : 30) * DAY;
class Refusal extends Error { constructor(readonly status: number, readonly code: string, message = code) { super(message); } }

/** Turns a[b][0][c]=v into nested objects. */
function form(body: string): Obj {
  const out: Obj = {};
  for (const [k, v] of new URLSearchParams(body)) {
    const path = [k.split("[")[0]!, ...[...k.matchAll(/\[([^\]]*)\]/g)].map((m) => m[1]!)];
    let at = out;
    path.forEach((p, i) => { if (i === path.length - 1) at[p] = v; else at = at[p] ??= /^\d+$/.test(path[i + 1]!) ? [] : {}; });
  }
  return out;
}

export class FakeStripe {
  readonly t: Record<string, Map<string, Obj>> = {};
  private replies = new Map<string, string>();
  private server!: http.Server;
  url = "";
  webhookUrl: string | null = null;
  readonly calls: string[] = [];
  /** What the customer's bank does with the next charges. */
  bank: "approve" | "decline" = "approve";
  /** Set to make every request fail, as in an outage. */
  down = false;
  constructor(readonly secret: string) {}
  table(n: string) { return (this.t[n] ??= new Map()); }
  private put(n: string, o: Obj) { this.table(n).set(o.id, o); return o; }
  private get(n: string, id: string) { const o = this.table(n).get(id); if (!o) throw new Refusal(404, "resource_missing", `No such ${n}: ${id}`); return o; }
  private list(rows: Obj[]) { return { object: "list", url: "/", has_more: false, data: rows }; }

  sign(body: string, at = now()) { return `t=${at},v1=${createHmac("sha256", this.secret).update(`${at}.${body}`).digest("hex")}`; }
  event(type: string, object: Obj) { return JSON.stringify({ id: rid("evt"), object: "event", type, created: now(), livemode: false, data: { object } }); }
  /** Delivers an event and returns the site's status code. */
  async send(type: string, object: Obj, body = this.event(type, object)) {
    if (!this.webhookUrl) return 0;
    return (await fetch(this.webhookUrl, { method: "POST", headers: { "stripe-signature": this.sign(body), "content-type": "application/json" }, body }).catch(() => ({ status: 0 }))).status;
  }

  private bill(sub: Obj, cents: number, reason: string, paid: boolean) {
    const total = Math.max(0, cents), pi = this.put("payment_intents", { id: rid("pi"), object: "payment_intent", latest_charge: null });
    const inv = this.put("invoices", { id: rid("in"), object: "invoice", number: `PTP-${1000 + this.table("invoices").size}`, currency: "aud", total, amount_due: total, status: paid ? "paid" : "open", billing_reason: reason, created: now(),
      total_taxes: sub.default_tax_rates.length ? [{ amount: Math.round(total / 11), tax_behavior: "inclusive" }] : [], status_transitions: { finalized_at: now(), paid_at: paid ? now() : null, voided_at: null }, parent: { type: "subscription_details", subscription_details: { subscription: sub.id, metadata: { ...sub.metadata } } }, pi: pi.id });
    inv.hosted_invoice_url = `${this.url}/pay/${inv.id}`;
    if (paid) pi.latest_charge = this.put("charges", { id: rid("ch"), object: "charge", amount: total, amount_refunded: 0, payment_intent: pi.id }).id;
    sub.latest_invoice = inv.id;
    return inv;
  }
  private price(sub: Obj) { return this.get("prices", sub.items.data[0].price.id); }
  private due(sub: Obj) { const c = sub.coupon ? this.table("coupons").get(sub.coupon) : null, p = this.price(sub).unit_amount; return !c ? p : c.percent_off ? Math.round(p * (100 - c.percent_off) / 100) : Math.max(0, p - c.amount_off); }

  /** The customer presses Pay on the hosted page. */
  async pay(sessionId: string) {
    const s = this.get("sessions", sessionId); if (s.status !== "open") throw new Refusal(400, "session_closed");
    const price = this.get("prices", s.line.price), sub = this.put("subscriptions", { id: rid("sub"), object: "subscription", customer: s.customer, status: "active", metadata: s.sub_metadata, cancel_at_period_end: false, cancel_at: null, canceled_at: null, schedule: null, pending_update: null, default_tax_rates: s.tax, coupon: s.coupon,
      created: now(), items: this.list([{ id: rid("si"), price, quantity: 1, current_period_start: now(), current_period_end: now() + length(price.recurring.interval) }]) });
    const inv = this.bill(sub, this.due(sub), "subscription_create", true);
    Object.assign(s, { status: "complete", subscription: sub.id });
    // Out of order on purpose. Stripe does not promise an order.
    await this.send("invoice.paid", inv); await this.send("checkout.session.completed", s); await this.send("customer.subscription.created", sub);
    return { sub, inv, session: s };
  }
  /** Moves a subscription to its next period and charges for it. */
  async renew(ref: string) {
    const sub = this.get("subscriptions", ref), item = sub.items.data[0];
    if (sub.cancel_at_period_end) { Object.assign(sub, { status: "canceled", ended_at: now() }); await this.send("customer.subscription.deleted", sub); return null; }
    const sched = sub.schedule ? this.get("schedules", sub.schedule) : null, next = sched?.phases[1];
    if (next) { sub.default_tax_rates = next.default_tax_rates || []; item.price = this.get("prices", next.items[0].price); sched!.status = "released"; sub.schedule = null; }
    item.current_period_start = item.current_period_end; item.current_period_end += length(item.price.recurring.interval);
    const ok = this.bank === "approve", inv = this.bill(sub, this.due(sub), "subscription_cycle", ok); sub.status = ok ? "active" : "past_due";
    await this.send("customer.subscription.updated", sub); await this.send(ok ? "invoice.paid" : "invoice.payment_failed", inv);
    return inv;
  }
  /** The customer pays an open invoice on its hosted page. */
  async settle(invoiceId: string) {
    const inv = this.get("invoices", invoiceId), sub = this.get("subscriptions", inv.parent.subscription_details.subscription);
    Object.assign(inv, { status: "paid" }); inv.status_transitions.paid_at = now(); this.get("payment_intents", inv.pi).latest_charge = this.put("charges", { id: rid("ch"), object: "charge", amount: inv.total, amount_refunded: 0, payment_intent: inv.pi }).id;
    if (sub.pending_update) { sub.items.data[0].price = this.get("prices", sub.pending_update.price); sub.pending_update = null; }
    sub.status = "active"; await this.send("invoice.paid", inv); await this.send("customer.subscription.updated", sub);
  }
  private prorated(sub: Obj, price: string, at: number) { const i = sub.items.data[0], left = (i.current_period_end - at) / (i.current_period_end - i.current_period_start); return Math.round((this.get("prices", price).unit_amount - i.price.unit_amount) * left); }

  private handle(method: string, path: string, q: Obj, f: Obj): Obj {
    const [, , a, b, c] = path.split("/"), key = `${method} ${a}`;
    if (a === "balance") return { object: "balance", livemode: false };
    if (a === "customers") { if (b) { const x = this.get("customers", b); return Object.assign(x, f); } return this.put("customers", { id: rid("cus"), object: "customer", ...f }); }
    if (a === "products") {
      if (b) return Object.assign(this.get("products", b), f);
      if (this.table("products").has(f.id)) throw new Refusal(400, "resource_already_exists");
      return this.put("products", { object: "product", ...f });
    }
    if (a === "prices") {
      if (method === "GET" && b) return this.get("prices", b);
      if (method === "GET") return this.list([...this.table("prices").values()].filter((p) => p.lookup_key === q.lookup_keys?.[0]));
      if ([...this.table("prices").values()].some((p) => p.lookup_key === f.lookup_key)) throw new Refusal(400, "resource_already_exists");
      return this.put("prices", { id: rid("price"), object: "price", active: true, ...f, unit_amount: Number(f.unit_amount) });
    }
    if (a === "tax_rates") return method === "GET" ? this.list([...this.table("tax_rates").values()]) : this.put("tax_rates", { id: rid("txr"), object: "tax_rate", active: true, ...f });
    if (a === "coupons") return method === "GET" ? this.get("coupons", b!) : this.put("coupons", { object: "coupon", ...f, ...(f.percent_off ? { percent_off: Number(f.percent_off) } : { amount_off: Number(f.amount_off) }) });
    if (a === "checkout") {
      if (method === "GET" && c) return this.get("sessions", c);
      if (method === "GET") return this.list([...this.table("sessions").values()].filter((s) => s.customer === q.customer && s.status === q.status));
      if (c) { const s = this.get("sessions", c); if (s.status !== "open") throw new Refusal(400, "session_closed"); return Object.assign(s, { status: "expired" }); }
      if (f.payment_method_types) throw new Refusal(400, "parameter_unknown", "payment_method_types was removed from this API version");
      this.get("customers", f.customer); this.get("prices", f.line_items[0].price); const id = rid("cs_test"), coupon = f.discounts?.[0]?.coupon ?? null; if (coupon) this.get("coupons", coupon);
      return this.put("sessions", { id, object: "checkout.session", status: "open", customer: f.customer, client_reference_id: f.client_reference_id, subscription: null, line: f.line_items[0], sub_metadata: f.subscription_data.metadata, tax: f.subscription_data.default_tax_rates ?? [], coupon, message: f.custom_text?.submit?.message, success_url: f.success_url, cancel_url: f.cancel_url, url: `${this.url}/pay/${id}` });
    }
    if (a === "subscriptions") {
      if (method === "GET" && !b) return this.list([...this.table("subscriptions").values()].filter((s) => s.customer === q.customer));
      const s = this.get("subscriptions", b!), show = (x: Obj) => { const e: string[] = [...(q.expand ?? []), ...(f.expand ?? [])]; return { ...x, ...(e.includes("schedule") && x.schedule ? { schedule: this.get("schedules", x.schedule) } : {}), ...(e.includes("latest_invoice") && x.latest_invoice ? { latest_invoice: this.get("invoices", x.latest_invoice) } : {}) }; };
      if (method === "GET") return show(s);
      if (method === "DELETE") { Object.assign(s, { status: "canceled", canceled_at: now(), ended_at: now() }); void this.send("customer.subscription.deleted", s); return s; }
      if (f.default_tax_rates !== undefined) s.default_tax_rates = f.default_tax_rates || [];
      if (f.cancel_at_period_end !== undefined) { if (s.schedule) throw new Refusal(400, "subscription_managed_by_schedule"); s.cancel_at_period_end = f.cancel_at_period_end === "true"; s.canceled_at = s.cancel_at_period_end ? now() : null; s.cancel_at = s.cancel_at_period_end ? s.items.data[0].current_period_end : null; }
      if (f.items) {
        if (s.schedule) throw new Refusal(400, "subscription_managed_by_schedule");
        const cents = this.prorated(s, f.items[0].price, Number(f.proration_date)), ok = this.bank === "approve"; this.bill(s, cents, "subscription_update", ok);
        if (ok) s.items.data[0].price = this.get("prices", f.items[0].price); else s.pending_update = { price: f.items[0].price, expires_at: now() + 23 * 3600 };
      }
      void this.send("customer.subscription.updated", s);
      return show(s);
    }
    if (a === "subscription_schedules") {
      if (!b) { const s = this.get("subscriptions", f.from_subscription), i = s.items.data[0]; const x = this.put("schedules", { id: rid("sub_sched"), object: "subscription_schedule", status: "active", subscription: s.id, phases: [{ start_date: i.current_period_start, end_date: i.current_period_end, items: [{ price: i.price.id, quantity: 1 }], default_tax_rates: s.default_tax_rates, discounts: s.coupon ? [{ coupon: s.coupon, discount: null }] : [] }] }); s.schedule = x.id; return x; }
      const x = this.get("schedules", b);
      if (c === "release") { x.status = "released"; this.get("subscriptions", x.subscription).schedule = null; return x; }
      const [p0, p1] = f.phases; if (Number(p0.start_date) !== x.phases[0].start_date) throw new Refusal(400, "invalid_start_date");
      this.get("subscriptions", x.subscription).default_tax_rates = p0.default_tax_rates || []; x.phases = [{ discounts: [], ...p0, start_date: Number(p0.start_date), end_date: Number(p0.end_date) }, { discounts: [], ...p1, start_date: Number(p0.end_date), end_date: p1.duration ? Number(p0.end_date) + length(p1.duration.interval) : Number(p1.end_date) }]; return x;
    }
    if (a === "invoices") return b === "create_preview" ? { object: "invoice", amount_due: Math.max(0, this.prorated(this.get("subscriptions", f.subscription), f.subscription_details.items[0].price, Number(f.subscription_details.proration_date))) } : this.get("invoices", b!);
    if (a === "invoice_payments") return this.list([...this.table("invoices").values()].filter((i) => (q.invoice ? i.id === q.invoice : i.pi === q.payment.payment_intent) && (!q.status || i.status === q.status)).map((i) => { const pi = this.get("payment_intents", i.pi); return { id: `inpay_${i.id}`, object: "invoice_payment", invoice: i.id, status: i.status, payment: { type: "payment_intent", payment_intent: q.expand ? { ...pi, latest_charge: pi.latest_charge ? this.get("charges", pi.latest_charge) : null } : pi.id } }; }));
    if (a === "credit_notes") {
      const inv = this.get("invoices", f.invoice), ch = this.get("charges", this.get("payment_intents", inv.pi).latest_charge), n = Number(f.refund_amount); if (ch.amount_refunded + n > ch.amount) throw new Refusal(400, "amount_too_large");
      ch.amount_refunded += n; void this.send("charge.refunded", ch); return this.put("credit_notes", { id: rid("cn"), object: "credit_note", invoice: inv.id, amount: Number(f.amount) });
    }
    if (a === "billing_portal") return b === "configurations" ? (method === "GET" ? this.list([...this.table("portal").values()]) : this.put("portal", { id: rid("bpc"), ...f })) : { id: rid("bps"), url: `${this.url}/portal?back=${encodeURIComponent(f.return_url)}` };
    throw new Refusal(404, "unknown_endpoint", key);
  }

  async start(port = 0) {
    this.server = http.createServer(async (req, res) => {
      let body = ""; for await (const x of req) body += x;
      const u = new URL(req.url!, "http://x"), m = req.method!, json = (s: number, o: Obj) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(o)); }, html = (s: string) => { res.writeHead(200, { "content-type": "text/html" }); res.end(`<!doctype html><title>Test payment page</title><h1>Test payment page</h1>${s}`); }, go = (to: string) => { res.writeHead(303, { location: to }); res.end(); };
      try {
        const [, area, id] = u.pathname.split("/");
        if (area === "health") return json(200, { ok: true });
        if (area === "pay" && id) {
          const s = this.table("sessions").get(id);
          if (m === "GET") return html(s ? `<p>${s.message}</p><form method="post"><button>Pay</button></form><a href="${s.cancel_url}">Go back</a>` : `<form method="post"><button>Pay invoice</button></form>`);
          if (s) { await this.pay(id); return go(s.success_url.replace("{CHECKOUT_SESSION_ID}", id)); }
          await this.settle(id); return go(this.webhookUrl!.replace("/api/webhooks/stripe", "/subscription"));
        }
        if (area === "portal") return html(`<a href="${u.searchParams.get("back")}">Go back</a>`);
        if (area === "test") { const v = u.searchParams; if (id === "bank") this.bank = v.get("does") as "approve"; if (id === "renew") await this.renew(v.get("sub")!); return json(200, { ok: true }); }
        if (this.down) throw new Refusal(503, "api_down");
        if (req.headers.authorization !== "Bearer sk_test_fake") throw new Refusal(401, "bad_key");
        const idem = req.headers["idempotency-key"] as string | undefined; if (idem && m === "POST" && this.replies.has(idem)) return json(200, JSON.parse(this.replies.get(idem)!));
        this.calls.push(`${m} ${u.pathname}`);
        const out = this.handle(m, u.pathname, form(u.search.slice(1)), form(body));
        // Automatic retries of the library carry a key of its own, so only our keys are remembered.
        if (idem && !idem.startsWith("stripe-node-retry")) this.replies.set(idem, JSON.stringify(out));
        json(200, out);
      } catch (e) { const r = e instanceof Refusal ? e : new Refusal(500, "fake_broke", String((e as Error).stack)); json(r.status, { error: { type: "invalid_request_error", code: r.code, message: r.message } }); }
    }).listen(port, "127.0.0.1");
    await new Promise((r) => this.server.once("listening", r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }
  stop() { this.server.closeAllConnections(); return new Promise((r) => this.server.close(r)); }
}
