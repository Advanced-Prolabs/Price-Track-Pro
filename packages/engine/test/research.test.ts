import { describe, expect, it } from "vitest";
import { analyse, matchHit, offerEnded, parseGoogle, priceOf, searchQueries, snippetDate, targetFrom, type SearchHit } from "../src/research";

// Invented search results. The prices are for these tests only.
const NOW = new Date("2026-12-23T00:00:00Z"), URL_ = "https://www.jbhifi.com.au/products/delonghi-ecam45086t-eletta-explore-connect-fully-automatic-coffee-machine";
const target = targetFrom({ url: URL_, retailer: "JB Hi-Fi" }), title = "De'Longhi Eletta Explore Connect Coffee Machine ECAM45086T - JB Hi-Fi";
const hit = (x: Partial<SearchHit> = {}): SearchHit => ({ url: URL_, title, snippet: "Now $1,234. In stock.", dated: null, meta: {}, offers: [], query: "q", ...x });
const run = (...h: Partial<SearchHit>[]) => analyse(h.map(hit), target, NOW), why = (x: Partial<SearchHit>, t = target) => matchHit(hit(x), t);

describe("asking", () => {
  it("finds the model in the address of a page that was never opened, and asks the exact question first", () => {
    expect(target.model).toBe("ECAM45086T"); const q = searchQueries(target); expect(q[0]).toBe('"ECAM45086T"'); expect(q).toContain("ECAM45086T JB Hi-Fi"); expect(q).toContain("ECAM45086T price Australia"); expect(new Set(q).size).toBe(q.length);
  });
  it("asks by name when there is no model", () => expect(searchQueries(targetFrom({ url: "https://a.com.au/p/blue-vase", retailer: "A", name: "Blue Vase" }))[0]).toBe('"Blue Vase"'));
});

describe("reading Google's answer", () => {
  it("takes the title, text, date and page data, and skips what is malformed", () => {
    const hits = parseGoogle({ results: [{ document: { derivedStructData: { link: URL_, htmlTitle: "De&#39;Longhi <b>ECAM45086T</b>", snippets: [{ htmlSnippet: "3 days ago <b>...</b> Now $1,234" }], pagemap: { offer: [{ price: "1234.00", pricecurrency: "AUD", availability: "https://schema.org/InStock" }], metatags: [{ "og:price:amount": "1234.00", "og:price:currency": "AUD" }] } } } }, { document: {} }, { document: { derivedStructData: { link: "javascript:alert(1)" } } }, null] }, "q", NOW);
    expect(hits).toHaveLength(1); expect(hits[0]).toMatchObject({ url: URL_, title: "De'Longhi ECAM45086T", query: "q" }); expect(hits[0]!.dated?.toISOString()).toBe("2026-12-20T00:00:00.000Z"); expect(priceOf(hits[0]!, true).price).toMatchObject({ cents: 123400, currency: "AUD", confidence: 97, stock: "in_stock" });
  });
  it.each([[null], [{}], [{ results: "x" }], ["<html>"]])("survives %j", (b) => expect(parseGoogle(b, "q", NOW)).toEqual([]));
  it("reads dates in both forms, and never one from the future", () => { expect(snippetDate("12 Dec 2026 ... text", NOW)?.toISOString()).toBe("2026-12-12T00:00:00.000Z"); expect(snippetDate("Dec 12, 2026 text", NOW)?.toISOString()).toBe("2026-12-12T00:00:00.000Z"); expect(snippetDate("12 Dec 2027 text", NOW)).toBeNull(); expect(snippetDate("made 3 days ago", NOW)).toBeNull(); });
});

describe("the same product", () => {
  it("accepts the exact model, however it is written", () => { expect(why({}).confidence).toBe(99); expect(why({ url: "https://www.jbhifi.com.au/products/other", title: "DeLonghi ECAM 450-86T" }).ok).toBe(true); });
  it.each([["another ending", "De'Longhi Eletta Explore ECAM45086M"], ["a longer model", "De'Longhi ECAM45086TX"], ["another model", "De'Longhi Magnifica ECAM22110B"], ["refurbished", "Refurbished De'Longhi ECAM45086T"], ["used", "De'Longhi ECAM45086T used, good condition"], ["an open box", "De'Longhi ECAM45086T open box"], ["a bundle", "De'Longhi ECAM45086T Bundle with Milk Jug"], ["a part", "Water filter for De'Longhi ECAM45086T"], ["an accessory", "Replacement drip tray suits ECAM45086T"], ["only a similar name", "De'Longhi Eletta Explore Coffee Machine"], ["another store's name", "Coffee machines"]])("refuses %s", (_, t) => expect(why({ url: "https://www.jbhifi.com.au/products/x", title: t }).ok).toBe(false));
  it("refuses another capacity, colour or generation", () => {
    const t = targetFrom({ url: "https://a.com.au/p/phone", retailer: "A", name: "Acme Phone AB1234 256GB", brand: "Acme", model: "AB1234" });
    expect(why({ url: "https://a.com.au/p/2", title: "Acme Phone AB1234 512GB" }, t).ok).toBe(false); expect(why({ url: "https://a.com.au/p/2", title: "Acme Phone AB1234 256GB" }, t).ok).toBe(true);
    const g = targetFrom({ url: "https://a.com.au/p/buds", retailer: "A", name: "Acme Buds AB1234 (2nd Gen)", model: "AB1234" }); expect(why({ url: "https://a.com.au/p/2", title: "Acme Buds AB1234 (3rd Gen)" }, g).ok).toBe(false);
  });
});

