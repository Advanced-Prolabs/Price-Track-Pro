import type { LegalDocument } from "./types";
export const terms: LegalDocument = {
  title: "Terms and conditions", version: "0.1-draft",
  intro: "These terms are the agreement between you and us for using Price Track Pro. The [acceptable use rules](/legal/acceptable_use) form part of them. The [privacy policy](/legal/privacy) explains how we handle your personal information.",
  sections: [
    { title: "Who we are", body: [
      "Price Track Pro is provided by {{legal_name}} (ABN {{abn}}) of {{address}}. In these terms, “we” and “us” mean that business, and “you” means the person who holds the account.",
      "You can reach us at {{contact_email}}. If you have an account, you can also write to us from [Help and support](/support).",
    ] },
    { title: "What the service does", body: [
      "You give us links to product pages at online stores. We check the advertised price from time to time, keep a history of it, and tell you when it meets a condition you set.",
      "Price Track Pro is an information and monitoring tool. We do not sell the products, set or control any store’s prices, or act for any store. We are not connected with or endorsed by a store unless we say so. If you buy something, your contract is with the store.",
    ] },
    { title: "Your account", body: [
      "You must be at least 18 to open an account. You must confirm your email address, give accurate details and keep your password private. Tell us promptly if you think someone else has used your account.",
      "An account is for one person. You are responsible for what is done with your account, except where it happens because we did not take reasonable care.",
    ] },
    { title: "Free trial", body: [
      "The trial starts when you have confirmed your email address and chosen to start it. It lasts 30 days, and we show you the start and end dates. The trial limits are on the [pricing page](/pricing).",
      "We do not ask for payment details. The trial ends by itself and never turns into a paid plan. If you want to continue, you choose a plan and agree to pay for it as a separate step.",
      "Each person can have one trial. We may refuse or end a trial if we reasonably believe that someone is using more than one account to get extra trials. If you think we got that wrong, tell us and a person will look at it.",
      "We email you 7 days and 1 day before the trial ends. When it ends, checks and alerts stop. Your saved products stay in your account unless you delete them.",
    ] },
    { title: "Paid plans and billing", body: [
      "A paid plan is a subscription contract. It continues, and you are charged again, at the start of each billing period until you cancel. The [pricing page](/pricing) shows each plan’s price, billing period and limits. We show the total price again before you agree to pay.",
      "Prices are in Australian dollars. They include GST where GST applies. We do not add a surcharge for paying by card.",
      "You authorise us, through our payment provider, to charge your chosen payment method at the start of each billing period. We make an invoice or receipt available for each charge.",
      "If a payment fails, we tell you and give you a reasonable time, stated in that message, to fix it. If it is still unpaid after that, we may pause the paid service. We do not charge a late fee.",
      "We email you a reminder before each renewal. You can change plans. A move to a higher plan starts at once and we charge the difference for the rest of the period. A move to a lower plan starts at your next renewal. We show you the price and date before you confirm. If a lower plan has smaller limits, you may need to choose which products stay active.",
    ] },
    { title: "Cancelling", body: [
      "You can cancel a paid plan at any time, online, from the [Subscription page](/subscription). You do not need to call us or give a reason, and there is no cancellation fee.",
      "When you cancel, we do not charge you again. You keep the plan until the end of the period you have paid for, and then it stops.",
      "You can also delete your account from [Account settings](/settings). If you have a paid plan, cancel it first so that it is clear you will not be charged again.",
    ] },
    { title: "Refunds", body: [
      "If there is a problem with the service, you may be entitled to a remedy, including a refund, under the Australian Consumer Law. Nothing in this section limits that. See “Your consumer rights” below.",
      "We also refund you if we charged you by mistake, or charged you after you cancelled. If we stop the service or end your account when you have not seriously broken these terms, we refund the part of your payment that covers the unused time.",
      "If you change your mind part of the way through a period, you keep the service until the period ends and we do not normally refund that period.",
      "To ask for a refund, use [Help and support](/support) or email {{contact_email}}. We aim to answer within 5 business days. We send approved refunds to the payment method you used.",
    ] },
    { title: "What to know about prices", body: [
      "Each price we show is the advertised price found for that store at the time shown beside it. We usually read it on the store’s page. It can also come from a data feed, a product data company or one of our staff. It is not a quote, an offer or a guaranteed checkout price. We cannot make a store honour it. Check the price, stock, delivery cost and store’s terms before you buy.",
      ["Prices can change at any time after we check them.", "Delivery, coupons, member prices, trade-ins and choices such as size or colour can change what you pay.", "We compare the price information on a page and hold back readings that look wrong. Even so, we can misread a page, miss a change or match the wrong product.", "Stock information comes from the store’s page and can be out of date.", "A store’s “was” or recommended price is the store’s own claim. We do not check that it was ever charged."],
      "If you see a wrong price or a wrong product match, please report it. We will look into it and correct our records where needed.",
    ] },
    { title: "Limits on monitoring", body: [
      "The checking times on the pricing page are the most often we check. The actual time between checks can be longer. For example, we slow down when a store limits us, when we are busy and when a check fails.",
      "Some stores do not allow automated checks. We follow their instructions to automated visitors and we do not try to get around a block. We may refuse a link, or stop checking a store, for that reason. A store can also change its website in a way that stops us reading it until we make a fix.",
      "You can add a link before we know whether we can read it. We then show whether the page is being checked, is waiting for a confirmed price or cannot be checked. We show the time of the last confirmed price, so that you can see if checks have stopped.",
    ] },
    { title: "Capturing a price yourself", body: [
      ["Some stores do not allow automatic checks. You can use our browser extension to send us one product page that you have open. We never visit the store for you when you do.", "These products are not monitored automatically. The price is as old as your last capture, and we show its date. A new price or an alert needs a new capture.", "Capture only pages that you may open, for your own use, and follow the store’s own terms. Do not capture pages that show private information, and do not change a page before you capture it.", "Your agreement is with us. It does not give us or you the store’s permission for automatic access, and we do not treat it that way.", "We may stop capture for a store at any time, for example when the store asks us to."],
    ] },
    { title: "Alerts", body: [
      "We send alerts in the app and by email. SMS is available on some plans, for Australian mobile numbers that you have verified. SMS alerts have a monthly limit shown on your plan, and they stop for the month when you reach it.",
      "Alerts depend on when a check happens and on email and phone networks. They can be late or fail to arrive. Do not rely on an alert alone for a purchase where timing or price is critical.",
      "You choose which alerts you get and can turn them off in [Account settings](/settings). You get your price alerts whether or not you agree to marketing.",
    ] },
    { title: "Price history", body: [
      "Our history starts when we first confirmed a price for any customer. It is not the full history of a product, and there can be gaps. “Lowest” and “highest” mean the lowest and highest price that we observed in the period shown.",
      "Customers who track the same product share one price history. It does not show who is tracking a product. Because it is shared, confirmed price records stay after you stop tracking a product or delete your account. They are not linked to you.",
    ] },
    { title: "Using the service fairly", body: ["You must follow the [acceptable use rules](/legal/acceptable_use). In short, add only links to public product pages, do not try to feed us false prices, and do not try to break, overload or copy the service."] },
    { title: "Ownership", body: [
      "We own or have permission to use the software, design and content that make up Price Track Pro. You may use them for your own use while you have an account. Product names, images and trade marks belong to their owners.",
      "You keep any rights you have in what you give us, such as the names you choose and the messages you write. You allow us to use the links you add to run the service, including the shared price history. We use everything else you give us only as the [privacy policy](/legal/privacy) says.",
    ] },
    { title: "Other websites", body: ["Links to stores take you to websites that we do not run. The store is responsible for its website, products, prices and privacy practices."] },
    { title: "Availability and changes to the service", body: [
      "We take reasonable care to keep the service working, but it will sometimes be unavailable, for example during maintenance or a fault at a supplier.",
      "We may improve or change features. If a change would noticeably reduce what you get from a plan you have paid for, we tell you at least 30 days before it happens, unless we must act sooner for security or legal reasons. You can then cancel and we refund the unused part of what you paid.",
    ] },
    { title: "Your consumer rights", body: [
      "Our services come with guarantees that cannot be excluded under the Australian Consumer Law. These include that we provide the service with due care and skill, that it is reasonably fit for a purpose you told us about, and that we provide it within a reasonable time when no time is set.",
      "For a major failure with the service, you are entitled to cancel your contract with us and to a refund for the unused portion, or to compensation for its reduced value. If a failure is not a major one, you are entitled to have it fixed in a reasonable time. If we do not do that, you can cancel and get a refund for the unused portion. You are also entitled to compensation for any other reasonably foreseeable loss or damage from a failure in the service.",
      "Nothing in these terms excludes, restricts or changes a right or remedy that the law does not allow us to exclude, restrict or change.",
    ] },
    { title: "Responsibility for loss", body: [
      "We are responsible for loss that you suffer because we break these terms, fail to meet a consumer guarantee or do not take reasonable care, if the loss was reasonably foreseeable.",
      "We are not responsible for loss to the extent that it was caused by something other than our failure. Examples are a store changing or refusing to honour a price, a fault in a phone network, or your not checking the price with the store before you bought. This does not apply where we should reasonably have prevented the loss.",
      "If you use the service for a business, and it is not of a kind ordinarily acquired for personal, domestic or household use, then to the extent that the law allows and it is fair and reasonable, our liability for failing to meet a consumer guarantee is limited to supplying the service again or paying the cost of having it supplied again.",
      "You are responsible to us in the same way for reasonably foreseeable loss that we suffer because you break these terms. Each of us must take reasonable steps to reduce our own loss.",
    ] },
    { title: "Pausing or ending an account", body: [
      "You can stop using the service, cancel or delete your account at any time.",
      "We may pause or end your account if you seriously or repeatedly break these terms, if you do not pay after we have given you time to fix it, or if the law requires it. We tell you why and give you a reasonable chance to put it right first. We may act straight away if we reasonably need to in order to prevent harm, fraud or a security risk. In that case we tell you as soon as we can.",
      "You can ask us to review the decision. We explain above when we refund the unused part of a payment.",
    ] },
    { title: "Changes to these terms or prices", body: [
      "We may change these terms for a good reason, such as a new feature, a change in the law or a change in our costs. We email you at least 30 days before a change that could disadvantage you or a price increase. The new price starts from your next billing period after that notice.",
      "If you do not agree, you can cancel before the change starts. If the change starts during a period you have already paid for, we refund the unused part. Where we need your agreement to a new version, we ask you for it. We keep a record of the version you accepted and when.",
    ] },
    { title: "Complaints", body: [
      "Please tell us first, so that we can try to fix it. Use [Help and support](/support) and choose “A complaint”, or email {{contact_email}}. We aim to reply within 2 business days and to give you an answer within 15 business days. If we need longer, we tell you why.",
      "You do not have to come to us first. You can contact your state or territory consumer protection agency at any time, and you may be able to go to a small claims court or tribunal. The [ACCC website](https://www.accc.gov.au/) explains your options. For a privacy complaint, see the [privacy policy](/legal/privacy).",
    ] },
    { title: "Law and other matters", body: [
      "The law of {{state}}, Australia, applies to these terms. Either of us can take a dispute to the courts and tribunals there. This does not take away any right you have to use a court or tribunal, or the protection of a law, where you live.",
      "If part of these terms cannot be enforced, the rest still applies. If one of us does not act on a breach straight away, that does not give up the right to act later. We may transfer this agreement to a business that takes over the service if your rights are not reduced. We tell you first, and you can cancel.",
    ] },
  ],
};
