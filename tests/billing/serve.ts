import { FakeStripe } from "./fake-stripe";
// Used by the browser tests. The site under test runs on port 3000.
const f = new FakeStripe("whsec_test"); f.webhookUrl = "http://127.0.0.1:3000/api/webhooks/stripe";
await f.start(8095);
