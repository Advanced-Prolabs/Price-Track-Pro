/** Functions that Chrome copies into the open product page. Each stands alone: it can't use anything outside itself. */
export interface Seen { url: string; method: string; status: number; signedIn: boolean; body: unknown }

export function readPage(): { url: string; title: string; html: string; password: boolean } {
  return { url: location.href, title: document.title, html: document.documentElement.outerHTML, password: [...document.querySelectorAll<HTMLInputElement>("input[type=password]")].some((i) => i.offsetParent !== null) };
}
/**
 * Listens to the page's own requests while it loads, and keeps the JSON answers that can be about a product. Nothing is
 * asked for again and nothing is changed. Headers are never kept: only whether one of them was a sign-in or a key.
 */
export function listen(name: string, skip: string) {
  const w = window as unknown as Record<string, unknown> & { fetch: typeof fetch }; if (w[name]) return;
  const seen: Seen[] = [], state = { seen, busy: 0, last: performance.now() }, no = new RegExp(skip, "i"), secret = /auth|token|session|csrf|xsrf|api-?key|secret/i, MAX = 400_000;
  Object.defineProperty(w, name, { value: state, enumerable: false });
  const wanted = (raw: string, method: string) => { try { const u = new URL(raw, location.href); return u.protocol === "https:" && !no.test(u.pathname) && (method === "GET" || method === "POST" && /graphql|search|query|product|price/i.test(u.pathname)) ? u.href : null; } catch { return null; } };
  const keep = (url: string, method: string, status: number, signedIn: boolean, text: string) => { if (seen.length < 80 && text.length <= MAX && /^\s*[[{]/.test(text)) try { seen.push({ url, method, status, signedIn, body: JSON.parse(text) }); } catch { /* not data */ } };
  const ask = w.fetch;
  w.fetch = async function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
    state.last = performance.now(); state.busy++;
    try {
      const r = await ask.call(this ?? window, input, init);
      try {
        const q = input instanceof Request ? input : null, method = (init?.method ?? q?.method ?? "GET").toUpperCase(), url = wanted(q ? q.url : String(input), method);
        if (url && r.ok && /json|javascript|text\/plain/i.test(r.headers.get("content-type") ?? "") && Number(r.headers.get("content-length") ?? 0) <= MAX) {
          const signedIn = [...new Headers(init?.headers ?? q?.headers).keys()].some((k) => secret.test(k)); void r.clone().text().then((t) => keep(url, method, r.status, signedIn, t), () => {});
        }
      } catch { /* the page goes on as if we weren't here */ }
      return r;
    } finally { state.busy--; state.last = performance.now(); }
  };
  const P = XMLHttpRequest.prototype, open = P.open, send = P.send, head = P.setRequestHeader, about = new WeakMap<XMLHttpRequest, { method: string; url: string; signedIn: boolean }>();
  P.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) { about.set(this, { method: String(method).toUpperCase(), url: String(url), signedIn: false }); return (open as (...a: unknown[]) => void).call(this, method, url, ...rest); } as typeof P.open;
  P.setRequestHeader = function (k: string, v: string) { const a = about.get(this); if (a && secret.test(k)) a.signedIn = true; return head.call(this, k, v); };
  P.send = function (body?: Document | XMLHttpRequestBodyInit | null) {
    const a = about.get(this); state.busy++; state.last = performance.now();
    this.addEventListener("loadend", () => {
      state.busy--; state.last = performance.now(); const url = a && wanted(a.url, a.method); if (!url || this.status < 200 || this.status >= 300) return;
      try { keep(url, a.method, this.status, a.signedIn, this.responseType === "json" ? JSON.stringify(this.response) : this.responseType === "" || this.responseType === "text" ? this.responseText : ""); } catch { /* not readable */ }
    }, { once: true });
    return send.call(this, body);
  };
}
/** What was heard so far, and whether the page has gone quiet. */
export function heard(name: string): { seen: Seen[]; quiet: boolean } | null {
  const s = (window as unknown as Record<string, { seen: Seen[]; busy: number; last: number } | undefined>)[name];
  return s ? { seen: s.seen, quiet: document.readyState === "complete" && performance.now() - s.last > 900 } : null;
}
