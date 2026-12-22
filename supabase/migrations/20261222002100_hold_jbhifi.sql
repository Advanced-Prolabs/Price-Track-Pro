-- JB Hi-Fi's published rules for automated visitors (https://www.jbhifi.com.au/agents.md, read 22 December 2026) say that
-- server requests and hosted browsers must identify themselves with Web Bot Auth, which signs each request.
-- The extractor does not sign requests yet, so checks stay off until it does or the store agrees to them.
update public.retailer_access_policies ap set access = 'restricted', terms_url = 'https://www.jbhifi.com.au/agents.md',
  review_note = 'The store requires automated visitors to sign their requests (Web Bot Auth). Not supported yet, so checks are off.'
from public.retailers r where r.id = ap.retailer_id and r.name = 'JB Hi-Fi' and ap.access = 'unreviewed';
