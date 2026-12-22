import type { LegalDocument } from "./types";
export const acceptableUse: LegalDocument = {
  title: "Acceptable use", version: "0.1-draft",
  intro: "These rules keep price records trustworthy and treat stores fairly. They form part of the [terms and conditions](/legal/terms).",
  sections: [
    { title: "Links you add", body: ["Add only links to product pages that anyone can open without signing in.", ["Do not add links to accounts, orders, baskets, private sales, paid content or internal systems.", "Do not add a link that contains a password, a sign-in token or somebody’s personal information.", "Do not use the service to watch a person, or anything other than products for sale."]] },
    { title: "Price records", body: ["Other customers rely on the shared price history.", ["Do not create, change or submit a page in order to put a false price into our records.", "Do not report a price or a product match as wrong when you know it is right."]] },
    { title: "The service itself", body: [["Do not try to get into another person’s account or data.", "Do not get around plan limits, security controls or limits on how often you can use a feature.", "Do not open extra accounts to get more free trials.", "Do not overload the service, or use it to send traffic to a store’s website.", "Do not copy our price history in bulk, resell it, or give other people access through your account, unless we have agreed in writing. You can always download your own data."]] },
    { title: "Testing our security", body: ["If you find a security problem, tell us at {{security email}}. Do not look at, change or keep other people’s information. We will not take action against you for honest, careful research that follows this rule."] },
    { title: "If these rules are broken", body: ["We may remove a link, limit a feature, or pause or end an account. The [terms](/legal/terms) explain when we warn you first, how to ask for a review and when we give a refund."] },
    { title: "Stores", body: ["If you run a store and want us to stop or slow down our checks, see [Information for retailers](/bot) or write to {{retailer contact email}}."] },
  ],
};
