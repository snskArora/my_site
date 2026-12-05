#iam-ory #foundations

# What is identity

> [!abstract] What you will learn
> - The difference between an entity, a subject, a principal, an identity, an identifier and an attribute, and why mixing them up causes real bugs.
> - Why one person has many digital identities, and why that is a feature.
> - How to choose identifiers that survive email changes, account recycling and Unicode tricks.
> - What identity proofing is, how it differs from email verification and from authentication, and what NIST's assurance levels (IAL, AAL, FAL) measure.
> - What an identity looks like inside Ory Kratos.

## The problem

A computer system serves many requests from many parties. To do anything useful it has to answer two questions about each request: *which party is this*, and *is it the same party as last time*. A bank must not show Asha's balance to Ravi. A homelab Grafana must remember that Asha's dashboards are hers. An audit log must say who deleted the backup.

Without a clear concept of identity, systems answer those questions inconsistently. The billing service identifies a customer by email and the support tool identifies them by phone number. When Asha changes her email, billing thinks she is a new customer and support still has her as the old one. When her old email domain expires and someone else registers it, that person can reset the password on her old account. These are not exotic attacks. They come from treating "who is this" as a single, obvious value when it is actually several distinct things.

## The mental model

Picture four layers, from the real world inward:

```mermaid
flowchart LR
    E["Entity<br/>Asha, the person"] --> I1["Identity in context A<br/>Asha at work: asha@corp.example"]
    E --> I2["Identity in context B<br/>Asha on GitHub: ashar"]
    E --> I3["Identity in context C<br/>Asha in the homelab"]
    I1 --> A1["Identifier: 9f1c2e4a-...<br/>Attributes: name, email, department"]
    I2 --> A2["Identifier: 583231<br/>Attributes: login, avatar, public email"]
    I3 --> A3["Identifier: 3b7d...<br/>Attributes: email, role"]
```

- An **entity** is the real thing: a person, a server, a CI job, a phone. Systems never touch the entity directly; they only ever see claims about it.
- An **identity** is a set of attributes that describes an entity *within a particular context*. Asha's work identity and her GitHub identity describe the same person, but they have different attributes, different owners and different rules. Neither is "the real Asha".
- An **identifier** is a value that points at exactly one identity within its context: a username, an email address, a UUID, a GitHub user number.
- **Attributes** (called *claims* when one party asserts them to another) are the facts attached to an identity: name, email, department, date of birth, group memberships.

NIST's digital identity guidelines say the same thing: a digital identity is always unique in the context of an online service, a person can have multiple digital identities, and the real-life identity behind a digital identity might not be known ([NIST SP 800-63-4, introduction](https://pages.nist.gov/800-63-4/sp800-63.html)).

> [!info] Standard versus implementation
> "Identity", "identifier" and "attribute" are used consistently across NIST SP 800-63, the OpenID Connect specifications and SAML, even though each protocol adds its own words (subject, principal, claim, assertion). Products often blur them. A product's "user" object is usually an identity *plus* its credentials *plus* some application data in one record.

## Subjects, principals and actors

Three more words appear constantly in identity specifications. They are not synonyms.

