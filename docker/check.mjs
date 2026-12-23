// Runs inside the price reader's container: node check.mjs. Proves that the browser opens a page, and that home addresses are refused.
import { readFileSync } from "node:fs";
const headers = { authorization: `Bearer ${readFileSync("/token/value", "utf8")}`, "content-type": "application/json" };
const read = async (url) => (await fetch("http://127.0.0.1:8080/v1/extract", { method: "POST", headers, body: JSON.stringify({ url, order: ["browser"] }) })).json();
let bad = 0; const expect = (what, ok, got) => { console.log(`${ok ? "ok" : "FAILED"}  ${what}`); if (!ok) { bad++; console.log(JSON.stringify(got).slice(0, 600)); } };
const page = await read("https://example.com/"); expect("opens a page in the browser", page.httpStatus === 200, page);
// The hidden and the visible browser, looked at from the inside. example.com has no product, so no price is right.
for (const visible of [false, true]) { const r = await (await fetch("http://127.0.0.1:8080/v1/diagnose", { method: "POST", headers, body: JSON.stringify({ url: "https://example.com/", visible }) })).json(), v = r.report; expect(`looks inside a ${visible ? "visible" : "hidden"} browser`, v?.outcome === "unread" && v.visible === visible && v.traits?.app === "PriceTrackPro 1.0" && v.requests.length > 0 && r.rules === null, r); }
for (const url of ["http://192.168.1.1/", "http://10.0.0.1/", "http://172.17.0.1/", "http://host.docker.internal/", "http://gateway.docker.internal/", "http://127.0.0.1:8080/health", "http://169.254.169.254/"]) { const r = await read(url); expect(`refuses ${url}`, r.httpStatus === null && JSON.stringify(r.result).includes("unsafe_url"), r); }
expect("has no database address", !Object.keys(process.env).some((k) => k.startsWith("DATABASE")), null);
process.exitCode = bad ? 1 : 0;
