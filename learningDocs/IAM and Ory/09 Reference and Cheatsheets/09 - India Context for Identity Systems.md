#iam-ory #reference

# India context for identity systems

> [!abstract] What you will learn
> - What the Digital Personal Data Protection Act, 2023 requires that touches an identity system: consent and its withdrawal, security safeguards, breach intimation, erasure, access requests, children's data, with section numbers from the gazetted text.
> - What is verified about the Digital Personal Data Protection Rules, 2025 as notified, and which details you must check in the gazette yourself.
> - The six CERT-In directions of 28 April 2022 (6-hour incident reporting, 180-day log retention, clock synchronisation) and what CERT-In's own FAQ says about where logs may be stored and which events to log.
> - How Aadhaar authentication and e-KYC work, what a requesting entity may and may not store, and who may use Aadhaar authentication after the 2025 amendment.
> - What DigiLocker is, and what the RBI's 2025 authentication directions require for digital payments.
> - What these instruments mean in practice for an Ory-based identity platform, for a B2B SaaS vendor selling to Indian enterprises, and for your own homelab.

> [!danger] Not legal advice
> This page summarises primary texts so an engineer knows what exists and where to read. It does not tell you whether a law applies to you, and it does not replace a lawyer. Applicability depends on facts (who you are, whose data, which services) that only a qualified adviser can assess. Where this page says "what it means for an IAM engineer", it describes engineering work that makes compliance possible, not a legal conclusion.