| Term | What it means | Where you will meet it |
|---|---|---|
| **Subject** | The entity an identity is about, as referred to by a protocol or a system. NIST restricts it to a person and gives it three roles: an *applicant* being identity-proofed, a *subscriber* who has an account, and a *claimant* trying to authenticate ([SP 800-63-4, section 2](https://pages.nist.gov/800-63-4/sp800-63.html)). Protocols use it more broadly. | The `sub` claim in JWTs and OIDC ID tokens; `<Subject>` in SAML assertions; "subject" in Keto relation tuples |
| **Principal** | An authenticated entity that permissions can be attached to. The word comes from security frameworks: a Kerberos principal, a Java `Principal`, an AWS IAM principal. After authentication, the request carries a principal. | Authorization code and policies: "the principal `user:asha` may read `report:42`" |
| **Actor** | Whoever actually performed an action. Usually the same as the subject, but not under delegation: when a support engineer acts on Asha's behalf, Asha is the subject and the engineer is the actor. | Audit logs; the `act` claim in OAuth Token Exchange ([RFC 8693, section 4.1](https://www.rfc-editor.org/rfc/rfc8693#section-4.1)) |

The subject/actor distinction matters most in audit trails. "Asha deleted report 42" and "Ravi, acting as Asha, deleted report 42" are very different statements in an incident review. A system that records only the subject cannot tell them apart.

## Identifiers: the part everyone gets wrong

An identity system needs at least two kinds of identifier, and most bugs come from using one where the other belongs.

| Kind | Example | Properties | Use it for |
|---|---|---|---|
| **Internal, stable identifier** | `9f1c2e4a-6b1d-4c1e-9a55-0d3f7b2c8e11` | Opaque, assigned by the system, never changes, never reused | Primary keys, foreign keys, the `sub` claim, audit logs, authorization tuples |
| **Human-facing identifier** | `asha@example.com`, `ashar`, `+91 98450 12345` | Chosen by the user or someone else, readable, can change, can be reassigned to a different person later | Typing into a login form, display, sending messages |
| **External identifier** | GitHub user `583231` from issuer `https://github.com` | Stable only within the issuing system, meaningless without the issuer | Linking an external login to your internal identity |

### Rule 1: key everything on the internal identifier

Email addresses change: people switch jobs, providers and names. They are also reassigned: when a company lets a domain lapse or deletes a departed employee's mailbox, the same address can later belong to someone else. If `asha@example.com` is your primary key, every email change becomes a data migration, and every reassigned address becomes an account takeover waiting to happen.

The OpenID Connect specification makes this rule explicit for federated logins. The `sub` and `iss` claims together are the only claims a relying party can rely on as a stable identifier, because `sub` must never be reassigned within an issuer. The specification gives the counter-example directly: an issuer may reuse an email value for different users at different times ([OIDC Core, section 5.7](https://openid.net/specs/openid-connect-core-1_0.html#ClaimStability)).

> [!danger] Production-critical
> Never use an email address, username or phone number as a primary key or as the join key between systems. Use an opaque, never-reused internal identifier. For identities from an external provider, store the pair *(issuer, subject)*, never the email alone.

### Rule 2: decide on normalization once, at the edge

Two strings that look the same to a human may be different to a computer, and the reverse is also true. This matters at registration (to prevent duplicates and impersonation) and at login (so users can sign in the way they typed it at registration).

> [!example] Captured: identifier comparison pitfalls
> Python 3.13 on Debian, 2026-11-28:
> ```text
> case differs                                 'Asha@Example.com'       == 'asha@example.com'       -> False
> after .lower()                               'asha@example.com'       == 'asha@example.com'       -> True
> Cyrillic 'а' (U+0430) vs Latin 'a'           'аsha'                   == 'asha'                   -> False
> precomposed é vs e + combining accent        'josé'                   == 'josé'                  -> False
> same pair after NFC                          'josé'                   == 'josé'                   -> True
> 'ﬁ' ligature vs 'fi'                         'ﬁrst'                   == 'first'                  -> False
> same pair after NFKC                         'first'                  == 'first'                  -> True
> German ß: lower() vs casefold()              'strasse'                == 'strasse'                -> True
> Turkish dotted İ lowercased                  'i̇'                     == 'i'                      -> False
>
> len('İ'.lower()) = 2 code points: ['0x69', '0x307']
> ```

What the output shows:

- **Case.** Users expect `Asha@Example.com` and `asha@example.com` to be the same login. The email standard technically allows the part before `@` to be case-sensitive ([RFC 5321, section 2.4](https://www.rfc-editor.org/rfc/rfc5321#section-2.4)), but almost no mail provider treats it that way, and most identity systems lowercase email identifiers.
- **Homoglyphs.** The Cyrillic `а` looks identical to the Latin `a` but is a different character. Mallory can register `аsha` and look like Asha in a member list. Unicode normalization does *not* fix this. If usernames are visible to other users, restrict the allowed characters or check for confusable characters.
- **Composed versus decomposed characters.** `é` can be one code point or two. Normalization Form C (NFC) makes them equal. NIST recommends applying NFC to passwords before hashing for the same reason ([SP 800-63B-4, password verifiers](https://pages.nist.gov/800-63-4/sp800-63b.html)).
- **Compatibility characters.** NFKC also folds ligatures and full-width characters into their plain forms. It is stronger than NFC but changes more, so use it for identifiers people type, not for display names.
- **Locale-specific case rules.** Lowercasing is not always one character in, one character out. The Turkish dotted capital `İ` lowercases to two code points in the default (non-Turkish) rules.

The practical rule: pick one normalization (commonly: trim whitespace, apply NFC or NFKC, lowercase email addresses, format phone numbers in E.164), apply it at registration *and* at login, store the normalized form, and keep the original only for display.

### Rule 3: do not "clean up" identifiers beyond what you can justify

Some teams remove dots from Gmail addresses or strip `+tags` because Gmail ignores them. Those are rules of one mail provider, not of email in general. On another provider, `a.sha@example.com` and `asha@example.com` can be two different people. Only canonicalize what the standard or your own system defines.

## Attributes and where they come from

Not all attributes are equally trustworthy. The question to ask about any attribute is *who says so, and how did they check?*

| Source | Example | How much to trust it |
|---|---|---|
| **Self-asserted** | The name Asha typed at registration | Only as a label. Anyone can type anything. |
| **Verified by control** | An email address confirmed by clicking a link | Proves Asha could read that mailbox at that moment. Says nothing about who she is. |
| **Asserted by a trusted party** | `department=platform` in a SAML assertion from her employer's IdP | As trustworthy as that party and your trust configuration with it. |
| **Proofed against evidence** | Legal name checked against a government document | Proves a real-world identity, to the assurance level of the process. |

> [!warning] Trap
> An `email` claim from an external identity provider is not proof that the user owns that address unless the provider says it verified it, for example with `email_verified: true` in OIDC, *and* you trust that provider to verify emails properly. Linking accounts on an unverified email claim is a well-known account-takeover path. Module 03 covers it in [[04 - JIT Provisioning, Account Linking and Domain Claiming]].

## Identity proofing

**Identity proofing** answers "is this applicant the real-world person they claim to be?" It happens once, usually at enrollment, and it is a different process from authentication, which answers "is this the same party that enrolled?" every time someone logs in.

```mermaid
flowchart LR
    subgraph Enrollment["Enrollment (once)"]
        P["Identity proofing<br/>Is this really Asha Rao?"] --> B["Bind credentials<br/>to the new account"]
    end
    subgraph Every["Every login"]
        AU["Authentication<br/>Is this the party who enrolled?"]
    end
    B --> AU
```

Most consumer and developer products do no identity proofing at all, and that is fine: GitHub does not need to know your legal name, only that today's login is the same party that created the account. Proofing matters when the real-world identity carries obligations: banking and payments (know-your-customer, or KYC, checks), healthcare, government services, issuing certificates in someone's name, and employee onboarding, where HR has already verified the person.

> [!info] Standard versus implementation
> Email verification is not identity proofing. It proves control of a mailbox, which is closer to binding a contact channel than to establishing a real-world identity. Ory Kratos's "verification" flow is email or phone verification, not identity proofing.

### Assurance levels

NIST SP 800-63-4 (final, July 2025, [CSRC page](https://csrc.nist.gov/pubs/sp/800/63/4/final)) splits "how sure are we?" into three independent dimensions. The vocabulary is useful well beyond US government systems, because it forces you to say *which* kind of assurance you mean.

| Dimension | Question it answers | Levels (summary of [SP 800-63-4](https://pages.nist.gov/800-63-4/sp800-63.html)) |
|---|---|---|
| **IAL**, identity assurance level | How confident are we that the applicant is the real person they claim to be? | IAL1: core attributes validated against credible sources. IAL2: additional evidence and more rigorous validation and verification. IAL3: adds an on-site, attended session with a trained proofing agent and collection of at least one biometric. There is also an explicit "no identity proofing" option for services that do not need to link an account to a real person ([SP 800-63A-4](https://pages.nist.gov/800-63-4/sp800-63a.html)). |
| **AAL**, authentication assurance level | How confident are we that the claimant controls the authenticators bound to the account? | AAL1: single-factor or multi-factor. AAL2: two distinct factors, and the service must offer a phishing-resistant option. AAL3: a phishing-resistant cryptographic authenticator with a non-exportable private key ([SP 800-63B-4](https://pages.nist.gov/800-63-4/sp800-63b.html)). |
| **FAL**, federation assurance level | How well protected is the assertion that carries authentication and attributes from an IdP to the application? | FAL1 to FAL3, increasing protection against assertion injection and theft ([SP 800-63C-4](https://pages.nist.gov/800-63-4/sp800-63c.html)). |

The three are independent. A homelab can have no IAL (no proofing), AAL2 (password plus passkey) and federation through OIDC. A bank might need IAL2 at account opening and AAL2 for every login. Ory Kratos uses AAL directly: its sessions record `aal1` or `aal2`, and features can require `highest_available` (see [[08 - MFA, Passkeys and Step-Up in Kratos]]).

## Machine identities

Everything above applies to non-human entities too. A CI job, a Kubernetes pod, a backup script and an IoT sensor all need identities, identifiers and credentials. Machine identities usually outnumber human ones, and they tend to have the worst credential hygiene: long-lived secrets in environment variables, shared between services, never rotated. Module 03 has a sub-module on them ([[01 - Machine Identity Basics]]). For now, remember that "who is calling?" is just as important for `backup-cronjob` as for Asha.

## How it looks in Ory

Ory Kratos stores **identities**. An identity in Kratos has:

- `id`: an opaque UUID that Kratos assigns. This is the stable internal identifier, and it is what goes into the `sub` claim when Hydra issues tokens for this identity.
- `schema_id`: which identity schema (a JSON Schema document you write) describes this identity's traits.
- `traits`: the attributes, validated against the schema. Email, name, anything you define.
- `verifiable_addresses` and `recovery_addresses`: email addresses or phone numbers that can be verified or used for account recovery, derived from traits that the schema marks as such.
- `metadata_public` and `metadata_admin`: extra data that the user cannot edit. Public metadata is visible to the user in their session; admin metadata is visible only through the admin API.
- `state`: `active` or `inactive`. Inactive identities cannot log in.
- `external_id`: an optional identifier you assign, for example the user's ID in a legacy system you are migrating from.
- `credentials`: the passwords, passkeys, OIDC links and so on bound to the identity, returned only by the admin API on request.

> [!example] Illustrative: a Kratos identity, abridged (shape from the Kratos v26.2.0 source, `identity/identity.go`; values invented)
> ```json
> {
>   "id": "9f1c2e4a-6b1d-4c1e-9a55-0d3f7b2c8e11",
>   "schema_id": "user_v1",
>   "state": "active",
>   "traits": { "email": "asha@example.com", "name": { "first": "Asha", "last": "Rao" } },
>   "verifiable_addresses": [
>     { "value": "asha@example.com", "verified": true, "via": "email", "status": "completed" }
>   ],
>   "recovery_addresses": [ { "value": "asha@example.com", "via": "email" } ],
>   "metadata_public": { "plan": "pro" },
>   "created_at": "2026-01-10T08:12:44Z",
>   "updated_at": "2026-11-28T09:00:03Z"
> }
> ```
> `external_id` and `metadata_admin` are left out of the JSON when they are empty (`omitempty`), and a real response also carries `schema_url`, `state_changed_at` and `organization_id`. [[02 - Identity Schemas and Traits]] captures the keys of a real one.

What Kratos does with identifiers, read from the v26.2.0 source:

- It lowercases login identifiers when it stores them as credential identifiers (`identity/extension_credentials.go`).
- For identifiers marked as email, it trims whitespace and lowercases. For phone numbers it parses the number and stores it in E.164 format. Usernames are only trimmed (`x/normalize.go`).
- It does **not** apply Unicode normalization or check for confusable characters. If usernames are visible to other users, restrict them in your identity schema, for example with a JSON Schema `pattern`.

## Security notes

- **Identifier reassignment** is an account-takeover vector. If a user's email domain lapses, the new owner of the domain can receive password-reset emails. Mitigations: offer passkeys and MFA so a reset email alone is not enough; re-verify contact addresses periodically for high-value accounts; for enterprise customers, tie login to their IdP rather than to email possession.
- **Username enumeration**: login and registration forms that say "no such user" let Mallory test which emails have accounts. Module 01's password chapter covers how to respond generically.
- **Confusable identifiers** let Mallory impersonate someone in any UI that shows usernames to other users: comments, member lists, approval requests.
- **Over-collection.** Every attribute you store is an attribute you can leak. India's Digital Personal Data Protection Act, 2023 is built around purpose limitation and data minimisation. [[09 - India Context for Identity Systems]] covers what that means for an identity system. Collect what you use.

## Debugging

| Symptom | Likely cause | Where to look |
|---|---|---|
| A user appears twice after changing their email | Some system keys on email instead of the internal ID | The join key between your app's user table and the IdP |
| "User not found" for a user who registered with different capitalisation | Normalization applied at registration but not at login, or the reverse | Code paths for both flows |
| An external login creates a new account instead of logging into the existing one | Linking by email is (correctly) disabled, or the issuer changed | The stored *(issuer, subject)* pairs |
| Two visually identical usernames in a member list | Confusable characters | Unicode code points of both strings |

## When this matters most

Getting identifiers right is cheap at the start and very expensive later. A schema change that swaps email-as-key for an opaque ID touches every table, every integration and every audit log. Decide on day one: an opaque, never-reused internal ID; *(issuer, subject)* for external identities; normalization defined once and applied at every entry point.

## Key takeaways

- An entity has many identities, one per context. None of them is "the real one".
- Key everything on an opaque, never-reused internal identifier. Treat emails, usernames and phone numbers as mutable, reassignable attributes.
- For federated identities, the stable key is *(issuer, subject)*, as OIDC Core section 5.7 states.
- Normalize identifiers once, the same way at registration and login, and remember that normalization does not catch look-alike characters.
- Identity proofing (is this the real person?), email verification (can they read this mailbox?) and authentication (is this the same party as before?) are three different things.
- IAL, AAL and FAL measure three independent kinds of assurance.

## Common misconceptions

- **"A user's email is their identity."** An email address is one attribute and one identifier. It changes and can be reassigned.
- **"Verifying an email verifies the person."** It verifies control of a mailbox at one moment.
- **"Lowercasing makes identifiers safe to compare."** It handles ASCII case. It does not handle composed characters, ligatures, locale rules or homoglyphs.
- **"Subject and actor are the same thing."** Under delegation and impersonation they are different, and audit logs must record both.
- **"Higher assurance is always better."** Each level costs users time and money. A homelab needs no identity proofing, and a forum does not need AAL3.

## Self-check questions

1. Why is `sub` alone not a safe key for users who log in through several external providers?
2. Asha changes her email from `asha@oldco.example` to `asha@newco.example`. Which identifiers change, and what must not change?
3. What is the difference between identity proofing and authentication?
4. Name the three assurance dimensions in NIST SP 800-63-4 and give an example where they differ.
5. Why does NFC normalization not stop a homoglyph attack on usernames?
6. In an audit log, when do subject and actor differ?

> [!success]- Answers
> 1. `sub` is only unique within one issuer. GitHub's subject `583231` and some other provider's `583231` are unrelated users. Key on *(issuer, subject)*.
> 2. The email attribute and the human-facing identifier change. The internal identifier, and therefore every foreign key, `sub` claim and authorization tuple that references her, must not change.
> 3. Proofing checks that an applicant is the real-world person they claim to be, usually once at enrollment. Authentication checks that the party presenting credentials now is the one those credentials were bound to, every login.
> 4. IAL (proofing), AAL (authentication strength), FAL (protection of federation assertions). A homelab can have no IAL, AAL2 and OIDC federation. A bank can need IAL2 at onboarding and AAL2 at login.
> 5. Cyrillic `а` and Latin `a` are different characters in every normalization form. NFC only unifies different encodings of the *same* character. You need a character allow-list or a confusables check.
> 6. Under delegation or impersonation: a support engineer acting on behalf of a user, an admin using an impersonation feature, or a service exchanging a user's token to call another service.

## Exercises

1. Write down three identities you have that describe you, for example work, GitHub and a bank. For each, list its identifier, two attributes, who issues it, and whether any identity proofing happened.
2. Take a table design from a project you know. Find every place an email or username is used as a key or a join column, and sketch the migration to an opaque ID.
3. Write a Go function `NormalizeLogin(s string) string` that trims, applies NFKC (`golang.org/x/text/unicode/norm`), lowercases, and rejects any string containing characters outside an allow-list you choose. Write table tests using the strings from the captured output above.

## What changed in your mental model?

Before: a user *is* their email address, and "identity" means the users table. After: an entity has many contextual identities; each has a stable internal identifier that never changes and human-facing identifiers that do; attributes carry different levels of trust depending on who asserted them and how; proofing, verification and authentication are separate steps.

## Can you explain this to a teammate?

Explain in two minutes why your team should not join the billing database to the identity database on email. The explanation must cover: emails change, emails get reassigned, the OIDC rule about *(issuer, subject)*, and what to use instead.

## Red-team this design

> Users can log in with email and password or with "Sign in with ExampleSSO". When an ExampleSSO login arrives, the app looks up the `email` claim; if an account with that email exists, it logs the user into that account, otherwise it creates one. Usernames are displayed in project member lists and may contain any Unicode characters.

Find the account-takeover path and the impersonation path, and propose fixes.

> [!success]- Discussion
> Takeover: if ExampleSSO does not verify emails, or lets users set any email, Mallory sets `asha@example.com` on her ExampleSSO account and is logged into Asha's account. Fix: link on *(issuer, subject)*; only offer linking after the user proves control of the existing account (logs in with its existing credential); require `email_verified: true` from providers you trust to verify. Impersonation: Mallory registers a username with a Cyrillic `а` and appears as Asha in member lists. Fix: restrict username characters or check for confusables; show a stable second attribute such as an avatar or the email domain.

## Common interview and system-design question

*"How would you design user identifiers for a product that supports email login, phone login and three social providers?"* Outline: an opaque UUID per identity; an identifiers table with *(type, normalized value)* unique for email and phone; a federated-links table with *(issuer, subject)* unique; normalization rules per identifier type; explicit, verified account linking; never using email as a foreign key; handling reassignment by requiring re-verification and a second factor for sensitive actions.

## What to build next

Write the identity schema for your homelab users as a JSON Schema document with an email trait (format `email`) and a display name. Keep it; you will load it into Kratos in [[Lab 07 - Kratos End to End]].

**Next:** [[02 - Authentication, Authorization and Auditing]]
