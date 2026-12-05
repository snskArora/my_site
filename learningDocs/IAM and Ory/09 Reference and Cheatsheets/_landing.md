#iam-ory #reference

# Module 09: reference and cheatsheets

> [!abstract] What you will learn
> - Where to look things up quickly once you have read the chapters: protocol parameters, JWT checks, cookie settings, SAML fields, LDAP filters, Ory commands and configuration, and error codes.
> - Which specification defines what, with its status and date, and which chapters explain it.
> - What Indian law and regulators require that touches identity systems, from primary sources only.
> - How to rehearse every interview and system-design question in the book in one place.

This module is not read in order. It is a set of ten lookup pages that collect what the other modules explain, each fact verified against the specification, the Ory v26.2.0 source or a captured demo, and each page linking back to the chapter that teaches it. Use it while building, while debugging, and before a design review or interview.

> [!tip] Time
> No fixed reading time. Skim the list once so you know what exists, then come back when you need a value, a section number or a model answer.

## The cheatsheets

1. [[01 - OAuth and OIDC Parameter Cheatsheet]]: endpoints, request and response parameters, and error codes for OAuth 2.0 and OpenID Connect, with Hydra v26.2.0 behaviour.
2. [[02 - JWT Claims and Validation Checklist]]: registered claims, header parameters, and the validation steps in order, with the attack each step prevents.
3. [[03 - Cookie and Session Settings Cheatsheet]]: every cookie attribute and prefix, browser limits, and the Kratos and Hydra session and cookie settings.
4. [[04 - SAML Cheatsheet]]: bindings, message fields, NameID formats, status codes and the validation rules a service provider must apply.
5. [[05 - LDAP Filter and Command Cheatsheet]]: filter syntax and escaping, `ldapsearch` and friends, OpenLDAP and Active Directory specifics.
6. [[06 - Ory CLI, API and Config Cheatsheet]]: the Ory command lines, public and admin API routes, default ports and the configuration keys you change most.
7. [[07 - Identity Errors and Status Codes]]: which layer produced an error, HTTP status semantics, Hydra and Kratos error identifiers, Oathkeeper and Keto responses, LDAP result codes.
8. [[08 - Specification and RFC Index]]: every RFC, Internet-Draft, OpenID, OASIS, W3C, WHATWG and NIST document the book cites, with status, date, a one-line summary and the chapters that use it.
9. [[09 - India Context for Identity Systems]]: the Digital Personal Data Protection Act 2023 and its 2025 Rules, the CERT-In directions of April 2022, Aadhaar authentication, DigiLocker and the RBI's 2025 authentication directions, and what they mean for an identity platform.
10. [[10 - Interview and System Design Question Bank]]: the interview questions from the chapters and landings of Modules 01 to 05, 07 and 08 and the first capstone chapter, each with a model answer and a link to the chapter, plus cross-cutting questions.

Pages 1 to 7 are organised by protocol or component. Page 8 is the map from standards to chapters. Page 9 is about obligations rather than protocols. Page 10 is for revision.

Labs that pair well with these pages: [[Lab 06 - Decoding and Validating Tokens]] with the JWT checklist, [[Lab 14 - LDAP with OpenLDAP]] with the LDAP cheatsheet, [[Lab 13 - SAML SSO Through Polis]] with the SAML cheatsheet, and [[Lab 16 - Attack Lab]] with the question bank.

## You are ready to move on when…

- Given an OAuth error response, you can find what it means and which side caused it in under a minute.
- You can list the JWT validation steps from the checklist without looking, and say which ones Hydra-issued tokens need special care for.
- You know which specification governs a behaviour you are about to rely on, whether it is a standard or a draft, and whether it changed recently (RFC 10017, RFC 9846, RFC 10070).
- You can explain which Indian rules could affect log retention, incident reporting and erasure in an identity platform, and where the primary texts are.
- You can answer any question in the question bank out loud with the eight-step structure at its top.

## Module wrap-up

### What changed in your mental model?

Before: identity knowledge lives in your head and in search results. After: it lives in a small set of primary sources (RFCs, OpenID and OASIS specifications, the Ory source at a tagged version, regulators' own texts), each with a status and a date, and every claim you make in a design review can point to one of them. Specifications move: a draft becomes an RFC, an RFC is obsoleted, a new RFC tightens an old rule that your server does not yet follow.

### Can you explain this to a teammate?

Explain, in five minutes, why "we follow OAuth 2.1" is a weaker statement than "we follow RFC 9700 and RFC 10017", and what changed for `private_key_jwt` in RFC 10070 that Hydra v26.2.0 does not yet implement. Use the words *Internet-Draft*, *Best Current Practice*, *audience* and *issuer identifier* correctly.

### Red-team this design

> A team's internal wiki says: "We validate JWTs per the OAuth 2.1 spec. Client assertions use our issuer as `aud`. We keep authentication logs for 14 days in a hosted log service abroad. Users are identified by their Aadhaar number so support can find them quickly. Account deletion removes the Kratos identity." The service sells to banks in India.

Find at least five problems, say which cheatsheet covers each, and rank them by impact.

### Common interview and system-design question

*"How do you keep an identity platform's design aligned with standards that keep changing?"* A strong answer names the primary sources and their status levels, pins implementation facts to a tagged version of the software, tracks drafts until they become RFCs, reviews new RFCs that update ones you depend on (for example RFC 10070 updating RFC 7523), tests the server's actual behaviour rather than its discovery metadata, and keeps a dated index like [[08 - Specification and RFC Index]].

### What to build next

Take the capstone inventory from [[01 - Capstone Requirements and Inventory]] and, for each tool, write down which specification its login uses and which cheatsheet row you will need while integrating it. Then go through [[10 - Interview and System Design Question Bank]] and answer five questions aloud against the capstone design.

Runnable code for this module: none. The cheatsheets cite captured outputs from other modules' demos under `demos/` (see `demos/README.md`).

**Next:** [[01 - Capstone Requirements and Inventory]] (Module 10, Capstone - Homelab Identity Platform)
