export type Currency = "AUD" | "USD" | "NZD" | "GBP" | "EUR" | "CAD" | "SGD" | "JPY" | "CNY" | "HKD";

export type StockStatus = "in_stock" | "out_of_stock" | "preorder" | "backorder" | "limited" | "unknown";

/** What a number on a product page actually means. Only `current` and `sale` can become a price. */
export type PriceKind =
  | "current"
  | "sale"
  | "original"
  | "member"
  | "coupon"
  | "instalment"
  | "subscription"
  | "delivery"
  | "bundle"
  | "range"
  | "saving"
  | "used"
  | "related"
  | "unknown";

/** Independent places a price can be read from. Two reads from one source are one signal. */
export type SignalSource =
  | "api"
  | "json_ld"
  | "microdata"
  | "meta"
  | "embedded"
  | "network"
  | "adapter"
  | "dom"
  | "rendered"
  | "human";

export type ExtractionMethod = "api" | "static" | "browser" | "human";

export interface PriceCandidate {
  amountCents: number;
  currency: Currency | null;
  kind: PriceKind;
  source: SignalSource;
  /** Where it was found, for diagnostics. Never page HTML. */
  evidence: string;
  variantKey?: string | null;
  seller?: string | null;
  /** True when the adapter selector behind it has been checked against the live retailer. */
  validated?: boolean;
}

export interface ProductIdentity {
  name: string | null;
  brand: string | null;
  model: string | null;
  mpn: string | null;
  sku: string | null;
  gtins: string[];
  colour: string | null;
  size: string | null;
  category: string | null;
  imageUrl: string | null;
}

export interface VariantOption {
  key: string;
  label: string;
  amountCents: number | null;
  stock: StockStatus;
}

export type ObservationStatus =
  | "confirmed"
  | "probable"
  | "unverified"
  | "extraction_failed"
  | "blocked"
  | "product_unavailable"
  | "price_changed_unexpectedly";

export type FailureReason =
  | "robots_disallowed"
  | "policy_restricted"
  | "access_denied"
  | "challenge"
  | "login_required"
  | "rate_limited"
  | "not_found"
  | "not_a_product_page"
  | "no_price"
  | "ambiguous_price"
  | "variant_not_found"
  | "variant_required"
  | "timeout"
  | "network_error"
  | "server_error"
  | "unsafe_url"
  | "too_large"
  | "browser_crash"
  /** The address did not lead to a page: a dead name, a redirect loop, a broken certificate. */
  | "navigation_failed"
  /** The page opened, but its own scripts never drew the product. */
  | "render_failed"
  /** A cookie notice covers the page and could not be answered. */
  | "consent_required"
  | "unsupported_content";

export interface PageSnapshot {
  url: string;
  finalUrl: string;
  status: number;
  headers: Record<string, string>;
  html: string;
  /** JSON responses the page itself requested while it was rendered. */
  networkJson: { url: string; body: unknown }[];
  /** Price-like elements measured in the rendered page. Empty for a static fetch. */
  rendered: RenderedPrice[];
  method: ExtractionMethod;
}

export interface RenderedPrice {
  text: string;
  context: string;
  fontSize: number;
  top: number;
  struck: boolean;
  nearHeading: boolean;
}

export interface ConfidenceBreakdown {
  score: number;
  signals: { source: SignalSource; points: number }[];
  agreement: number;
  penalties: { reason: string; points: number }[];
}

export interface ExtractionResult {
  status: ObservationStatus;
  reason: FailureReason | null;
  method: ExtractionMethod | null;
  adapterId: string;
  adapterVersion: string;
  url: string;
  finalUrl: string;
  product: ProductIdentity;
  variants: VariantOption[];
  variantKey: string | null;
  amountCents: number | null;
  currency: Currency | null;
  originalCents: number | null;
  discountPct: number | null;
  memberCents: number | null;
  deliveryCents: number | null;
  seller: string | null;
  stock: StockStatus;
  confidence: ConfidenceBreakdown;
  candidates: PriceCandidate[];
  notes: string[];
  /** How many of the store's saved price locations were looked for and found. */
  selectors: { tried: number; matched: number };
  durationMs: number;
}
