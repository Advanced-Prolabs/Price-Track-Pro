// Loaded into the tracker by the end-to-end tests: answers in place of Google's search service. The price is made up.
const real = globalThis.fetch, page = "https://www.jbhifi.com.au/products/delonghi-ecam45086t-eletta-explore-connect-fully-automatic-coffee-machine";
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  if (new URL(input instanceof Request ? input.url : input).hostname !== "discoveryengine.googleapis.com") return real(input, init);
  const q = JSON.parse(String(init?.body)) as { filter?: string }; if (!q.filter?.includes("jbhifi")) return Response.json({});
  const snippets = [{ snippet: "Was $1,599. Now $1,234. In stock." }];
  return Response.json({ results: [{ document: { derivedStructData: { link: page, title: "De'Longhi Eletta Explore Connect ECAM45086T - JB Hi-Fi", snippets } } }, { document: { derivedStructData: { link: "https://www.jbhifi.com.au/products/delonghi-ecam22110b", title: "De'Longhi Magnifica S ECAM22110B - JB Hi-Fi", snippets: [{ snippet: "Now $499." }] } } }] });
}) as typeof fetch;
