import { describe, expect, it } from "vitest";
import {
  assertStaticUrlPolicy,
  assertUrlAllowed,
  isBlockedAddress,
  isBlockedByCidrList,
  parseTargetUrl,
  siteKeyOf,
  type DnsResolver,
  type NetworkPolicy,
} from "../../src/security/url-policy.js";

const strictPolicy: NetworkPolicy = {
  allowlist: [],
  denylist: [],
  allowPrivate: false,
  allowLocalhost: false,
  allowInsecure: false,
  maxRedirects: 5,
  blockedCidrs: [],
};

/** Deterministic resolver so the SSRF policy can be tested without real DNS. */
function resolverReturning(...addresses: string[]): DnsResolver {
  return {
    async resolve() {
      return addresses.map((address) => ({ address, family: address.includes(":") ? (6 as const) : (4 as const) }));
    },
  };
}

describe("isBlockedAddress", () => {
  it("blocks loopback, private, link-local, CGNAT and metadata addresses", () => {
    expect(isBlockedAddress("127.0.0.1")).toBe(true);
    expect(isBlockedAddress("10.1.2.3")).toBe(true);
    expect(isBlockedAddress("192.168.1.1")).toBe(true);
    expect(isBlockedAddress("172.16.5.4")).toBe(true);
    expect(isBlockedAddress("169.254.169.254")).toBe(true);
    expect(isBlockedAddress("100.64.0.1")).toBe(true);
    expect(isBlockedAddress("0.0.0.0")).toBe(true);
    expect(isBlockedAddress("::1")).toBe(true);
    expect(isBlockedAddress("fc00::1")).toBe(true);
    expect(isBlockedAddress("fe80::1")).toBe(true);
  });

  it("blocks IPv4-mapped IPv6 forms of blocked addresses", () => {
    expect(isBlockedAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isBlockedAddress("::ffff:169.254.169.254")).toBe(true);
  });

  it("allows ordinary public addresses", () => {
    expect(isBlockedAddress("8.8.8.8")).toBe(false);
    expect(isBlockedAddress("1.1.1.1")).toBe(false);
    expect(isBlockedAddress("104.18.32.7")).toBe(false);
  });

  it("treats an unparseable address as unsafe", () => {
    expect(isBlockedAddress("not-an-address")).toBe(true);
  });
});

describe("isBlockedByCidrList", () => {
  it("matches configured CIDRs", () => {
    expect(isBlockedByCidrList("169.254.169.254", ["169.254.169.254/32"])).toBe(true);
    expect(isBlockedByCidrList("169.254.169.1", ["169.254.169.0/24"])).toBe(true);
    expect(isBlockedByCidrList("8.8.8.8", ["169.254.169.254/32"])).toBe(false);
  });

  it("returns false for an empty list", () => {
    expect(isBlockedByCidrList("10.0.0.1", [])).toBe(false);
  });
});

describe("parseTargetUrl", () => {
  it("rejects non-http(s) schemes", () => {
    expect(() => parseTargetUrl("file:///etc/passwd", true)).toThrow(/http/i);
    expect(() => parseTargetUrl("ftp://example.com/x", true)).toThrow(/http/i);
    expect(() => parseTargetUrl("javascript:alert(1)", true)).toThrow();
  });

  it("rejects embedded credentials", () => {
    expect(() => parseTargetUrl("https://user:pass@example.com/", true)).toThrow(/credentials/i);
  });

  it("rejects http when insecure targets are not allowed", () => {
    expect(() => parseTargetUrl("http://example.com/", false)).toThrow(/https/i);
    expect(parseTargetUrl("http://example.com/", true).protocol).toBe("http:");
  });

  it("rejects an over-long URL", () => {
    expect(() => parseTargetUrl(`https://example.com/${"a".repeat(2100)}`, true)).toThrow(/2048|characters/i);
  });
});

