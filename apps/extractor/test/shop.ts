import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A made-up shop with pages that behave in the awkward ways real ones do. Each price is known, so a wrong reading is
 * caught. Results here say nothing about how well a real store is read.
 */
export const NAME = "Makita DHP486Z Drill";
export const ld = (price: string, x: object = {}) => `<script type="application/ld+json">${JSON.stringify({ "@type": "Product", name: NAME, sku: "D1", offers: { "@type": "Offer", price, priceCurrency: "AUD", availability: "InStock", ...x } })}</script>`;
export const shell = (head: string, body: string, title = "Drill") => `<html lang="en-AU"><head><title>${title}</title>${head}</head><body><main><h1 class="product-title">${NAME}</h1>${body}</main></body></html>`;
const buy = "<button>Add to cart</button>", put = (html: string) => `document.getElementById('p').innerHTML=${JSON.stringify(html)}`;
export interface Shop { host: string; hits: Map<string, number>; layout: { new: boolean }; close: () => Promise<void> }

export async function startShop(): Promise<Shop> {
  const hits = new Map<string, number>(), layout = { new: false }, open = new Set<http.ServerResponse>();
  const server = http.createServer((q, r) => {
    const u = new URL(q.url!, "http://x"), html = (b: string, s = 200) => { r.writeHead(s, { "content-type": "text/html" }); r.end(b); }, json = (b: unknown) => { r.writeHead(200, { "content-type": "application/json" }); r.end(JSON.stringify(b)); };
    hits.set(u.pathname, (hits.get(u.pathname) ?? 0) + 1);
    switch (u.pathname) {
      case "/robots.txt": r.writeHead(200, { "content-type": "text/plain" }); return r.end("User-agent: *\nCrawl-delay: 20\nDisallow: /private/");
      case "/delayed": return html(shell(ld("249.00"), `<div id="p"></div><script>setTimeout(()=>{${put(`<span class="price">$249</span>${buy}`)}},1800)</script>`));
      // Shows the old price first, as many shops do while a promotion loads.
      case "/promo": return html(shell(ld("199.00"), `<div id="p"><span class="price">$249</span></div>${buy}<script>setTimeout(()=>{${put(`<s>$249</s> <span class="sale-price" style="font-size:32px">$199</span>`)}},450)</script>`));
      case "/api/price": return void setTimeout(() => json({ name: NAME, sku: "D1", pricing: { now: 249 } }), 900);
      case "/fetches": return html(shell(ld("249.00"), `<div id="p"><span class="price">$299</span></div>${buy}<script>fetch('/api/price').then(r=>r.json()).then(d=>{document.getElementById('p').innerHTML='<span class="price">$'+d.pricing.now+'</span>'})</script>`));
      // Pages whose data answers go well, fail, or are refused.
      case "/api/v2/stock": return json({ results: [{ sku: "Z9", title: "Another Thing Z900", cost: { sellNow: 24900 } }, { sku: "D1", title: NAME, cost: { ticket: 32900, sellNow: 24900 }, inStock: true }] });
      case "/data": return html(shell(ld("249.00"), `<div class="price">$249</div>${buy}<script>console.error('Lost jo@example.com token=abcdef123456');console.warn('slow');fetch('/api/v2/stock?session=SECRET-VALUE&sku=D1').then(r=>r.json());fetch('/api/v2/stock',{method:'POST',body:'SECRET-BODY'});document.cookie='sid=SECRET-COOKIE'</script><img src="/lamp.jpg">`));
      case "/api/broken": r.writeHead(500); return r.end("{}");
      case "/data-fails": return html(shell("", `<div id="p"></div>${buy}<script>fetch('/api/broken').then(r=>r.json()).then(d=>missing.value)</script>`));
      case "/api/closed": r.writeHead(403); return r.end("{}");
      case "/data-refused": return html(shell("", `<div id="p"></div>${buy}<script>fetch('/api/closed').then(()=>{})</script>`));
      case "/lazy": return html(shell(ld("249.00"), `<div style="height:300px"></div><div id="p"></div><div style="height:2500px"></div><script>addEventListener('scroll',()=>{if(scrollY>100){${put(`<span class="price">$249</span>${buy}`)}}})</script>`));
      case "/noisy": return html(shell(ld("249.00"), `<div id="p"></div><script>setInterval(()=>fetch('/ping?'+Math.random()).catch(()=>{}),150);setTimeout(()=>{${put(`<span class="price">$249</span>${buy}`)}},300)</script>`));
      case "/ping": open.add(r); return; // Never answers, like some analytics.
      case "/flicker": return html(shell(ld("249.00"), `<div id="p"></div>${buy}<script>let n=0;setInterval(()=>{document.getElementById('p').innerHTML='<span class="price">$'+(200+(n++%50))+'</span>'},100)</script>`));
      case "/cookies": return html(shell(ld("249.00"), `<div id="p"></div><div role="dialog" id="cookie-box" style="position:fixed;inset:0;background:#fff">We use cookies <button onclick="document.title='accepted';document.cookie='consent=yes;max-age=9999';document.cookie='cf_bm=1;max-age=9999';this.parentElement.remove();${put(`<span class='price'>$249</span>`).replace(/"/g, "&quot;")}">Accept all</button><button onclick="document.title='declined'">Reject all</button></div>${buy}`));
      // The banner comes late and lives where ordinary page code can't see it, as some consent services do. The visit after shows none.
      case "/late-cookies": return html(shell(ld("249.00"), `<div id="p"></div><div id="usercentrics-root"></div>${buy}<script>const show=()=>{${put(`<span class="price">$249</span>`)}};if(/late=yes/.test(document.cookie)){document.title='remembered';show()}else setTimeout(()=>{const s=document.getElementById('usercentrics-root').attachShadow({mode:'open'});s.innerHTML='<div>We use cookies <button>Accept All Cookies</button></div>';s.querySelector('button').onclick=()=>{document.title='accepted';document.cookie='late=yes;max-age=9999';s.innerHTML='';show()}},900)</script>`));
      case "/pointer": return html(shell(ld("249.00"), `<div id="p"></div>${buy}<div style="height:2000px"></div><script>let m=0,w=0;const go=()=>{if(m>3&&w>0){${put(`<span class="price">$249</span>`)}}};addEventListener('mousemove',()=>{m++;go()});addEventListener('scroll',()=>{w++;go()})</script>`));
      case "/many": return html(shell(ld("249.00"), `<p>RRP $329</p><p>Member price $229</p><p>4 payments of $62.25</p><p>Delivery $12</p><p>Bundle price $399</p><p>Save $80</p><div class="price" style="font-size:30px">$249</div>${buy}<section class="related-products"><div class="price">$19</div></section>`));
      case "/variants": { const v = u.searchParams.get("variant") ?? "1", p = v === "2" ? "299" : "249"; return html(shell(`<script type="application/ld+json">${JSON.stringify({ "@type": "ProductGroup", name: NAME, hasVariant: [["1", "249", "InStock"], ["2", "299", "OutOfStock"]].map(([sku, price, availability]) => ({ "@type": "Product", sku, name: `${NAME} ${sku}`, offers: { "@type": "Offer", price, priceCurrency: "AUD", availability } })) })}</script>`, `<div class="price">$${p}</div>${buy}`)); }
      case "/usd": return html(shell(ld("249.00", { priceCurrency: "USD" }), `<div class="price">US$249</div>${buy}`));
      case "/sold-out": return html(shell(ld("249.00", { availability: "OutOfStock" }), `<div class="price">$249</div><p>Out of stock</p><button disabled>Add to cart</button>`));
      case "/moved": r.writeHead(301, { location: "/plain" }); return r.end();
      case "/to-private": r.writeHead(302, { location: "/private/x" }); return r.end();
      case "/plain": return html(shell(ld("249.00"), `<div class="price">$249</div>${buy}`));
      // The page's data still has last week's price. The page itself shows the new one.
      case "/stale": return html(shell(ld("249.00") + `<script id="state" type="application/json">${JSON.stringify({ product: { name: NAME, sku: "D1", price: 249 } })}</script>`, `<div id="p"></div>${buy}<script>document.querySelectorAll('[type*=json]').forEach(s=>s.remove());document.head.insertAdjacentHTML('beforeend',${JSON.stringify(ld("229.00")).replace(/<\/script/g, "<\\/script")});${put(`<span class="price">$229</span>`)}</script>`));
      // A shop system that offers its products as plain data.
      case "/products/lamp": return html(shell(ld("249.00") + `<link href="https://cdn.shopify.com/x.css"><script>window.Shopify={};Shopify.shop="x";Shopify.currency = {"active":"AUD","rate":"1.0"};</script>`, `<div class="price">$249</div>${buy}`));
      case "/products/lamp.js": return json({ id: 1, title: NAME, handle: "lamp", vendor: "Makita", available: true, price: 24900, variants: [{ id: 11, title: "Default Title", sku: "D1", price: 24900, compare_at_price: 29900, available: true, barcode: "0088381812345" }] });
      case "/wall": return html(shell("", `<div id="p"></div><div role="dialog" style="position:fixed;inset:0;background:#fff"><h2>Your privacy</h2><p>We use cookies. Choose what you allow.</p><button>Save my choices</button></div>${buy}`));
      case "/broken-app": return html(`<html lang="en-AU"><head><title>Shop</title></head><body><div id="root"></div><script>document.getElementById('root').textContent=missing.name</script></body></html>`);
      case "/loop": r.writeHead(302, { location: "/loop" }); return r.end();
      case "/category": return html(`<html lang="en-AU"><title>Drills</title><body><main><h1>Drills</h1><p>Drill A $99</p><p>Drill B $149</p></main></body></html>`);
      case "/hang": open.add(r); return;
      // Both report any touch, except the event at 0,0 that Chromium itself sends once on load. The first is a human check from the start, sent as a normal answer. The second turns into one.
      case "/check-page": case "/late-check": { const check = `<title>Verify you are human</title><div id="cookie-box" role="dialog">We use cookies <button>Accept</button></div><p>Verify you are human</p>`, tell = `<script>for(const e of ["mousemove","wheel","click","scroll"])addEventListener(e,(x)=>(e!=="mousemove"||x.clientX+x.clientY>0)&&fetch("/touched"+location.pathname+(document.title.startsWith("Verify")?"":"-before")+"-"+e),true)</script>`; return html(u.pathname === "/check-page" ? `<html><head>${tell}</head><body>${check}</body></html>` : `<html><head><title>Lamp</title>${tell}</head><body><p>One moment</p><script>setTimeout(()=>{document.title="Verify you are human";document.body.innerHTML=${JSON.stringify(check)}},100)</script></body></html>`); }
      case "/about-me": return html(shell(ld("249.00"), `<div class="price">$249</div>${buy}<script>document.title=[innerWidth+"x"+innerHeight,navigator.language,Intl.DateTimeFormat().resolvedOptions().timeZone,/PriceTrackPro/.exec(navigator.userAgent)?.[0]].join(" ")</script>`));
      case "/js-check": return html(shell("", `<div id="p"></div><script>setTimeout(()=>{document.title='Verify you are human';document.body.innerHTML='<p>Verify you are human</p>'},300)</script>`));
      case "/two-prices": return html(shell("", `<p class="alpha">$249</p><p class="beta">$279</p>${buy}`));
      case "/links": return html(shell(ld("249.00"), `<div class="price">$249</div><p><a href="/plain" style="display:block;width:300px;height:40px">Same store</a></p><p><button style="width:300px;height:40px">Add to cart</button></p><p><a href="/js-check" style="display:block;width:300px;height:40px">Check</a></p>`));
      default: {
        // Several products in one template. Their price area has unusual names and no price words the general rules know.
        const m = /^\/products\/(\d+)$/.exec(u.pathname); if (!m) return html("<html><title>Not found</title></html>", 404);
        const cents = 10_000 + Number(m[1]) * 1000, d = (cents / 100).toFixed(2), name = `Acme Lamp LX${m[1]}00`;
        return html(`<html lang="en-AU"><head><title>${name}</title><script type="application/ld+json">${JSON.stringify({ "@type": "Product", name, sku: m[1], offers: { "@type": "Offer", price: d, priceCurrency: "AUD" } })}</script></head><body><main><h1 class="lamp-name">${name}</h1>${layout.new ? `<section class="v2-panel"><b class="v2-total">$${d}</b></section>` : `<div class="lamp-box"><span class="lamp-amount">$${d}</span></div>`}<p>Ships from $15</p>${buy}</main></body></html>`);
      }
    }
  }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  return { host: `127.0.0.1:${(server.address() as AddressInfo).port}`, hits, layout, close: async () => { for (const r of open) r.destroy(); server.closeAllConnections(); await new Promise((r) => server.close(r)); } };
}
