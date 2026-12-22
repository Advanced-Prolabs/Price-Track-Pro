# Data breach response plan

Draft for legal review. Fill in the names before launch and practise it once a year.

A data breach is any loss of personal information, or any access or disclosure that was not authorised. Examples are a leaked key, one customer seeing another's products, an email sent to the wrong person, or a supplier telling us it was broken into.

| Role | Person | Contact |
|---|---|---|
| Decides and leads | {{owner}} | {{phone}} |
| Technical | {{name}} | {{phone}} |
| Privacy contact | {{name}} | {{phone}} |
| Lawyer | {{firm}} | {{phone}} |
| Insurer, if any | {{insurer}} | {{phone}} |

## 1. Contain it: at once

- Write down the time you found out. The assessment clock starts when you suspect a breach.
- Stop the leak: turn off the feature or put the site in maintenance mode, replace exposed keys (Supabase, Resend, Twilio, Stripe, Render), end sessions, suspend the account involved.
- Save evidence **before** it expires. Supabase logs last 1 day on the free plan and 7 on Pro. Do not wipe anything.
- Tell the leader. Do not discuss it publicly.

## 2. Assess it: aim for 3 days, never more than 30

Answer these in writing:

1. What information, how many people, and who may have it?
2. Was it protected, for example by encryption or hashing?
3. Could it cause serious harm: fraud, scams, stalking, embarrassment or distress? Consider what someone's tracked products reveal, and a mobile number together with an email address.
4. Has our action removed the likely risk of serious harm?

If serious harm is more likely than not, and we cannot prevent it, it is an **eligible data breach**. If unsure, get legal advice straight away. Follow this step even if the small business exemption might apply.

## 3. Tell people: as soon as practicable

- **OAIC:** use the [data breach form](https://www.oaic.gov.au/privacy/notifiable-data-breaches). Give our identity and contact details, what happened, the kinds of information and what people should do.
- **People affected:** contact everyone, or only those at risk. If neither is practicable, publish the statement on the website and promote it.
- **Others, if they apply:** the police, the [Australian Cyber Security Centre](https://www.cyber.gov.au/), the payment provider, the insurer and suppliers.

### Message to customers

> Subject: Important: your Price Track Pro information
>
> On {{date}} we found that {{what happened, in plain words}}. The information involved was {{list}}. It did not include {{list, only if certain}}.
>
> We have {{what we did}}. We recommend that you {{specific steps, such as changing your password or watching for scam texts}}.
>
> We are sorry. Contact us at {{privacy email}}. We have told the Office of the Australian Information Commissioner. You can also complain to it at oaic.gov.au.

Send the message only to the people affected, one address per email. Never put marketing in it.

## 4. Learn from it: within 2 weeks

Find the cause, fix it, add a test, and update this plan and the data register.

## Incident record

Keep one for every incident, including those that did not need notice. Use the incident log on the admin legal page, **not this repository**. Do not include names of the people affected.

> Reference · Found at · Contained at · What happened · Kinds of information · Number of people · Assessment due (found + 30 days) · Decision and reasons · OAIC told at · People told at · Cause · Fixes · Closed by and when
