import { lookup } from "node:dns/promises";
import ipaddr from "ipaddr.js";
import { ServiceError } from "../domain/types.js";

/**
 * Destination policy for every URL the service will open.
 *
 * Two classes of target are treated differently:
 *  - monitor URLs and callback URLs are validated statically (scheme, host,
 *    credentials, allow/deny lists) and then resolved before navigation.
 *  - every redirect hop is re-validated, because a public URL can redirect to
 *    a private address (the classic SSRF bypass).
 */

export interface NetworkPolicy {
  allowlist: string[];
  denylist: string[];
  allowPrivate: boolean;
  allowLocalhost: boolean;
  allowInsecure: boolean;
  maxRedirects: number;
  blockedCidrs: string[];
}

export interface ResolvedHost {
  address: string;
  family: 4 | 6;
}

export interface DnsResolver {
  resolve(hostname: string): Promise<ResolvedHost[]>;
}

/** Default resolver: the operating system resolver, returning every address. */
export const systemResolver: DnsResolver = {
  async resolve(hostname: string): Promise<ResolvedHost[]> {
    const records = await lookup(hostname, { all: true, verbatim: true });
    return records.map((record) => ({ address: record.address, family: record.family === 6 ? 6 : 4 }));
  },
};

const PRIVATE_RANGES = new Set([
  "unspecified", // 0.0.0.0, ::
  "broadcast",
  "loopback",
  "linkLocal",
  "private",
  "carrierGradeNat",
  "uniqueLocal",
  "reserved",
  "multicast",
  "ipv4Mapped",
  "rfc6145",
  "rfc6052",
  "6to4",
  "teredo",
]);

/** True when an IP literal must never be contacted by this service. */
export function isBlockedAddress(address: string): boolean {
  let parsed: ipaddr.IPv4 | ipaddr.IPv6;
  try {
    parsed = ipaddr.parse(address);
  } catch {
    // An address we cannot parse is treated as unsafe.
    return true;
  }

  if (parsed.kind() === "ipv6") {
    const v6 = parsed as ipaddr.IPv6;
    // An IPv4-mapped or IPv4-compatible IPv6 address carries an IPv4 address
    // that must be checked with the IPv4 rules.
    if (v6.isIPv4MappedAddress()) {
      return isBlockedAddress(v6.toIPv4Address().toString());
    }
  }

  const range = parsed.range();
  if (PRIVATE_RANGES.has(range)) return true;

  // 100.64.0.0/10 (carrier grade NAT) is reported as "carrierGradeNat" by
  // ipaddr.js; documentation ranges are "reserved".
  return false;
}

export function isBlockedByCidrList(address: string, cidrs: string[]): boolean {
  if (cidrs.length === 0) return false;
  let parsed: ipaddr.IPv4 | ipaddr.IPv6;
  try {
    parsed = ipaddr.parse(address);
  } catch {
    return true;
  }
  for (const cidr of cidrs) {
    try {
      const [network, bits] = ipaddr.parseCIDR(cidr);
      if (parsed.kind() === network.kind() && parsed.match(network, bits)) return true;
    } catch {
      // An unparseable entry in configuration is ignored rather than
      // disabling the whole list.
    }
  }
  return false;
}

export interface UrlCheckOptions {
  policy: NetworkPolicy;
  resolver?: DnsResolver;
  /** Skip DNS resolution (static checks only). Used for callback URLs at write time. */
  skipDns?: boolean;
}

export interface ParsedTarget {
  url: URL;
  hostname: string;
  protocol: "http:" | "https:";
}

const MAX_URL_LENGTH = 2048;

export function parseTargetUrl(raw: string, allowInsecure: boolean): ParsedTarget {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new ServiceError("INVALID_URL", "URL is required", 400);
  }
  if (raw.length > MAX_URL_LENGTH) {
    throw new ServiceError("INVALID_URL", `URL exceeds ${MAX_URL_LENGTH} characters`, 400);
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ServiceError("INVALID_URL", "URL is not a valid absolute URL", 400);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ServiceError("INVALID_URL", "Only http and https URLs are accepted", 400);
  }
  if (url.username !== "" || url.password !== "") {
    throw new ServiceError("INVALID_URL", "URLs with embedded credentials are not accepted", 400);
  }
  if (!allowInsecure && url.protocol !== "https:") {
    throw new ServiceError("INVALID_URL", "Only https URLs are accepted", 400);
  }
  if (url.hostname.length === 0) {
    throw new ServiceError("INVALID_URL", "URL must include a host name", 400);
  }
  // A bare IP literal is allowed only when the operator permits private targets
  // (self-hosted retailer fixtures). Otherwise it is treated like any address.
  return { url, hostname: url.hostname.toLowerCase(), protocol: url.protocol };
}

function hostMatches(hostname: string, pattern: string): boolean {
  const normalized = pattern.toLowerCase().replace(/^\./, "");
  if (hostname === normalized) return true;
  if (hostname.endsWith(`.${normalized}`)) return true;
  // Allow ".example.com" style entries, which are stored without the dot.
  return false;
}

export function isHostAllowlisted(hostname: string, allowlist: string[]): boolean {
  if (allowlist.length === 0) return true;
  return allowlist.some((pattern) => hostMatches(hostname, pattern));
}

export function isHostDenylisted(hostname: string, denylist: string[]): boolean {
  return denylist.some((pattern) => hostMatches(hostname, pattern));
}

function isLoopbackName(hostname: string): boolean {
  return hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "localhost.localdomain";
}