Every fact below was read on 2026-11-29 from an Indian government or regulator source: the Ministry of Electronics and Information Technology (MeitY), the Press Information Bureau (PIB), CERT-In (the Indian Computer Emergency Response Team), UIDAI (the Unique Identification Authority of India), DigiLocker (operated by MeitY's National e-Governance Division) and the Reserve Bank of India (RBI). Quotes are copied from those texts. Anything not confirmed in a primary source is marked with a "Verify" callout. All instruments are also listed with their dates in [[08 - Specification and RFC Index]].

## Sources

| Instrument | Primary source (read 2026-11-29) | Date |
|---|---|---|
| Digital Personal Data Protection Act, 2023 (No. 22 of 2023) | [Gazette of India text on meity.gov.in](https://www.meity.gov.in/static/uploads/2024/06/2bf1f0e9f04e6fb4f8fef35e82c42aa5.pdf) | Presidential assent 11 August 2023 |
| Digital Personal Data Protection Rules, 2025 | PIB releases [2190014](https://www.pib.gov.in/PressReleasePage.aspx?PRID=2190014) (14 Nov 2025), [2198217](https://www.pib.gov.in/PressReleasePage.aspx?PRID=2198217) (3 Dec 2025, Lok Sabha reply) and the [PIB explainer](https://static.pib.gov.in/WriteReadData/specificdocs/documents/2025/nov/doc20251117695301.pdf) | Notified 13 November 2025 |
| CERT-In Directions under section 70B(6) of the IT Act, 2000, No. 20(3)/2022-CERT-In | [CERT-In PDF](https://www.cert-in.org.in/PDF/CERT-In_Directions_70B_28.04.2022.pdf) and [CERT-In FAQs, May 2022](https://www.cert-in.org.in/PDF/FAQs_on_CyberSecurityDirections_May2022.pdf) | 28 April 2022 |
| Aadhaar (Authentication and Offline Verification) Regulations, 2021 | [UIDAI consolidated copy "Updated as on 15.12.2025"](https://uidai.gov.in/images/The_Aadhaar_Authentication_and_Offline_Verifications_Regulations_2021-_Clean_copy-30122025.pdf), [UIDAI About Authentication](https://uidai.gov.in/en/about-authentication) (page last updated 30 Jun 2026), [UIDAI Authentication Ecosystem](https://uidai.gov.in/en/authentication-partners), [UIDAI Offline e-KYC](https://uidai.gov.in/en/aadhaar-paperless-offline-e-kyc) (last updated 3 Jul 2026) | 2021, consolidated to 15 Dec 2025 |
| Aadhaar Authentication for Good Governance (Social Welfare, Innovation, Knowledge) Amendment Rules, 2025 | [PIB release 2098223](https://www.pib.gov.in/PressReleasePage.aspx?PRID=2098223) | 31 January 2025 |
| DigiLocker | [About DigiLocker](https://www.digilocker.gov.in/web/about/about-digilocker) and [Partner introduction](https://www.digilocker.gov.in/web/partners/introductions) (last updated 23 Nov 2026) | Digital Locker Rules, 2016 |
| RBI (Authentication mechanisms for digital payment transactions) Directions, 2025, RBI/2025-26/79 | [RBI notification 12898](https://www.rbi.org.in/Scripts/NotificationUser.aspx?Id=12898) | 25 September 2025, compliance by 1 April 2026 |

## Digital Personal Data Protection Act, 2023

The DPDP Act is India's general personal data protection law. It covers digital personal data, and personal data collected on paper and digitised later.

### Vocabulary, mapped to IAM roles

| Act term (section 2) | Meaning in the Act | In an identity system |
|---|---|---|
| Data Principal | The individual the data is about; for a child, includes the parents or lawful guardian | Asha, the user whose Kratos identity this is |
| Data Fiduciary | Decides the purpose and means of processing | The company that runs the product and the identity platform |
| Data Processor | Processes data on behalf of a Data Fiduciary | Hosting providers, an email OTP sender, a SaaS vendor processing a customer's employees' data |
| Consent Manager | A person registered with the Data Protection Board through whom a Data Principal gives, manages, reviews or withdraws consent | A third-party consent dashboard; not something Ory provides |
| Significant Data Fiduciary | A Data Fiduciary the Central Government notifies on the basis of volume, sensitivity and risk | Extra duties: Data Protection Officer in India, independent audit, impact assessment |
| child | "an individual who has not completed the age of eighteen years" (section 2(f)) | Any registration flow that may admit under-18 users |
| personal data breach | "any unauthorised processing of personal data or accidental disclosure, acquisition, sharing, use, alteration, destruction or loss of access to personal data, that compromises the confidentiality, integrity or availability of personal data" (section 2(u)) | A leaked session database, an account takeover wave, a lost backup, ransomware on the identity database |

### Where it applies (section 3)

- It applies to digital personal data processed in India, and "also" to processing outside India "if such processing is in connection with any activity related to offering of goods or services to Data Principals within the territory of India" (section 3(b)). A SaaS vendor hosted abroad but selling to users in India is therefore in scope of the text.
- It does not apply to "personal data processed by an individual for any personal or domestic purpose" (section 3(c)(i)), or to data the Data Principal herself made publicly available (section 3(c)(ii)).
- Commencement is by notification, and "different dates may be appointed for different provisions" (section 1(2)). The notified Rules (below) set those dates.

### Obligations that land on the identity platform

| Section | What the text requires | What it means for an IAM engineer |
|---|---|---|
| 6(4) | Where consent is the basis of processing, the Data Principal may "withdraw her consent at any time, with the ease of doing so being comparable to the ease with which such consent was given" | If sign-up is one click, withdrawal and account closure cannot be an email to support. Build a self-service "delete my account" or "withdraw" flow next to the settings flow ([[06 - Offboarding Done Completely]]). Revoke third-party OAuth grants too: Hydra's `DELETE /admin/oauth2/auth/sessions/consent?subject=...` revokes a subject's consent sessions and their access tokens ([[04 - Scopes, Consent and Grants]]). |
| 8(1), 8(2) | The Data Fiduciary stays responsible for processing done by its Data Processors, which may be engaged "only under a valid contract" | Every external service in a login flow (SMS or email OTP provider, social login, log shipping) is a processor relationship someone must have a contract for. Keep an inventory ([[01 - Capstone Requirements and Inventory]]). |
| 8(5) | Protect personal data "by taking reasonable security safeguards to prevent personal data breach" | The whole of Modules 02 and 08. For Ory specifically: the Kratos and Hydra admin APIs have no authentication of their own and can read or export identity data, so they must never be reachable from outside a trusted network ([[10 - Admin APIs and Identity Management]], [[12 - Threat Model - Privileged and Admin Users]]). |
| 8(6) | On a personal data breach, give "the Board and each affected Data Principal, intimation of such breach in such form and manner as may be prescribed" | You must be able to answer "which identities were affected" quickly: per-identity audit trails, session and token inventories, and contact details that are themselves current ([[07 - Audit Trails and Identity Events]], [[12 - Incident Response for Identity]]). |
| 8(7) | Erase personal data when consent is withdrawn or the purpose is no longer served, "unless retention is necessary for compliance with any law", and cause processors to erase what they received | Deleting a Kratos identity (`DELETE /admin/identities/{id}`) is necessary, not sufficient. Also: Kratos sessions, Hydra consent and login sessions, Keto relation tuples that name the user, copies in downstream apps (SCIM deprovisioning), logs and backups according to a written retention policy ([[03 - Namespaces, Relations, Tuples and Subject Sets]], [[10 - Databases, Migrations and Backups]]). |
| 8(8) | The purpose is deemed no longer served if the Data Principal does not approach the Data Fiduciary or exercise her rights "for such time period as may be prescribed" | Track last activity per identity so dormant accounts can be found. Kratos stores session timestamps; a periodic job can list identities with no recent session. |
| 8(9), 8(10) | Publish the contact of a Data Protection Officer or a person who can answer questions; establish "an effective mechanism to redress the grievances" | A product page and a support process, not Ory configuration. |
| 9(1), 9(3) | Obtain "verifiable consent of the parent" before processing a child's data; do not "undertake tracking or behavioural monitoring of children or targeted advertising directed at children" | If under-18 users are possible, registration needs an age signal and a parental consent step. Kratos can model this with schema traits and a registration `after` web hook ([[09 - Hooks, Webhooks and Customization]]); how consent is verified is set by the Rules. |
| 11(1) | On request, give a summary of the personal data processed and "the identities of all other Data Fiduciaries and Data Processors with whom the personal data has been shared" | You need to know where identity data flows: which OIDC relying parties received which claims, which SCIM targets got the user. Hydra's consent sessions per subject list the clients and granted scopes. |
| 12 | Correct, complete, update and erase on request | Settings flow for self-service traits; an admin path for what users cannot edit ([[02 - Identity Schemas and Traits]]). |
| 14 | A Data Principal may nominate another individual to exercise her rights on death or incapacity | A support process with identity verification of the nominee, not self-service login. |

Penalties are in the Schedule. The ones closest to identity work: failure to take reasonable security safeguards, up to two hundred and fifty crore rupees; failure to notify the Board or affected Data Principals of a breach, up to two hundred crore rupees; breach of the additional obligations for children, up to two hundred crore rupees; breach of any other provision, up to fifty crore rupees.

## Digital Personal Data Protection Rules, 2025

What the government's own releases say:

- The Rules "have been notified on 13 November 2025" (Lok Sabha reply reported in PIB release 2198217, 3 December 2025). PIB announced the notification in release 2190014 dated 14 November 2025, so you will see both dates.
- "The DPDP Rules provide an 18-month phased compliance timeline" (PIB 2190014).
- Data Fiduciaries must "issue standalone, clear and simple consent notices that transparently explain the specific purpose" (PIB 2190014).
- "Consent Managers ... must be Indian companies" (PIB 2190014).
- On a breach, Data Fiduciaries "must promptly inform affected individuals in plain language, explaining the nature and possible consequences of the breach, the steps taken to address it and contact details for assistance" (PIB 2190014).
- "Data Fiduciaries must respond to all such requests within a maximum of 90 days", meaning requests to access, correct, update or erase data and to nominate (PIB 2190014).
- Significant Data Fiduciaries have "independent audits, impact assessments and stronger due diligence for deployed technologies", and must follow restrictions on certain data "including localisation where required" (PIB 2190014).
- The Data Protection Board is digital, and "Appeals against its decisions will lie with the Appellate Tribunal, TDSAT" (PIB 2190014).

> [!question] Verify against current documentation
> The gazetted text of the Rules (G.S.R. 846(E) according to secondary sources) could not be fetched from MeitY on 2026-11-29: the MeitY website served the Act and the January 2025 draft Rules, but its document page for the final Rules refused automated access. This page therefore states nothing from the Rules that PIB does not state. Before you design to the Rules, read the official text and check at least: which rules commenced on publication and which after 12 or 18 months; what the Rules list as minimum "reasonable security safeguards" (for example access control, logging and how long logs must be kept); the time limit and content of breach intimation to the Board; how verifiable parental consent may be obtained; and the notice period before erasing data of inactive users. Secondary sources also report a "Digital Personal Data Protection (Removal of Difficulties) Order 2026" and a 2026 proposal to shorten compliance timelines; neither was confirmed from a primary source for this page.

## CERT-In directions of 28 April 2022

CERT-In is the national agency for cyber incident response under section 70B of the Information Technology Act, 2000. On 28 April 2022 it issued six directions to "service providers, intermediaries, data centres, body corporate and Government organisations". The directions say they "become effective after 60 days from the date on which it is issued".

| Direction | What the text requires | Identity engineering consequence |
|---|---|---|
| (i) Clock synchronisation | Connect to the NTP (Network Time Protocol) servers of NIC (National Informatics Centre) or NPL (National Physical Laboratory), or servers traceable to them, "for synchronisation of all their ICT systems clocks"; other accurate sources are allowed if they "shall not deviate from NPL and NIC" | Token `exp`/`iat`/`nbf` checks, TOTP windows, SAML `NotOnOrAfter` and log correlation all depend on clocks. Point every node and container host at a traceable time source ([[07 - The Usual Suspects]]). |
| (ii) Incident reporting | "mandatorily report cyber incidents as mentioned in Annexure I to CERT-In within 6 hours of noticing such incidents or being brought to notice about such incidents" | Six hours is a detection and escalation requirement. Alerts on credential stuffing, mass session creation, admin API access and token-signing key changes must reach a human quickly ([[11 - Observability for Identity]], [[12 - Incident Response for Identity]]). |
| (iii) Point of contact and information on request | Designate a Point of Contact; provide information or assistance when CERT-In orders it, possibly "near real-time" and within a specified timeframe | Someone must be able to pull authentication logs and identity records on demand, without ad hoc database access. |
| (iv) Logs | "mandatorily enable logs of all their ICT systems and maintain them securely for a rolling period of 180 days and the same shall be maintained within the Indian jurisdiction" | Kratos, Hydra, Oathkeeper, gateway and IdP logs are ICT logs. Plan storage for 180 days of authentication events, and keep secrets out of them: Kratos v26.2.0 logs the received cookies, including the session cookie, when its anti-CSRF check fails ([[06 - CSRF]], [[06 - Reading Ory Logs and Errors]]). A 180-day log store full of live session cookies is a breach waiting to happen. |
| (v) Subscriber records | Data centres, VPS, cloud and VPN service providers must keep validated subscriber information "for a period of 5 years or longer" | Applies to those provider types; a SaaS login system is usually not one, but its hosting provider may be. |
| (vi) Virtual asset providers | Keep KYC and transaction records for five years | Only for virtual asset service providers, exchanges and custodian wallets. |

Annexure I lists twenty incident types. Those an identity team is most likely to see first: "Unauthorised access of IT systems/data" (iii), "Identity Theft, spoofing and phishing attacks" (vii), "Data Breach" (xi), "Data Leak" (xii), "Unauthorised access to social media accounts" (xvii), and "Attacks on Application such as E-Governance, E-Commerce etc." (x).

CERT-In's FAQ (May 2022) adds three answers that matter for design:

- Q 35, storing logs abroad: "The logs may be stored outside India also as long as the obligation to produce logs to CERT-In is adhered to by the entities in a reasonable time."
- Q 37, which logs: the list is sector-dependent and "not exhaustive" (firewall, IPS, SIEM, web, database, mail, proxy, application, SSH, VPN logs), and "From the incident response and analysis perspective both successful as well as unsuccessful events shall be recorded." Failed logins are not optional.
- Q 26, foreign firms: the directions "are applicable to any entity whatsoever, in the matter of cyber incidents and cyber security incidents."

> [!warning] Direction (iv) and FAQ Q 35 read differently
> Direction (iv) says logs "shall be maintained within the Indian jurisdiction"; FAQ Q 35 says they "may be stored outside India also" if they can be produced in reasonable time. This is exactly the kind of question for a lawyer. Engineering-wise, design so that either answer is cheap: a log pipeline that can write to a store in an Indian region without re-architecture.

## Aadhaar authentication and e-KYC

Aadhaar is the 12-digit identity number issued by UIDAI. Aadhaar authentication is defined as "the process by which the Aadhaar number along with the demographic information or biometric information of a Aadhaar number holder is submitted to the Central Identities Data Repository (CIDR) for its verification" (UIDAI, About Authentication). UIDAI also states that "The Aadhaar number or the authentication thereof shall not, by itself, confer any right of, or be proof of, citizenship or domicile".

**Modes** (UIDAI, About Authentication): demographic (details matched against CIDR), one-time PIN sent to the registered mobile number or email, biometric ("fingerprints-based or iris-based authentication or other biometric modalities"), and multi-factor ("A combination of two or more of the above modes"). "e-KYC authentication shall only be carried out using OTP and/ or biometric authentication."

**Who calls UIDAI.** Requesting entities are AUAs (Authentication User Agencies, which receive a Yes/No answer) and KUAs (e-KYC User Agencies, which receive identity data), with Sub-AUAs and Sub-KUAs working through them. Requests travel to the CIDR through ASAs (Authentication Service Agencies) "through secured leased line connectivity", and "The CIDR returns a digitally signed Yes/No response or where applicable, e-KYC data" (UIDAI, Authentication Ecosystem).

**What a requesting entity may store** (Aadhaar (Authentication and Offline Verification) Regulations, 2021, consolidated copy of 15.12.2025):

| Rule | Text |
|---|---|
| Virtual ID, regulation 2(od) and 4A | "an interchangeable 16-digit random number mapped with the Aadhaar number"; holders "may use VID in lieu of Aadhaar number for online authentication or e-KYC"; "No entity shall store Virtual ID in its system." |
| UID Token, regulation 2(oc) | "a 72-character alphanumeric string generated by the Authority mapped to the Aadhaar number and specific to a requesting entity" |
| Logs, regulation 18 | Requesting entities keep authentication transaction logs, excluding the Aadhaar number, Virtual ID, ANCS Token or UID token in the request parameters, with the record of purpose disclosure and of consent, "but shall not, in any event, retain the PID information" (the encrypted personal identity data block). Logs are kept "for a period of 2 (two) years", then "archived for a period of five years or the number of years as required by the laws or regulations governing the entity, whichever is later", then deleted. |

**Offline e-KYC.** The holder downloads a KYC XML "digitally signed by UIDAI", zipped and protected with a "Share Phrase"; the receiving agency verifies the signature and may additionally check OTP or face (UIDAI, Aadhaar Paperless Offline e-KYC). This is the same pattern as validating a signed SAML assertion ([[08 - SAML Validation Rules]]), and the same rules apply: verify the signature against UIDAI's published certificate, not one embedded in the file.

**Who may use Aadhaar authentication.** The Aadhaar Authentication for Good Governance Amendment Rules, 2025, notified 31 January 2025, enable "both government and non-government entities to avail Aadhaar authentication service" for public-interest purposes. An entity applies to the concerned Central or State ministry or department; "The applications will be examined by UIDAI and MeitY will issue the approval based on the recommendation of UIDAI" (PIB 2098223).

What this means for an IAM engineer:

- Aadhaar is an identity proofing source (who is this person), not a login method for your app. Use it, where permitted, at onboarding or for high-risk actions; keep your own identifier (the Kratos identity UUID) as the subject everywhere.
- Never use the Aadhaar number, VID or UID token as `sub`, as a Kratos identifier, in a JWT, or in logs. The regulations restrict storing them, and a JWT claim is copied into every log and cache it passes through ([[02 - JWT Claims and Validation Checklist]]).
- You cannot call UIDAI directly from an Ory hook as an ordinary SaaS company. Access goes through approval and an AUA/KUA, or an approved intermediary; design the integration as an external verification step whose result (verified yes/no, timestamp, method) is stored as identity metadata, not the raw data ([[02 - Identity Schemas and Traits]]).

## DigiLocker

DigiLocker is MeitY's document wallet, "Operated by the National e-Governance Division". Its own page states: "Issued documents available through DigiLocker are deemed at par with corresponding physical originals under Rule 9A of the Digital Locker Rules, 2016, subject to applicable law and issuer requirements." Partners are either Issuers ("Authorized organizations that issue digital documents directly to users through DigiLocker", for example CBSE and the Income Tax Department) or Requesters ("Entities that request access to documents for verification purposes", for example banks and telecom providers). On 2026-11-29 the partner page reported 2984 issuers, 5203 requesters and 78.11 crore users. Onboarding starts with registration by an authorised representative, a verification call and acceptance of the terms of use.

For an IAM engineer, DigiLocker is a verified-document source for onboarding and KYC (Know Your Customer) style checks, comparable to Aadhaar offline e-KYC: the user consents in DigiLocker, your service receives a document, and you store the verification outcome rather than the document when you can.

> [!question] Verify against current documentation
> The technical protocol DigiLocker uses for requester integration (authorization flow, scopes, token formats) is documented in partner materials that were not read for this page. Read the partner API documentation before assuming it is standard OAuth 2.0 or OpenID Connect, and apply the checks in [[01 - OAuth and OIDC Parameter Cheatsheet]] to whatever it is.

## RBI authentication directions for digital payments

The Reserve Bank of India (Authentication mechanisms for digital payment transactions) Directions, 2025 (25 September 2025) apply to "all Payment System Providers and Payment System Participants (banks and non-banks)" and to "all domestic digital payment transactions, unless specifically exempted". Compliance is due "by April 01, 2026". Key rules:

- **Two factors.** "All digital payment transactions shall be authenticated by at least two distinct factors of authentication", with listed exemptions such as small-value contactless card transactions (paragraph 6(a), Annexure-1).
- **One dynamic factor.** For transactions other than card-present ones, "at least one of the factors of authentication is dynamically created or proven, i.e., the proof of possession of the factor, being sent as part of the transaction, is unique to that transaction" (paragraph 6(b)).
- **Independence.** "compromise of one factor does not affect reliability of the other" (paragraph 6(c)).
- **Factors** are "something the user has", "something the user knows" or "something the user is", and "may comprise, inter-alia, password, SMS based OTP, passphrase, PIN, card hardware, software token, fingerprint, or any other form of biometrics (device native or Aadhaar based)" (paragraph 5).
- **Risk-based checks** beyond two factors are allowed based on "transaction location, user behaviour patterns, device attributes, historical transaction profile" (paragraph 8).
- **Liability.** "If any loss arises out of transactions effected without complying with these directions, the issuer shall compensate the customer for the loss in full without demur", and issuers "shall ensure adherence to the provisions of Digital Personal Data Protection Act, 2023" (paragraph 9).

What this means for an IAM engineer: the "dynamic" requirement is transaction binding, which is stronger than "the user passed MFA at login". A passkey assertion over a challenge that encodes the transaction, or a one-time code tied to the amount and payee, meets the idea; a long-lived session cookie does not. This is the payments analogue of step-up authentication ([[05 - Step-Up Authentication Challenge]], [[08 - MFA, Passkeys and Step-Up in Kratos]]) and of Rich Authorization Requests ([[02 - PAR, JAR and RAR]]). These directions bind payment system participants, not every app.

## What Indian enterprise customers are likely to ask a B2B SaaS vendor

No primary government source lists "questions customers ask". The table below is derived from the instruments above: if a customer is itself bound by them, these are the questions its security and privacy reviewers need you to answer. Treat it as a preparation checklist, not as a claim about any specific customer.

| Likely question | Comes from | What to have ready on an Ory-based platform |
|---|---|---|
| Can you send us authentication logs for our tenant within hours, and keep them for 180 days? | CERT-In (ii), (iii), (iv) | Per-tenant filterable login, session, token and admin events with successful and failed attempts; documented retention; a tested export ([[07 - Audit Trails and Identity Events]]) |
| Where are logs and identity data stored? Can they be in India? | CERT-In (iv) and FAQ Q 35; DPDP Rules localisation for Significant Data Fiduciaries (PIB) | A deployment that can run Kratos, Hydra and their PostgreSQL in an Indian region ([[09 - Running Ory on Kubernetes]]) |
| Will you tell us about a breach fast enough for us to meet our own 6-hour CERT-In clock and our DPDP breach intimation? | CERT-In (ii); DPDP section 8(6) | A contractual notification time shorter than six hours and a runbook that can list affected identities ([[12 - Incident Response for Identity]]) |
| Are your clocks synchronised to a traceable source? | CERT-In (i) | NTP configuration evidence for every node |
| You are our Data Processor. Can you erase a user's data on our instruction, including from downstream systems? | DPDP sections 8(2), 8(7) | Deprovisioning through SCIM or an admin API, Kratos identity deletion, Hydra consent revocation, Keto tuple cleanup, backup expiry policy ([[06 - Offboarding Done Completely]]) |
| Can our employees sign in with our own IdP, and can we deprovision them centrally? | Security safeguards (DPDP 8(5)); enterprise practice | Enterprise SSO through Polis (SAML or OIDC) and SCIM directory sync ([[05 - Enterprise SSO with SAML and OIDC]], [[02 - Polis Directory Sync]]) |
| Do you support phishing-resistant MFA for administrators? | Security safeguards; RBI directions for payment features | Passkeys and TOTP in Kratos, step-up for admin actions ([[08 - MFA, Passkeys and Step-Up in Kratos]]) |
| Do you store Aadhaar numbers? | Aadhaar Regulations 2021 | "No" as the design default; store verification outcomes only |

## How Ory features map to these obligations

| Obligation | Ory v26.2.0 building block | Caveat from this book |
|---|---|---|
| Erasure (DPDP 8(7), 12) | Kratos `DELETE /admin/identities/{id}`; `DELETE /admin/identities/{id}/sessions`; Hydra `DELETE /admin/oauth2/auth/sessions/consent?subject=` and `DELETE /admin/oauth2/auth/sessions/login` | Deleting the identity does not touch other systems; Keto tuples and downstream copies need their own cleanup ([[03 - Namespaces, Relations, Tuples and Subject Sets]]) |
| Consent withdrawal for third-party apps (DPDP 6(4)) | Hydra consent sessions per subject and client | Revocation invalidates access tokens Hydra knows about; self-contained JWT access tokens stay valid until `exp` unless resource servers introspect ([[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]]) |
| Security safeguards (DPDP 8(5)) | Network isolation of admin APIs, Oathkeeper or gateway in front | Kratos and Hydra admin APIs are unauthenticated; Kratos admin can export password hashes and decrypted OIDC tokens ([[10 - Admin APIs and Identity Management]]) |
| Logs with successful and failed events (CERT-In iv, FAQ Q 37) | JSON logs, OpenTelemetry traces with identity span events | Identity events exist only inside sampled traces; Kratos trusts client IP headers without a proxy check, so logged IPs can be forged unless the proxy overwrites them ([[11 - Observability for Identity]]) |
| Breach scoping (DPDP 8(6), CERT-In ii) | Session listing per identity, Hydra token tables | Kratos has no idle session timeout, so "sessions active during the incident" may be a long list ([[05 - Sessions, Cookies and Tokens in Kratos]]) |

## In the homelab

Your homelab runs Grafana, Airflow (public at `airflow.sanskararora.in`), vmui and VictoriaLogs, GoatCounter and your site. Two observations, then decisions that are yours:

- **The DPDP Act's personal-use exclusion.** Section 3(c)(i) excludes "personal data processed by an individual for any personal or domestic purpose". A homelab that holds only your own accounts sits close to that text. Once friends or family get accounts, or GoatCounter collects visitors' data from your public site, whether the exclusion still covers you is a legal question, not an engineering one.
- **CERT-In's addressees.** The directions name "service providers, intermediaries, data centres, body corporate and Government organisations". An individual's homelab is not obviously on that list. The practices are still worth copying because they make incident response possible: traceable time, authentication logs with failures, and a retention period long enough to investigate.
- **Current log retention.** `apps/homelab/monitoring/victoria-logs.yaml` in the lab repository sets `retentionPeriod: 14d` and `retentionDiskSpaceUsage: 10` (GiB), with the comment "14 days, and never more than 10 GiB" (repository commit `10ea867`, 2026-11-27). An attack noticed after two weeks would have no logs left.

> [!question] Decision for you: authentication log retention in the homelab
> Options, once Ory is deployed in the capstone:
> - **Keep 14 days for everything.** Cheapest; fine for debugging; too short to investigate a slow compromise.
> - **Separate stream for identity events at 180 days.** Mirrors the CERT-In figure; identity events are small, so disk cost is modest; needs a second VictoriaLogs instance or retention per stream, and strict filtering so cookies and tokens never enter it.
> - **Ship identity events off-box** (for example to object storage) with a long retention and keep VictoriaLogs at 14 days. Survives a homelab disk loss; adds a component to run and secure.
> Record the choice for [[13 - Operating Identity in the Homelab]].

**Next:** [[10 - Interview and System Design Question Bank]]
