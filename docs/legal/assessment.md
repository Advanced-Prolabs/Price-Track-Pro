# Legal and privacy assessment

Draft for review by an Australian-qualified lawyer. Checked on 22 December 2026. "Source" links are to official sites unless marked as commentary.

## The five things that matter most

1. **Treat alerts as commercial messages.** A price alert names a store and links to a page about a product, so a regulator could see it that way. Opt-outs that work without signing in are now built. The business name and contact details must still be filled in, and the SMS sender set up, before launch.
2. **Store access is the largest unresolved legal risk.** No store's website terms have been reviewed. Customers can now track a link from any store, and a page at a store nobody has reviewed can be opened up to once an hour. The code respects robots.txt and blocks, but that does not settle whether a store's terms forbid automated checks.
3. **Subscription rules change on 1 July 2027.** The new law sets rules for what customers see at the point of sale, for ongoing notices and for online cancellation. Build billing to that standard now.
4. **Do not rely on the small business exemption.** Follow the Australian Privacy Principles (APPs) from the start.
5. **Consumers must keep their full rights.** The terms do not cap liability to consumers, because consumer guarantees cannot be excluded and a "no liability" term can itself be misleading.

## 1. Privacy Act 1988 and the Australian Privacy Principles

**Does it apply?** A business with turnover of $3 million or less is generally exempt, with exceptions such as trading in personal information. The business can also opt in ([OAIC, small business](https://www.oaic.gov.au/privacy/privacy-guidance-for-organisations-and-government-agencies/organisations/small-business)). The brief requires the APPs as the baseline, and the privacy policy says we follow them. Once that promise is published, breaking it could also be misleading conduct under consumer law, even if the exemption applies.

| Principle | What it needs here | Position |
|---|---|---|
| APP 1, openness | A free, clear policy covering collection, use, access, complaints and overseas countries ([OAIC, APP 1](https://www.oaic.gov.au/privacy/australian-privacy-principles/australian-privacy-principles-guidelines/chapter-1-app-1-open-and-transparent-management-of-personal-information)) | Drafted |
| APP 1.7 to 1.9, automated decisions | In force since **10 December 2026**. The policy must describe computer-made decisions that could significantly affect a person ([OAIC fact sheet](https://www.oaic.gov.au/__data/assets/pdf_file/0021/269013/APP-1.7-1.9-Transparency-Obligation-Fact-Sheet.PDF)) | Trial eligibility and limits probably fall below the threshold. Disclosed anyway, as the OAIC suggests when in doubt. |
| APP 2, anonymity | Let people deal with us without a name where practicable | Name is optional; public pages need no account |
| APP 3 and 5, collection and notice | Collect only what is needed, and say why at the time | Collection is lean. Sign-up shows a short notice. Add the business name when it is known. |
| APP 6, use | Use only for the stated purpose | Shared price history holds no customer link |
| APP 7, direct marketing | A simple opt-out. The Spam Act covers email and SMS. | Off by default |
| APP 8, overseas | Take reasonable steps before disclosing overseas. We usually stay responsible for the recipient. A supplier under tight contractual control may be a "use" instead ([OAIC, APP 8](https://www.oaic.gov.au/privacy/australian-privacy-principles/australian-privacy-principles-guidelines/chapter-8-app-8-cross-border-disclosure-of-personal-information)) | See the [data register](data-register.md). Supplier agreements are not signed yet. |
| APP 11, security and deletion | Protect it; destroy or de-identify it when no longer needed | Security is strong. Most records now have an end date; inactive accounts, invoices and the staff log do not. |
| APP 12 and 13, access and correction | A business must answer within a reasonable period ([APPs](https://www.oaic.gov.au/privacy/australian-privacy-principles/read-the-australian-privacy-principles)). We set 30 days. | Mostly self-service |

**Other privacy law**

- **Being sued directly.** People have been able to sue for serious invasions of privacy since 10 June 2025. The OAIC says this reaches beyond the bodies covered by the Privacy Act ([OAIC](https://www.oaic.gov.au/privacy/your-privacy-rights/more-privacy-rights/statutory-tort-for-serious-invasions-of-privacy)).
- **Children's code.** The Children's Online Privacy Code was registered on 10 December 2026 and starts on **10 December 2027** ([OAIC](https://www.oaic.gov.au/news/media-centre/landmark-code-sets-new-standard-for-childrens-online-privacy)). It turns on whether children are likely to use the service. We expect this one to fall outside, because it is a paid shopping tool for adults, but OAIC scope guidance is still coming. The terms and sign-up set a minimum age of 18.
- **More reform is coming.** An exposure draft of 31 August 2026 proposes a "fair and reasonable" test, a 72-hour breach deadline and more. It does not remove the small business exemption and had not been introduced when that commentary was written ([Russell Kennedy, commentary](https://www.russellkennedy.com.au/insights-events/insights/privacy-reform-tranche-2-arrives-major-changes-proposed-key-reforms-still-missing)). Check its status before launch.

## 2. Notifiable Data Breaches scheme

It covers organisations that the Privacy Act covers. If a breach is likely to cause serious harm and that cannot be prevented, tell the OAIC and the people affected as soon as practicable. A suspected breach must be assessed within 30 calendar days at most. We can also be responsible for a breach at an overseas supplier ([OAIC](https://www.oaic.gov.au/privacy/notifiable-data-breaches/preventing-preparing-for-and-responding-to-data-breaches/data-breach-preparation-and-response/part-4-notifiable-data-breach-ndb-scheme)). See [breach-response.md](breach-response.md).

## 3. Australian Consumer Law

It is Schedule 2 of the Competition and Consumer Act 2010.

- **Misleading claims.** "Lowest price", "confirmed", "was" prices and claims about stores or accuracy must be true and supportable. The app shows when a price was read and calls records "the lowest we have seen". Keep that wording. Never publish an accuracy percentage without a measured test.
- **Consumer guarantees.** Services must be provided with due care and skill. A customer with a major problem can cancel and get money back. Terms or staff statements that deny this are unlawful ([ACCC](https://www.accc.gov.au/business/problem-with-a-product-or-service-you-sold/repair-replace-refund-cancel)). The ACCC also says that a term denying responsibility for foreseeable extra loss is misleading, and that limits on remedies are open only for things not used personally ([ACCC guide](https://www.accc.gov.au/system/files/Consumer%20guarantees%20-%20A%20guide%20for%20businesses%20and%20legal%20practitioners.pdf)). That is why only business use has a limit in the terms.
- **Unfair contract terms.** An unfair term in a standard contract is void. The law gives one-sided variation as an example ([ACL ss 23 to 25](https://classic.austlii.edu.au/au/legis/cth/consol_act/caca2010265/sch2.html)). The draft terms therefore give 30 days' notice of bad changes, a right to cancel and a refund of unused time, and they give reasons before an account is closed.
- **Prices.** Show the full price including GST wherever a plan price appears.

### New rules from 1 July 2027

The [Competition and Consumer Amendment (Unfair Trading Practices) Act 2026](https://www.legislation.gov.au/C2026A00064/asmade/2026-07-02/text/original/pdf) (No. 64 of 2026) starts on 1 July 2027.

| Section | Rule | What billing must do |
|---|---|---|
| 28B | No manipulation or unreasonable distortion of a customer's choices that causes detriment | No guilt messages, hidden options or fake urgency, above all when cancelling |
| 48A | Show any per-transaction charge prominently beside the base price | Show one total. Add no fees. |
| 48B | A contract with recurring charges, or a free or discounted start that rolls into them, is a subscription contract | Paid plans are covered. Our trial should not be on its own, because nothing follows automatically. |
| 48D | Beside the point of agreement, say that it is a subscription contract, what the customer will owe, the period, how it renews, any notice needed and how to end it | Put this next to the Subscribe button |
| 48E | Give prescribed information at prescribed times. **The regulations that set the content and timing were not found.** | Build reminder emails with adjustable timing. Watch for the regulations. |
| 48F | Ending must be easy to find and straightforward. If customers can sign up online, they must be able to end it online. | Cancel button on the Subscription page, with no call and no extra steps |

Older contracts come under sections 48E and 48F when they renew or change, so subscribers who join before July 2027 will be covered soon after. The maximum company penalty rises from at least $50 million to at least $100 million ([Parliamentary Library](https://www.aph.gov.au/Parliamentary_Business/Bills_Legislation/bd/bd2526/26bd058)).

## 4. Spam Act 2003, Spam Regulations 2021 and SMS

**Is a price alert "commercial"?** A message is commercial if *one* of its purposes, judged also by what it links to, is to advertise or promote goods or a supplier ([Spam Act s 6](https://classic.austlii.edu.au/au/legis/cth/consol_act/sa200366/s6.html)). A message of [no more than factual information](https://www.legislation.gov.au/C2004A01214/2016-03-10/2016-03-10/text/original/epub/OEBPS/document_1/document_1.html) is partly exempt (Schedule 1, clause 2, read in a 2016 compilation). "X is $949 at Store Y" is arguably factual. "New lowest price", a percentage saving or "choose a plan" is less clearly so. Trial-ending emails promote our own plans.

**Decision for the design:** give all price alerts and trial reminders the full protections. This costs little and removes the argument. Lawyer to confirm.

| Rule | Applies to | Position |
|---|---|---|
| Consent, express or reasonably inferred | Alerts, marketing | Alerts are set up by the customer. SMS has a separate recorded consent. Marketing is off by default. |
| Say clearly who sent it, with contact details valid for 30 days | All of them | Built. **Empty until the owner fills in** `business_name` and `business_contact`. |
| Working unsubscribe, valid for 30 days and acted on within [5 business days](https://www.acma.gov.au/avoid-sending-spam) | Alerts and marketing | Built: a link in alert and reminder emails, and STOP or a link in SMS |
| Unsubscribing must not need an account sign-in, extra personal details, a fee or a premium number ([Spam Regulations 2021 s 7](https://classic.austlii.edu.au/au/legis/cth/num_reg_es/sr2021202100285191.html)) | Alerts and marketing | Met for alerts and reminders. Marketing sending does not exist yet. |

**SMS sender name.** Since 1 July 2026, a text from an unregistered sender name shows as "Unverified", grouped with possible scams. Register the name through the message provider before launch. With an ABN, the name must link clearly to the business. A normal phone number needs no registration, and also lets people reply STOP ([ACMA](https://www.acma.gov.au/sending-text-messages-your-business-or-organisation-name)). **Recommendation:** start with an Australian number that can receive replies.

## 5. Tax

- Charge GST only if the business is registered for it. It must register within 21 days of GST turnover reaching $75,000 ([ATO](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/registering-for-gst)). The database marks plan prices as including GST. If the business is not registered, the website must not say "includes GST".
- A registered business must give a tax invoice for sales over $82.50 or when asked, within 28 days. It needs the words "tax invoice", the business name, ABN, date, description, price and GST ([business.gov.au](https://business.gov.au/finance/payments-and-invoicing/how-to-invoice)). A business not registered must not use those words.
- Keep most records for 5 years, and company records for 7 ([ATO](https://www.ato.gov.au/businesses-and-organisations/preparing-lodging-and-paying/record-keeping-for-business/overview-of-record-keeping-rules-for-business)).

## 6. Card payments

- Surcharges on eftpos, Mastercard and Visa ended on 1 October 2026 ([RBA](https://www.rba.gov.au/payments-and-infrastructure/review-of-retail-payments-regulation/2026-03/conclusions-paper/faqs/)). The terms promise none.
- Card details should go only to the payment provider's own page, never to our servers.
- The trial asks for no card and cannot turn into a paid plan. Keep it that way.

## 7. Store websites, copyright and access

This area is less settled, and needs specific legal advice.

- **Prices as facts.** In [IceTV v Nine](https://cdn.hcourt.gov.au/assets/publications/judgment-summaries/2009/hca14-2009-04-22.pdf) the High Court found that copying time and title information from a TV schedule did not infringe copyright. That supports recording bare prices. It does not cover photos, descriptions or reviews. The database stores an image address, and a product title. No store image is displayed today. Do not display or copy images without permission.
- **Website terms.** A store's terms may forbid automated access. Whether they bind a visitor who never clicked "agree" depends on the facts. The brief says to follow them, so someone must read them for each store. JB Hi-Fi is switched off, because its published rules require automated visitors to sign their requests. Every other store, including the other four named ones, is marked "unreviewed", and the app still checks an unreviewed store unless `reviewed_stores_only` is turned on. **Recommendation:** turn it on for launch. Frequent visits make a complaint more likely, so keep the hourly limit on unreviewed stores, or lengthen it. An administrator can change it for each store, with a reason.
- **Getting around controls.** Doing so could raise criminal computer-access law and other claims. The checker identifies itself, follows robots.txt, stops when refused and does not solve CAPTCHAs. **Never add features that hide the checker or defeat blocks.** An earlier request for this project asked for that; the current brief forbids it.
- **Refusals.** After a refusal the checker waits, then may try again under the same name. The wait is set for each store. It is 24 hours by default, doubles after each further refusal and is never more than 30 days. At a store nobody has reviewed, three refusals in a row stop it until a person decides. The Good Guys refused once on 22 December 2026 and answered later that day, so it is open again as "unreviewed". Trying again after a refusal is a question for the lawyer.
- **Cookie notices and page movement.** At the owner's request, the browser now accepts ordinary cookie notices, moves the pointer and scrolls so that pages load. It keeps a store's cookies in memory for up to a day, leaves out known robot-check cookies, and still gives its own name. Accepting agrees to a store's choices on our behalf; declining is the lower-risk default.
- **Prices that customers capture.** At stores we can't check, a customer can open a product page themselves and send us a cleaned copy with a browser extension. They agree first and press a button each time. We record the price for that customer only, and learn how the store's pages are built for everyone. Their agreement is not the store's permission. The store's terms may still bind the customer, and the store could say that we help customers get around its refusal. Keeping a page copy for 7 days, or up to 14, also raises copyright. Supabase's rule below may cover this too. **Recommendation:** do not offer capture to the public until a lawyer has answered question 9.
- **Our hosting suppliers' rules.** Supabase's [acceptable use policy](https://supabase.com/aup), section 2.3, bans storing or processing scraped data collected in breach of a site's terms or robots.txt, or without explicit authorisation. Read plainly, that covers price history from stores that have not agreed, so Supabase could suspend the account that holds all customer records. Ask Supabase in writing, get store permission or use feeds. Vercel's [fair use guidelines](https://vercel.com/docs/limits/fair-use-guidelines) never allow scrapers, so the reader must not run there. Check Render's rules before using it.
- **Feeds and data companies.** None is connected. An administrator must write down why each may be used. Check that its terms allow showing prices to paying customers and keeping history.
- **Personal information on pages.** Seller names or reviews can be personal information. The engine keeps product fields only. Diagnostic records are deleted after 30 days.
- **Names and logos.** Use store names only to identify the store. Do not suggest endorsement.

## 8. Questions for the lawyer

1. Is a price alert a commercial message, and is it enough that the customer set it up?
2. For each launch store, do its terms allow this use? Is written permission needed? Is "unreviewed" an acceptable basis for checking any store, up to once an hour? May the checker try again after a refusal, by default a day later, and accept a store's cookie notice?
3. Is the liability section fair and enforceable for consumers and for small businesses?
4. Are the change, suspension and refund sections safe under the unfair terms rules?
5. Can we keep a coded email address after deletion to stop repeat trials, and for how long?
6. Should proof of acceptance be kept after an account is deleted? It is deleted now, which suits privacy but loses contract evidence.
7. Does the Children's Online Privacy Code apply?
8. Which business entity, state law and insurance fit this service?
9. Customer capture: do a store's terms bind the customer who captures? Could we be liable for helping customers get around a store's refusal? May we keep the page copy for up to 14 days, and learn from it how the store's pages are built?
