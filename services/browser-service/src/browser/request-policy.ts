import ipaddr from "ipaddr.js";
import type { DnsResolver, NetworkPolicy } from "../security/url-policy.js";
import {
  assertStaticUrlPolicy,
  isBlockedAddress,
  isBlockedByCidrList,
  parseTargetUrl,
  systemResolver,
} from "../security/url-policy.js";

/**
 * Per-request destination checks for the browser.
 *
 * The browser issues far more requests than the one URL the operator supplied:
 * subresources, XHR and every redirect hop. Each one is checked before it is
 * allowed out. DNS results are cached briefly so a page with fifty assets does
 * not trigger fifty lookups, while a rebinding attack inside the cache window is
 * still caught by the per-address check on first resolution.
 */

export type RequestPolicyCode = "BLOCKED_DESTINATION" | "DOMAIN_NOT_ALLOWED" | "INVALID_URL" | "BLOCKED_REDIRECT" | "DNS_FAILURE";

export interface RequestDecision {
  allowed: boolean;
  reason?: string;
  code?: RequestPolicyCode;
}

interface CacheEntry {
  addresses: Array<{ address: string; family: 4 | 6 }>;
  expiresAt: number;
}

export class HostPolicyCache {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly ttlMs: number;

  constructor(
    private readonly policy: NetworkPolicy,
    private readonly resolver: DnsResolver = systemResolver,
    ttlMs = 30_000,
  ) {
    this.ttlMs = ttlMs;
  }

  /**
   * Static + DNS check for one URL. Never throws.
   *
   * `mainFrame` is part of the call contract so callers can distinguish a
   * document navigation from a subresource in diagnostics; the policy decision
   * itself is identical for both — every request is checked.
   */
  async check(rawUrl: string, _options: { mainFrame: boolean }): Promise<RequestDecision> {
    // data:, blob:, about: are page-local and never leave the browser.
    if (/^(data|blob|about|javascript):/i.test(rawUrl)) return { allowed: true };

    let target;
    try {
      target = parseTargetUrl(rawUrl, this.policy.allowInsecure);
    } catch (error) {
      return { allowed: false, code: "INVALID_URL", reason: error instanceof Error ? error.message : "invalid url" };
    }
    try {
      assertStaticUrlPolicy(target, this.policy);
    } catch (error) {
      const code = (error as { code?: RequestDecision["code"] }).code ?? "BLOCKED_DESTINATION";
      return { allowed: false, code, reason: error instanceof Error ? error.message : "destination not allowed" };
    }

    if (ipaddr.isValid(target.hostname)) {
      return this.checkAddress(target.hostname, target.hostname);
    }

    // Subresources on an already-approved host still get address checks, but
    // the allowlist/denylist decision above already passed for this host.
    const cached = this.cache.get(target.hostname);
    const now = Date.now();
    let addresses: Array<{ address: string; family: 4 | 6 }>;
    if (cached && cached.expiresAt > now) {
      addresses = cached.addresses;
    } else {
      try {
        addresses = await this.resolver.resolve(target.hostname);
      } catch (error) {
        // A resolution failure is transient (the retailer's DNS may be down), so
        // it is reported as DNS_FAILURE rather than as a policy violation.
        const detail = error instanceof Error ? error.message : String(error);
        return { allowed: false, code: "DNS_FAILURE", reason: `could not resolve ${target.hostname}: ${detail}` };
      }
      if (addresses.length === 0) {
        return { allowed: false, code: "DNS_FAILURE", reason: `no addresses for ${target.hostname}` };
      }
      this.cache.set(target.hostname, { addresses, expiresAt: now + this.ttlMs });
    }

    for (const record of addresses) {
      const decision = this.checkAddress(record.address, target.hostname);
      if (!decision.allowed) return decision;
    }
    return { allowed: true };
  }

  private checkAddress(address: string, hostname: string): RequestDecision {
    if (isBlockedByCidrList(address, this.policy.blockedCidrs)) {
      return { allowed: false, code: "BLOCKED_DESTINATION", reason: `${hostname} resolves to a blocked address` };
    }
    if (isBlockedAddress(address) && !this.policy.allowPrivate) {
      return { allowed: false, code: "BLOCKED_DESTINATION", reason: `${hostname} resolves to a non-public address` };
    }
    return { allowed: true };
  }

  clear(): void {
    this.cache.clear();
  }
}
