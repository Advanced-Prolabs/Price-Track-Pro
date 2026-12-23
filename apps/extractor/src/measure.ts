import type { RenderedPrice } from "@ptp/engine";

/** Runs inside the page. Measures the text a shopper can see; changes nothing. */
export function measurePrices(): RenderedPrice[] {
  const out: RenderedPrice[] = [];
  const h1 = document.querySelector("h1")?.getBoundingClientRect();
  const walker = document.createTreeWalker(document.querySelector("main") ?? document.body, NodeFilter.SHOW_TEXT);
  const seen = new Set<Element>();
  while (walker.nextNode() && out.length < 60) {
    if (!/[$]|AUD/.test(walker.currentNode.textContent ?? "")) continue;
    let el = walker.currentNode.parentElement;
    for (let i = 0; i < 3 && el && !/\d/.test(el.innerText ?? ""); i++) el = el.parentElement;
    if (!el || seen.has(el)) continue;
    seen.add(el);
    const box = el.getBoundingClientRect(), css = getComputedStyle(el), text = (el.innerText ?? "").replace(/\s+/g, " ").trim();
    if (!text || text.length > 60 || box.width < 2 || box.height < 2 || css.visibility === "hidden" || Number(css.opacity) === 0) continue;
    if (el.closest("header,footer,nav,aside,[class*=related i],[class*=recommend i],[class*=carousel i]")) continue;
    let struck = false;
    for (let p: Element | null = el, i = 0; p && i < 4; p = p.parentElement, i++) if (getComputedStyle(p).textDecorationLine.includes("line-through")) struck = true;
    let ctx = el.parentElement;
    for (let i = 0; i < 2 && ctx && (ctx.innerText ?? "").length < text.length + 12; i++) ctx = ctx.parentElement;
    const top = box.top + scrollY;
    out.push({ text, context: (ctx?.innerText ?? text).replace(/\s+/g, " ").slice(0, 220), fontSize: Math.max(...[el, ...el.querySelectorAll("*")].map((e) => parseFloat(getComputedStyle(e).fontSize) || 0)), top, struck, nearHeading: h1 ? Math.abs(top - (h1.top + scrollY)) < 900 : top < 1200 });
  }
  return out;
}