describe("the price", () => {
  const p = (snippet: string, x: Partial<SearchHit> = {}) => priceOf(hit({ snippet, ...x }), true);
  it("reads the selling price beside the old one", () => expect(p("Was $1,599. Now $1,234.").price).toMatchObject({ cents: 123400, originalCents: 159900, currency: "AUD" }));
  it.each([["an instalment", "From $25.71 per week with Afterpay"], ["a saving", "Save $300 today"], ["delivery", "Delivery from $9.95"], ["nothing", "Great coffee at home"], ["a range", "Coffee machines from $499"]])("takes no price from %s", (_, s) => expect(p(s).price).toBeNull());
  it("doesn't choose between two amounts", () => expect(p("$1,234 $1,399")).toEqual({ price: null, why: "ambiguous" }));
  it("refuses page data and text that disagree without a reason", () => expect(p("Now $1,234", { offers: [{ price: "999", currency: "AUD", availability: null }] }).why).toBe("ambiguous"));
  it("uses Australian dollars only", () => { expect(run({ snippet: "Now US$799" }).best).toBeNull(); expect(run({ snippet: "", offers: [{ price: "799", currency: "NZD", availability: null }] }).state).toBe("NO_EXPLICIT_PRICE"); });
});

describe("the conclusion", () => {
  it("is never a confirmed price, and says who it came from", () => { const r = run({}); expect(r).toMatchObject({ state: "FOUND", evidence: "GOOGLE_INDEXED_PRICE", best: { cents: 123400, url: URL_, query: "q" } }); expect(r.best!.score).toBeGreaterThanOrEqual(80); expect(r.best!.score).toBeLessThan(95); });
  it("gains from a second page that agrees, but not from the same page twice", () => { const a = run({}), twice = run({}, { query: "q2" }), two = run({}, { url: "https://www.jbhifi.com.au/collections/ecam45086t" }); expect(twice.best!.score).toBe(a.best!.score); expect(twice.candidates).toHaveLength(1); expect(two.evidence).toBe("MULTI_SOURCE_CORROBORATED"); expect(two.best!.score).toBeGreaterThan(a.best!.score); });
  it("never gives one store the price of another", () => { const r = run({ url: "https://www.thegoodguys.com.au/delonghi-ecam45086t" }, { url: "https://notjbhifi.com.au/products/ecam45086t" }); expect(r.state).toBe("NO_RELEVANT_RESULTS"); expect(r.candidates.every((c) => c.rejected === "other_store")).toBe(true); });
  it("names each way to fail", () => {
    expect(run().state).toBe("NO_RELEVANT_RESULTS"); expect(run({ snippet: "Great coffee." }).state).toBe("NO_EXPLICIT_PRICE"); expect(run({ url: "https://www.jbhifi.com.au/p/1", title: "De'Longhi ECAM22110B" }).state).toBe("PRODUCT_MISMATCH"); expect(run({ dated: new Date("2026-10-01") }).state).toBe("STALE_PRICE"); expect(run({ snippet: "Now $1,234. Offer ends 10 December." }).state).toBe("STALE_PRICE");
    const other = (n: number, c: string) => ({ url: `https://www.jbhifi.com.au/p/ecam45086t-${n}`, snippet: `Now $${c}` }); expect(run(other(1, "1,234"), other(2, "1,499"))).toMatchObject({ state: "CONFLICTING_PRICES", best: null });
  });
  it("trusts the product's own page over another page, with less confidence", () => { const r = run({}, { url: "https://www.jbhifi.com.au/p/ecam45086t", snippet: "Now $1,499" }); expect(r).toMatchObject({ state: "FOUND", evidence: "INDICATIVE", best: { cents: 123400 } }); expect(r.best!.score).toBeLessThan(80); });
  it("doubts a price far from the last one read at the store", () => { const r = analyse([hit({ snippet: "Now $123" })], { ...target, directCents: 123400 }, NOW); expect(r.evidence).toBe("INDICATIVE"); expect(r.notes[0]).toMatch(/far from/); });
  it("follows the thresholds it is given", () => expect(analyse([hit()], target, NOW, { show: 97, strong: 98, staleDays: 30 }).evidence).toBe("UNVERIFIED"));
  it("scores a dated result higher than one without a date", () => expect(run({ dated: new Date("2026-12-22") }).best!.score).toBeGreaterThan(run({}).best!.score));
  it("knows when an offer has ended", () => { expect(offerEnded("ends 20 December", NOW)).toBe(true); expect(offerEnded("ends 31 Dec", NOW)).toBe(false); expect(offerEnded("until 5 January", NOW)).toBe(false); });
});
