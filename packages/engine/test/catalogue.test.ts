import { describe, expect, it } from "vitest";
import { isSameModel, modelInAddress, productLists, readSitemap, searchableModel, showsModel, sitemapsOf } from "../src/catalogue";
import { emptyIdentity } from "../src/identity";
import { targetFrom } from "../src/research";

describe("a store's list of pages", () => {
  it("is found in robots.txt", () => expect(sitemapsOf("User-agent: *\nSitemap: https://a.com/s.xml\nsitemap: https://a.com/s.xml\nSitemap: http://a.com/b.xml")).toEqual(["https://a.com/s.xml"]));
  it("reads pages and further lists, without pictures", () => {
    expect(readSitemap(`<?xml version="1.0"?><urlset><url><loc>https://a.com/p?x=1&amp;y=2</loc><image:image><image:loc>https://a.com/i.jpg</image:loc></image:image></url><url><loc><![CDATA[https://a.com/q]]></loc></url></urlset>`)).toEqual({ index: false, urls: ["https://a.com/p?x=1&y=2", "https://a.com/q"] });
    expect(readSitemap("<sitemapindex><sitemap><loc>https://a.com/1.xml</loc></sitemap></sitemapindex>").index).toBe(true); expect(readSitemap("<html>no</html>").urls).toEqual([]);
  });
  it("chooses the lists of products", () => { expect(productLists(["https://a.com/product_sitemap_1.xml", "https://a.com/brand_sitemap_1.xml", "https://a.com/product-images.xml"])).toEqual(["https://a.com/product_sitemap_1.xml"]); expect(productLists(["https://a.com/sitemap-1.xml", "https://a.com/sitemap-blog.xml"])).toEqual(["https://a.com/sitemap-1.xml"]); });
  it("keeps addresses that could show a model", () => { expect(showsModel("https://a.com/p/drill-dhp486z")).toBe(true); expect(showsModel("https://a.com/p/about-us")).toBe(false); });
});

describe("the same model", () => {
  const t = targetFrom({ url: "https://www.jbhifi.com.au/products/delonghi-ecam45086t-eletta-explore-connect-fully-automatic-coffee-machine", retailer: "JB Hi-Fi" });
  const is = (slug: string, name: string, brand: string | null = "De'Longhi") => isSameModel(t, { url: `https://b.com.au/${slug}`, product: { ...emptyIdentity(), name, brand } });
  it("looks only for numbers that can't turn up by chance", () => { expect(searchableModel("ECAM45086T")).toBe("ECAM45086T"); for (const m of ["A12", "932120", "TITAN", null]) expect(searchableModel(m)).toBeNull(); });
  it("is told from a longer one in an address", () => { expect(modelInAddress("https://b.com/x-ecam45086t/", "ECAM45086T")).toBe(true); expect(modelInAddress("https://b.com/x-ecam45086tx", "ECAM45086T")).toBe(false); });
  it("accepts the real names two other stores use", () => { expect(is("delonghi-eletta-explore-wifi-connect-titan-coffee-machine-ecam45086t", "DeLonghi Eletta Explore Wifi Connect Titan Coffee Machine", "DeLonghi")).toBe(true); expect(is("p/delonghi-eletta-explore-connect-in-black-titanium-ecam45086t", "Eletta Explore Connect Automatic Coffee Machine in Black/Titanium ECAM45086T")).toBe(true); });
  it("refuses everything else", () => { expect(is("ecam45086m", "De'Longhi ECAM45086M")).toBe(false); expect(is("x", "De'Longhi Eletta Explore")).toBe(false); expect(is("ecam45086t", "Refurbished De'Longhi ECAM45086T")).toBe(false); expect(is("ecam45086t", "Filter for ECAM45086T")).toBe(false); expect(is("ecam45086t-bundle", "De'Longhi ECAM45086T Bundle")).toBe(false); expect(is("ecam45086t", "Acme ECAM45086T", "Acme")).toBe(false); });
});
