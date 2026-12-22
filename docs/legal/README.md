# Legal and privacy documents

**Everything here, and every page under `/legal` on the website, is a draft. An Australian-qualified lawyer has not reviewed it. It is not legal advice, and it does not certify the service. Do not launch until a lawyer has approved it.**

Law and supplier facts were checked on 22 December 2026 against the code at commit `635e352`.

| File | What it is |
|---|---|
| [assessment.md](assessment.md) | Which Australian rules apply and what they mean for this service, with sources |
| [compliance-checklist.md](compliance-checklist.md) | What is done, what is missing and who has to act |
| [data-register.md](data-register.md) | What personal information is held, for how long, by which suppliers and in which countries |
| [breach-response.md](breach-response.md) | What to do when personal information may have been exposed |
| [privacy-requests.md](privacy-requests.md) | How to answer requests for access, correction and deletion, and complaints |

The customer documents are in `apps/web/src/app/(site)/legal/_documents`: terms and conditions (including refunds), privacy policy and acceptable use.

## Facts still needed from the owner

These are shown as highlighted gaps on the website. Search the documents for `{{`.

- Legal name of the business, ABN, street address and postal address
- State or territory for the governing law
- Email addresses for support, privacy, complaints, security and retailers. One address can do several jobs.
- Whether the business is registered in Australia, and whether it is registered for GST
- The reply times you can keep. The drafts suggest 2 and 5 business days to reply and 15 business days to resolve.
- The website hosting region, the backup period and the countries in the Stripe agreement

The drafts assume an Australian business that sells to consumers in Australia. If it is registered elsewhere, Australian consumer, privacy and spam law will still usually apply to Australian customers, but the entity details, tax, governing law and SMS sender registration need another look.

## How to publish a new version

1. Change the text and its `version` in `_documents`. Once anyone has accepted a version, never edit that version's text. Git keeps the old wording as evidence.
2. Have the lawyer approve it. Record the lawyer's name and the date.
3. Deploy the website first. Then publish the same version number in `legal_documents`. The page shows a red notice while the two differ.
4. Drop `-draft` from the version only when the lawyer has approved it and no `{{` gaps remain. The draft notice stays until both are true.
5. Give at least 30 days' notice of a change that could disadvantage customers, as the terms promise.