/**
 * Static destination checks. Throws a ServiceError with a permanent code when
 * the URL must not be used.
 *
 * The explicit CIDR blocklist always wins, even when private targets are
 * allowed. `allowPrivate` permits RFC1918 / ULA / loopback targets (needed for
 * self-hosted retailer fixtures and local testing); `allowLocalhost` is a
 * narrower flag for the "localhost" name only.
 */
export function assertStaticUrlPolicy(target: ParsedTarget, policy: NetworkPolicy): void {
  const { hostname } = target;

  if (isHostDenylisted(hostname, policy.denylist)) {
    throw new ServiceError("BLOCKED_DESTINATION", `Host ${hostname} is on the denylist`, 400, { hostname });
  }
  if (!isHostAllowlisted(hostname, policy.allowlist)) {
    throw new ServiceError("DOMAIN_NOT_ALLOWED", `Host ${hostname} is not on the allowlist`, 400, { hostname });
  }
  if (isLoopbackName(hostname) && !policy.allowLocalhost) {
    throw new ServiceError("BLOCKED_DESTINATION", `Host ${hostname} is a loopback name`, 400, { hostname });
  }

  // An IP literal needs no DNS lookup and can be judged immediately.
  if (ipaddr.isValid(hostname)) {
    assertAddressPolicy(hostname, target.hostname, policy);
  }
}

/** Judge one resolved address against the policy. */
function assertAddressPolicy(address: string, hostname: string, policy: NetworkPolicy): void {
  // The blocklist is absolute: it applies even when private targets are allowed.
  if (isBlockedByCidrList(address, policy.blockedCidrs)) {
    throw new ServiceError("BLOCKED_DESTINATION", `Address ${address} is explicitly blocked`, 400, { hostname, address });
  }
  if (!isBlockedAddress(address)) return;

  // The address is non-public. It is usable only when the operator opted in.
  if (!policy.allowPrivate) {
    throw new ServiceError("BLOCKED_DESTINATION", `${hostname} resolves to a non-public address`, 400, { hostname, address });
  }
}

/**
 * Full check: static rules plus DNS resolution. Every resolved address must be
 * public, so a hostname that resolves to both a public and a private address
 * is refused (DNS rebinding / split horizon protection).
 */
export async function assertUrlAllowed(rawUrl: string, options: UrlCheckOptions): Promise<ParsedTarget> {
  const { policy, resolver = systemResolver, skipDns = false } = options;
  const target = parseTargetUrl(rawUrl, policy.allowInsecure);
  assertStaticUrlPolicy(target, policy);

  if (skipDns) return target;

  // IP literals were fully judged above.
  if (ipaddr.isValid(target.hostname)) return target;

  const isLocalhostName = target.hostname === "localhost" || target.hostname.endsWith(".localhost");
  if (isLocalhostName && !policy.allowLocalhost) {
    throw new ServiceError("BLOCKED_DESTINATION", `Host ${target.hostname} is a loopback name`, 400);
  }

  let addresses: ResolvedHost[];
  try {
    addresses = await resolver.resolve(target.hostname);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ServiceError("DNS_FAILURE", `Could not resolve ${target.hostname}: ${message}`, 400, {
      hostname: target.hostname,
    });
  }
  if (addresses.length === 0) {
    throw new ServiceError("DNS_FAILURE", `No addresses found for ${target.hostname}`, 400, { hostname: target.hostname });
  }

  for (const record of addresses) {
    if (isBlockedByCidrList(record.address, policy.blockedCidrs)) {
      throw new ServiceError("BLOCKED_DESTINATION", `${target.hostname} resolves to a blocked address`, 400, {
        hostname: target.hostname,
        address: record.address,
      });
    }
    const blocked = isBlockedAddress(record.address);
    if (blocked) {
      if (isLocalhostName && policy.allowLocalhost) continue;
      if (policy.allowPrivate && !ipaddr.parse(record.address).range().includes("loopback") && !ipaddr.parse(record.address).range().includes("uniqueLocal") && !ipaddr.parse(record.address).range().includes("linkLocal")) continue;
      throw new ServiceError("BLOCKED_DESTINATION", `${target.hostname} resolves to a non-public address`, 400, {
        hostname: target.hostname,
        address: record.address,
      });
    }
  }

  return target;
}

/** Domain used for per-domain spacing and retailer lookup. */
export function domainOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "unknown";
  }
}

/** Wesbite-level key for per-domain politeness: strips "www." and subdomains beyond two labels. */
export function siteKeyOf(hostname: string): string {
  const host = hostname.toLowerCase().replace(/^www\./, "");
  if (ipaddr.isValid(host)) return host;
  const parts = host.split(".");
  if (parts.length <= 2) return host;
  // Handle common two-part public suffixes used by Australian retailers.
  const secondLevel = parts[parts.length - 2] ?? "";
  const thirdLevel = parts[parts.length - 3] ?? "";
  const twoPartSuffixes = new Set(["com.au", "net.au", "org.au", "edu.au", "gov.au", "co.nz", "co.uk"]);
  if (twoPartSuffixes.has(`${parts[parts.length - 1]}`) === false && twoPartSuffixes.has(`${thirdLevel}.${secondLevel}`) === false) {
    return parts.slice(-2).join(".");
  }
  if (twoPartSuffixes.has(`${thirdLevel}.${secondLevel}`)) {
    return parts.slice(-3).join(".");
  }
  return parts.slice(-2).join(".");
}
