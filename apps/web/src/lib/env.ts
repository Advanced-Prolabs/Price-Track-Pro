export const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
export const SUPABASE_KEY = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? "";
/** The site's own address. On Vercel previews it falls back to the deployment's address. */
export const APP_URL = (process.env.NEXT_PUBLIC_APP_URL ?? (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : "http://localhost:3000")).replace(/\/$/, "");
/** Shown to customers only when the tracker has an SMS provider. */
export const SMS_ENABLED = process.env.NEXT_PUBLIC_SMS_ENABLED === "true";
