# Legal and privacy documents

**Everything here, and every page under `/legal` on the website, is a draft. An Australian-qualified lawyer has not reviewed it. It is not legal advice, and it does not certify the service. Do not launch until a lawyer has approved it.**

Law and supplier facts were checked on 22 December 2026. The documents describe the code at commit `af5254b`, from 23 December 2026.

| File | What it is |
|---|---|
| [assessment.md](assessment.md) | Which Australian rules apply and what they mean for this service, with sources |
| [compliance-checklist.md](compliance-checklist.md) | What is done, what is missing and who has to act |
| [data-register.md](data-register.md) | What personal information is held, for how long, by which suppliers and in which countries |
| [breach-response.md](breach-response.md) | What to do when personal information may have been exposed |
| [privacy-requests.md](privacy-requests.md) | How to answer requests for access, correction and deletion, and complaints |

The customer documents are in `apps/web/src/app/(site)/legal/_documents`: terms and conditions (including refunds), privacy policy and acceptable use.

## Business details

The owner asked for made-up details for now, which can be edited. The legal pages read the legal name, ABN, address, state and contact email from one record that staff edit in the admin Configuration area (`business_details()`). Made-up values are highlighted, with a notice, until someone replaces them.

**Before launch, the owner must:**

- Replace every made-up detail with the real one. Trading or sending messages under a made-up name or ABN is not allowed.
- Confirm that the state is the right governing law. The pages use the business's state.
- Confirm the promises in the text: a first reply to complaints within 2 business days, refund answers and privacy confirmations within 5, complaint answers within 15, and backups replaced within about 7 days.
- Confirm the countries named for Stripe against its agreement.
- Decide whether one contact email is enough for support, privacy, complaints, security and stores. The pages use it for all of them.

Once customers have accepted a version, changing the legal name, ABN or state changes the words they agreed to. Publish a new version when that happens.

The drafts assume an Australian business that sells to consumers in Australia. If it is registered elsewhere, Australian consumer, privacy and spam law will still usually apply to Australian customers, but the entity details, tax, governing law and SMS sender registration need another look.

## How to publish a new version

1. Change the text and its `version` in `_documents`. Once anyone has accepted a version, never edit that version's text. Git keeps the old wording as evidence.
2. Have the lawyer approve it. Record the lawyer's name and the date.
3. Deploy the website first. Then publish the same version number in `legal_documents`. The page shows a red notice while the two differ.
4. Drop `-draft` from the version only when the lawyer has approved it and no business detail is a placeholder.
5. Give at least 30 days' notice of a change that could disadvantage customers, as the terms promise.