describe("assertStaticUrlPolicy", () => {
  it("blocks a denylisted host", () => {
    const target = parseTargetUrl("https://blocked.example.com/x", false);
    expect(() =>
      assertStaticUrlPolicy(target, { ...strictPolicy, denylist: ["blocked.example.com"] }),
    ).toThrow(/denylist/i);
  });

  it("blocks a host outside an allowlist", () => {
    const target = parseTargetUrl("https://other.example.com/x", false);
    expect(() =>
      assertStaticUrlPolicy(target, { ...strictPolicy, allowlist: ["jbhifi.com.au"] }),
    ).toThrow(/allowlist/i);
  });

  it("allows a subdomain of an allowlisted host", () => {
    const target = parseTargetUrl("https://www.jbhifi.com.au/x", false);
    expect(() =>
      assertStaticUrlPolicy(target, { ...strictPolicy, allowlist: ["jbhifi.com.au"] }),
    ).not.toThrow();
  });

  it("blocks localhost when localhost is not allowed", () => {
    const target = parseTargetUrl("https://localhost/x", false);
    expect(() => assertStaticUrlPolicy(target, strictPolicy)).toThrow(/loopback/i);
  });

  it("blocks a loopback IP literal when private targets are not allowed", () => {
    const target = parseTargetUrl("https://127.0.0.1/x", false);
    expect(() => assertStaticUrlPolicy(target, strictPolicy)).toThrow(/non-public/i);
  });
});

describe("assertUrlAllowed", () => {
  it("blocks a hostname that resolves to a private address", async () => {
    await expect(
      assertUrlAllowed("https://internal.example.com/", { policy: strictPolicy, resolver: resolverReturning("10.0.0.5") }),
    ).rejects.toThrow(/non-public/i);
  });

  it("blocks a host that resolves to both a public and a private address (DNS rebinding)", async () => {
    await expect(
      assertUrlAllowed("https://mixed.example.com/", {
        policy: strictPolicy,
        resolver: resolverReturning("93.184.216.34", "127.0.0.1"),
      }),
    ).rejects.toThrow(/non-public/i);
  });

  it("blocks the cloud metadata address", async () => {
    await expect(
      assertUrlAllowed("https://metadata.example.com/", {
        policy: strictPolicy,
        resolver: resolverReturning("169.254.169.254"),
      }),
    ).rejects.toThrow(/non-public/i);
  });

  it("allows a host resolving only to a public address", async () => {
    const target = await assertUrlAllowed("https://www.jbhifi.com.au/products/x", {
      policy: strictPolicy,
      resolver: resolverReturning("104.18.32.7"),
    });
    expect(target.hostname).toBe("www.jbhifi.com.au");
  });

  it("applies the CIDR blocklist even when private targets are allowed", async () => {
    await expect(
      assertUrlAllowed("https://metadata.example.com/", {
        policy: { ...strictPolicy, allowPrivate: true, blockedCidrs: ["169.254.169.254/32"] },
        resolver: resolverReturning("169.254.169.254"),
      }),
    ).rejects.toThrow(/blocked/i);
  });

  it("permits a private address when allowPrivate is set", async () => {
    const target = await assertUrlAllowed("https://internal.example.com/", {
      policy: { ...strictPolicy, allowPrivate: true },
      resolver: resolverReturning("10.0.0.5"),
    });
    expect(target.hostname).toBe("internal.example.com");
  });

  it("skips DNS for static-only checks", async () => {
    const target = await assertUrlAllowed("https://www.jbhifi.com.au/x", { policy: strictPolicy, skipDns: true });
    expect(target.hostname).toBe("www.jbhifi.com.au");
  });
});

describe("siteKeyOf", () => {
  it("normalises www and subdomains", () => {
    expect(siteKeyOf("www.jbhifi.com.au")).toBe("jbhifi.com.au");
    expect(siteKeyOf("shop.jbhifi.com.au")).toBe("jbhifi.com.au");
    expect(siteKeyOf("jbhifi.com.au")).toBe("jbhifi.com.au");
  });

  it("handles two-part public suffixes", () => {
    expect(siteKeyOf("www.thegoodguys.com.au")).toBe("thegoodguys.com.au");
    expect(siteKeyOf("www.amazon.co.uk")).toBe("amazon.co.uk");
  });

  it("handles simple two-label and single-label hosts", () => {
    expect(siteKeyOf("example.com")).toBe("example.com");
    expect(siteKeyOf("localhost")).toBe("localhost");
  });
});
