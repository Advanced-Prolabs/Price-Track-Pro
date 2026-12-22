import { exportCsv } from "../../_lib/export";
export const GET = (r: Request) => exportCsv(r, "admin_export_invoices", "invoices", ["number", "provider_invoice_id", "customer_id", "status", "currency", "total", "gst", "refunded", "issued_at", "paid_at"], (x) => ({ ...x, total: dollars(x.total_cents), gst: dollars(x.gst_cents), refunded: dollars(x.refunded_cents) }));
const dollars = (c: unknown) => (Number(c) / 100).toFixed(2);
