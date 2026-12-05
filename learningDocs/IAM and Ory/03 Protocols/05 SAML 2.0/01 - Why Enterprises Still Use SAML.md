#iam-ory #protocols #polis

# Why enterprises still use SAML

> [!abstract] What you will learn
> - What SAML 2.0 is in one paragraph: an XML format for signed statements about a user, plus rules for carrying them through a browser.
> - Where SAML came from (SAML 1.0 in 2002, 2.0 in March 2005) and which older efforts it merged.
> - The vocabulary every later chapter uses: identity provider, service provider, assertion, binding, profile, metadata, entity ID.
> - Where SAML is entrenched today, measured on real data: more than ten thousand entities in one research-and-education federation.
> - What SAML does well (federation at scale, pre-agreed trust, rich attributes, no JavaScript needed) and what it does badly.
> - How open-source Ory deals with SAML: not in Kratos itself, but through Ory Polis.

## The problem

You build a product. A large customer signs, and their IT team sends a two-line email: "We use SSO. Here is our IdP metadata URL; please send us your entity ID and ACS URL." The words are SAML words. Their workforce logs in to dozens of SaaS products through one identity provider (IdP), the system that authenticates employees, such as Entra ID, Okta, ADFS (Microsoft's Active Directory Federation Services), Keycloak or Shibboleth. That IdP has spoken SAML for years, their audit processes assume it, and they are not going to switch protocols for you.

OpenID Connect (OIDC, the identity layer on OAuth 2.0 from [[01 - What OIDC Adds to OAuth]]) is newer, JSON-based and easier to implement. So why does a protocol from 2005 still decide whether you close enterprise deals? This chapter answers that, gives you the vocabulary, and shows with real numbers how widespread it is. The rest of the sub-module takes the protocol apart message by message.

## SAML in one paragraph

SAML, the Security Assertion Markup Language, is an OASIS standard (OASIS is the standards consortium that publishes it). The technical overview describes it as "an XML-based framework for describing and exchanging security information between on-line business partners", expressed as "portable SAML assertions that applications working across security domain boundaries can trust" ([SAML V2.0 Technical Overview, §2](https://docs.oasis-open.org/security/saml/Post2.0/sstc-saml-tech-overview-2.0.html)). In practice: the IdP signs an XML document, the *assertion*, that says "this is Asha, she authenticated with a password at 10:02, her email is asha@example.com, and this statement is meant for app.example.com only". The browser carries it to the application, and the application checks the signature with a key it was given in advance.

## A short history

| Year | Event | Source |
|---|---|---|
| November 2002 | SAML 1.0 | Revision history in the SAML 2.0 assertion schema ([saml-core-2.0-os §2.1](https://docs.oasis-open.org/security/saml/v2.0/saml-core-2.0-os.pdf)) |
| September 2003 | SAML 1.1 | Same revision history |
| 15 March 2005 | SAML 2.0 published as an OASIS Standard (approved by the OASIS membership on 1 March 2005) | Title page and "Status" paragraph of every 2.0 document |
| 2005 to 2012 | Errata, last consolidated as "Errata 05" on 1 May 2012 | [SAML V2.0 Errata 05](https://docs.oasis-open.org/security/saml/v2.0/errata05/os/saml-v2.0-errata05-os.html) |

SAML 2.0 was a merger. The executive overview says it "unifies the building blocks of federated identity in SAML V1.1 with input from higher education's Shibboleth initiative and the Liberty Alliance's Identity Federation Framework" ([SAML V2.0 Executive Overview, 12 April 2005](https://www.oasis-open.org/committees/download.php/13525/sstc-saml-exec-overview-2.0-cd-01-2col.pdf)). That merger explains two things you will see later: the research-and-education world (Shibboleth's home) adopted SAML 2.0 deeply, and the specification carries features from Liberty, such as pseudonymous identifiers and single logout, that most deployments never use.

The 2.0 standard has not had a new version since 2005. It changes through errata and separate profiles. That stability is part of its appeal to enterprises and part of its cost: the security lessons of the last twenty years live in errata, best-practice documents and library code, not in the core text.

## The vocabulary

| Term | Plain meaning | Our example |
|---|---|---|
| Principal | The user being authenticated | Asha |
| Identity provider (IdP) | Authenticates the principal and issues assertions | `idp.example.com` (Keycloak in the demos) |
| Service provider (SP) | The application that consumes assertions; the relying party | `app.example.com` |
| Entity ID | A URI that names an IdP or SP; the SAML equivalent of an OAuth `client_id` and OIDC `iss` | `http://app.example.com:20610/saml/metadata` |
| Assertion | The signed XML statement about the principal ([[03 - Assertions, Subjects, NameID and Conditions]]) | Asha's login at 10:02 |
| Protocol message | A request or response that carries assertions: `AuthnRequest`, `Response`, `LogoutRequest` | |
| Binding | How a message travels over HTTP: redirect URL, auto-posted form, or a reference resolved over a back channel ([[05 - Bindings - Redirect, POST and Artifact]]) | HTTP-Redirect, HTTP-POST, HTTP-Artifact |
| Profile | A recipe that combines messages and bindings for one use case | Web Browser SSO profile, Single Logout profile |
| Metadata | An XML document in which each party publishes its entity ID, endpoints and keys ([[04 - Metadata and Certificates]]) | Keycloak's `/protocol/saml/descriptor` |
| ACS URL | Assertion Consumer Service: the SP endpoint that receives the `Response` | `/saml/acs` |

The specification set is several documents: core (assertions and protocols), bindings, profiles, metadata, authentication context, conformance, security and privacy considerations, and the glossary. The technical overview's "Documentation Roadmap" ([§2.2](https://docs.oasis-open.org/security/saml/Post2.0/sstc-saml-tech-overview-2.0.html)) maps them. Every chapter here cites the document and section it relies on.

```mermaid
sequenceDiagram
    participant B as Asha's browser
    participant SP as app.example.com (SP)
    participant IdP as idp.example.com (IdP)
    Note over SP,IdP: Before any login: SP and IdP exchanged metadata (entity IDs, URLs, certificates)
    B->>SP: GET /hello
    SP-->>B: 302 to IdP with an AuthnRequest
    B->>IdP: AuthnRequest
    IdP-->>B: Login page, then an auto-submitting form with a signed Response
    B->>SP: POST /saml/acs (Response)
    Note over SP: Verify signature with the IdP key from metadata, check audience, time, InResponseTo
    SP-->>B: Session cookie for app.example.com
```

## What each party trusts

| Party | Trusts | Because |
|---|---|---|
| SP | Statements signed by a key listed in the IdP's metadata | It imported that metadata out of band, during onboarding |
| IdP | That the ACS URL in the SP's metadata belongs to the SP | Same onboarding; the IdP refuses to post assertions to unregistered URLs |
| Both | Nothing the browser says on its own | The browser is a courier. Every message it carries is signed or bound to a pending request |

The trust is set up *before* the first login, by exchanging metadata ([[03 - Trust, Metadata and Keys in Federation]]). Nothing is discovered during the login itself, and there is no dynamic client registration as OIDC offers; even a metadata URL is something both sides agreed on beforehand. Enterprises like that: a new trust relationship is a change ticket that a human approves.

## Seeing it: how many SAML entities are out there?

Research and education networks run the largest public SAML federations. eduGAIN connects national federations (InCommon in the US, the UK federation, DFN in Germany, and dozens more) and publishes one signed metadata file listing every member IdP and SP. Counting the entries in that file is a direct measure of SAML deployment.

`census.py` streams the file and counts roles, federations and bindings (Python 3.13, standard library only):

```python
"""Stream the eduGAIN metadata aggregate (the research-and-education
interfederation) and count who speaks SAML. Python 3.13 stdlib only."""

import collections
import sys
import urllib.request
import xml.etree.ElementTree as ET

URL = "https://mds.edugain.org/edugain-v2.xml"
MD = "{urn:oasis:names:tc:SAML:2.0:metadata}"
DS = "{http://www.w3.org/2000/09/xmldsig#}"
RPI = "{urn:oasis:names:tc:SAML:metadata:rpi}"
SAML2B = "urn:oasis:names:tc:SAML:2.0:bindings:"


def binding(uri):
    return uri[len(SAML2B):] if uri.startswith(SAML2B) else uri

roles = collections.Counter()
federations = collections.Counter()
sso_bindings = collections.Counter()
acs_bindings = collections.Counter()
entities = 0
root_attrs, root_sig = {}, None

with urllib.request.urlopen(URL) as resp:
    print(f"GET {URL}\n  Last-Modified: {resp.headers.get('Last-Modified')}  Content-Length: {resp.headers.get('Content-Length')}")
    depth = 0
    for event, el in ET.iterparse(resp, events=("start", "end")):
        if event == "start":
            depth += 1
            if depth == 1:
                root_attrs = dict(el.attrib)
            continue
        depth -= 1
        if depth == 1 and el.tag == DS + "Signature":
            root_sig = (el.find(f"{DS}SignedInfo/{DS}SignatureMethod").get("Algorithm"),
                        el.find(f"{DS}SignedInfo/{DS}Reference/{DS}DigestMethod").get("Algorithm"))
            el.clear()
        if depth == 1 and el.tag == MD + "EntityDescriptor":
            entities += 1
            ri = el.find(f"{MD}Extensions/{RPI}RegistrationInfo")
            if ri is not None:
                federations[ri.get("registrationAuthority")] += 1
            for r in ("IDPSSODescriptor", "SPSSODescriptor", "AttributeAuthorityDescriptor"):
                d = el.find(MD + r)
                if d is not None:
                    roles[r] += 1
                    if r == "IDPSSODescriptor":
                        for s in d.findall(MD + "SingleSignOnService"):
                            sso_bindings[binding(s.get("Binding"))] += 1
                    if r == "SPSSODescriptor":
                        for s in d.findall(MD + "AssertionConsumerService"):
                            acs_bindings[binding(s.get("Binding"))] += 1
            el.clear()
# (printing code omitted here; see demos/03-protocols/05-01-saml-in-the-wild/census.py)
```

Output (Python 3.13, captured 2026-11-29; two consecutive runs gave identical output because the file had not changed between them):

```text
GET https://mds.edugain.org/edugain-v2.xml
  Last-Modified: Sun, 29 Nov 2026 02:45:05 GMT  Content-Length: 94910136
  root: Name='http://edugain.org/' validUntil=2026-12-04T02:30:11Z
  aggregate signature: rsa-sha256 with digest sha256
entities: 10791
  IDPSSODescriptor                6667
  SPSSODescriptor                 4143
  AttributeAuthorityDescriptor    2556
registration authorities (federations): 83; largest five:
    2517  https://incommon.org
    1466  http://ukfederation.org.uk
     748  https://www.carsi.edu.cn
     594  https://www.aai.dfn.de
     490  https://www.renu.ac.ug
IdP SingleSignOnService endpoints by binding:
    6668  HTTP-Redirect
    5473  HTTP-POST
    3628  HTTP-POST-SimpleSign
    2693  urn:mace:shibboleth:1.0:profiles:AuthnRequest
     397  SOAP
      11  HTTP-Artifact
       1  urn:mace:shibboleth:2.0:profiles:AuthnRequest
SP AssertionConsumerService endpoints by binding:
    8492  HTTP-POST
    2952  HTTP-Artifact
    2878  HTTP-POST-SimpleSign
    2698  PAOS
    1746  urn:oasis:names:tc:SAML:1.0:profiles:browser-post
    1142  urn:oasis:names:tc:SAML:1.0:profiles:artifact-01
       5  HTTP-Redirect
       1  urn:oasis:names:tc:SAML:2.0:profiles:holder-of-key:SSO:browser
       1  urn:oasis:names   :tc:SAML:1.0:profiles:browser-post
```

### Reading the output

- **Scale.** 10,791 entities from 83 federations: 6,667 identity providers (universities, research labs) and 4,143 service providers (journals, research tools, cloud services). Any of them can establish trust with the others through this single file, subject to each party's own policy. That is federation at a scale OIDC has not reached in this sector.
- **One signed file is the trust anchor.** The whole aggregate (95 MB) is signed once with RSA-SHA256 and expires on its `validUntil` date five days later, so consumers must refresh it. The script counts but does not verify the signature; a real consumer must verify it against the federation's published signing certificate before trusting a single key inside ([[04 - Metadata and Certificates]]).
- **HTTP-Redirect in, HTTP-POST back.** IdPs accept requests by redirect (6,668 endpoints) and SPs receive responses by POST (8,492). That is the combination you will capture in [[06 - SP-Initiated SSO Annotated]].
- **Legacy never leaves.** 2,693 IdP endpoints still advertise the Shibboleth 1.x `AuthnRequest` profile and 2,888 SP endpoints the SAML 1.x bindings. Protocols in federations retire slowly because every member must move.
- **Messy data is normal.** The last line is a binding URI with stray spaces in it, published in signed production metadata. Real SAML interoperability is about tolerating, and safely rejecting, what partners actually send.
- **Changes between runs.** The counts change whenever the federation republishes (the `Last-Modified` date). Your numbers will differ.

> [!question] Verify against current documentation
> Enterprise products (Entra ID, Okta, Google Workspace, GitHub Enterprise and most SaaS admin consoles) document SAML 2.0 SSO support. Exact features, such as signed requests, encrypted assertions, single logout or IdP-initiated login, differ per product and change over time. Check each vendor's current documentation instead of assuming.

## What SAML does well

| Strength | Why it matters to enterprises |
|---|---|
| Trust agreed in advance through metadata | Onboarding is a reviewed change, not a self-service registration. Keys and endpoints are pinned per partner. |
| Federation at scale | One signed aggregate file lets thousands of parties trust each other through a federation operator, as eduGAIN shows. |
| Rich, typed attributes | Attribute statements carry groups, roles, department, employee number in a standardised envelope, with attribute profiles for LDAP and X.500 names ([saml-profiles-2.0-os §8](https://docs.oasis-open.org/security/saml/v2.0/saml-profiles-2.0-os.pdf)). |
| Pseudonymous identifiers | Persistent and transient NameIDs let an IdP give each SP a different identifier for the same person ([[03 - Assertions, Subjects, NameID and Conditions]]). |
| Works with no JavaScript at the SP | The SP needs one POST endpoint and an XML signature library. No token endpoint, no client secret, no back channel in the common case. |
| Installed base and audit history | Products, auditors and procurement checklists already ask for it. |

## What SAML does badly

| Weakness | Consequence | Chapter |
|---|---|---|
| XML signatures are hard to verify correctly | Signature wrapping attacks have bypassed real SAML libraries | [[02 - XML and XML Signatures for Non-XML People]] |
| Bearer assertions travel through the browser | A captured response can be replayed or injected unless the SP keeps state | [[07 - IdP-Initiated SSO and RelayState]], [[08 - SAML Validation Rules]] |
| Many optional features | Two "SAML 2.0" products can fail to interoperate | [[05 - Bindings - Redirect, POST and Artifact]] |
| No API authorization story | SAML logs users in to web apps; calling APIs needs OAuth anyway | [[10 - SAML vs OIDC]] |
| Logout across many SPs is fragile | Single logout often leaves sessions alive | [[09 - Single Logout and Its Limits]] |
| Manual certificate rollover | Expired or rotated IdP keys break logins for every SP that did not refresh | [[04 - Metadata and Certificates]] |

## How it looks in Ory

Ory's open-source v26.2.0 releases do not include a SAML service provider in Kratos or Hydra. Kratos's source contains only API types for a `saml` method, no strategy, and its organizations feature (per-customer SAML and OIDC connections) is Ory Network or Ory Enterprise License (OEL) only, as established in [[07 - Social, Enterprise and B2B SSO]]. Hydra speaks OAuth 2.0 and OIDC only.

The open-source route is **Ory Polis** (formerly BoxyHQ Jackson, Apache-2.0). Polis acts as the SAML SP towards each customer's IdP and presents the result to your app, or to Kratos, as an ordinary OAuth 2.0 / OIDC provider ([[01 - Ory Polis - Enterprise SSO as OAuth]], [[Lab 13 - SAML SSO Through Polis]]). This sub-module teaches the SAML side so you can configure, debug and threat-model what Polis does for you.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Customer IT asks for "entity ID and ACS URL" and you have neither | No SAML SP; plan Polis or another SP library before the deal closes |
| A partner federation's metadata stops loading | Its `validUntil` passed and nobody refreshed it, or its signing certificate changed |
| Two products both "support SAML 2.0" but cannot log in | Mismatched bindings, NameID formats, signing requirements or attribute names |
| Login breaks for every user on one day | IdP signing certificate rotated without the SP getting new metadata |

## Debugging

- Start from metadata. Ask for the partner's metadata file, not screenshots of settings. Most interop problems are visible by comparing the two metadata documents.
- Capture one real `Response` and decode it ([[04 - Reading SAML Messages]]). A browser extension or the demo harness in this sub-module shows every message.
- Check versions and bindings: is the partner sending SAML 2.0 (`urn:oasis:names:tc:SAML:2.0:protocol`) or a SAML 1.x profile?

## When to use SAML

| Situation | Choose |
|---|---|
| Enterprise customer whose IdP only offers SAML, or whose policy mandates it | SAML (through Polis in the Ory stack) |
| Joining a research-and-education federation | SAML; it is the federation's protocol |
| New internal apps, mobile apps, APIs | OIDC and OAuth 2.0 |
| Customer offers both OIDC and SAML | OIDC usually, for simpler implementation ([[10 - SAML vs OIDC]]) |
| You need users to call your API with tokens | OAuth 2.0, whatever the login protocol |

## Key takeaways

- SAML 2.0 is a 2005 OASIS standard: signed XML assertions about a user, carried through the browser, with trust agreed in advance through metadata.
- It merged SAML 1.1, Shibboleth and Liberty ID-FF, which is why research networks and enterprises adopted it widely.
- The vocabulary: IdP, SP, entity ID, assertion, protocol message, binding, profile, metadata, ACS URL.
- eduGAIN alone lists 10,791 SAML entities from 83 federations, and still carries SAML 1.x endpoints: SAML is entrenched and changes slowly.
- Its strengths are pre-agreed trust, federation at scale, rich attributes and pseudonyms. Its weaknesses are XML signature complexity, bearer assertions in the browser, optionality and fragile logout.
- Open-source Ory has no SAML in Kratos or Hydra; Ory Polis bridges SAML to OAuth/OIDC.

## Common misconceptions

- **"SAML is obsolete."** It is old, not obsolete. It is the default in enterprise SSO and research federations, as the census shows.
- **"SAML and OIDC are interchangeable, so pick one."** For login, often yes; but your customers' IdPs decide, and APIs need OAuth either way.
- **"SAML is secure because it is signed."** Signatures are only as good as their verification. Most real SAML vulnerabilities are verification bugs ([[02 - XML and XML Signatures for Non-XML People]]).
- **"SAML 2.0 means one thing."** It is a toolkit of optional bindings, formats and features. Interoperability needs agreement on the specific choices.

## Self-check questions

1. In one sentence each, what are an IdP, an SP, an assertion, a binding and a profile?
2. Which three efforts did SAML 2.0 merge, and why does that matter for where it is deployed?
3. How does an SP come to trust an IdP's signing key, and when does that happen?
4. In the census output, what does the single signature on the aggregate protect, and what must a consumer do before trusting it?
5. Why do 2,693 IdP endpoints still list a Shibboleth 1.x profile?
6. In the open-source Ory stack, which component acts as the SAML SP?

> [!success]- Answers
> 1. The IdP authenticates the user and issues assertions; the SP is the application that consumes them; an assertion is a signed XML statement about the user; a binding is how a message travels over HTTP (redirect, POST, artifact); a profile is a recipe combining messages and bindings for a use case such as browser SSO.
> 2. SAML 1.1, Internet2's Shibboleth (higher education) and the Liberty Alliance's Identity Federation Framework. Shibboleth's roots explain the deep research-and-education adoption; Liberty's explain features such as pseudonyms and single logout.
> 3. Through metadata exchanged out of band during onboarding, before the first login. The SP imports the IdP's metadata, which lists its signing certificates.
> 4. It protects the integrity and origin of every entity's keys and endpoints in the file. A consumer must verify that signature against the federation operator's certificate, obtained out of band, and honour `validUntil`.
> 5. Federations retire protocols only when every member has moved; publishing extra endpoints costs little, so old ones linger.
> 6. Ory Polis. Kratos open source has no SAML strategy and Hydra speaks only OAuth/OIDC.

## Exercises

1. Extend `census.py` to count how many SPs declare `WantAssertionsSigned="true"` and how many IdPs declare `WantAuthnRequestsSigned="true"`. What do the proportions tell you about default configurations?
2. Download the eduGAIN signing certificate from the operator's site and verify the aggregate signature with a library of your choice. Record what you had to trust to get the certificate.
3. Pick two SaaS products you use and find their SAML setup documentation. List the bindings, NameID formats and signing options each supports, and mark the combinations that would not interoperate.

## What changed in your mental model?

Before: SAML is a legacy protocol that OIDC replaced. After: SAML is a mature federation technology with a huge installed base, built around trust agreed in advance and published in signed metadata. Its weaknesses are concrete (XML signature verification, bearer assertions, optional features, logout), and the rest of this sub-module shows each one on the wire.

## Can you explain this to a teammate?

A teammate says "nobody uses SAML anymore, let's tell the customer to use OIDC". Using the census output and the "what SAML does well" table, explain in two minutes why the customer will likely refuse, and how the Ory stack can still serve them.

## Red-team this design

> To close an enterprise deal fast, the team adds SAML login by copying a 200-line "minimal SAML SP" from a blog post. It base64-decodes the `SAMLResponse`, finds the first `<ds:Signature>` anywhere in the document, verifies it with the certificate embedded in that same signature's `<KeyInfo>`, and logs in whoever is named in the first `<NameID>`. The customer's metadata URL is stored but never fetched, "because the certificate is in every response anyway".

What can go wrong?

> [!success]- Discussion
> - **Trusting the key the attacker sends.** Verifying with the certificate inside the message proves only that someone signed it. Mallory signs her own forged response with her own key and is accepted. The trusted key must come from the IdP's metadata.
> - **Signature wrapping.** "First signature anywhere" and "first NameID anywhere" can refer to different elements; a wrapped response passes ([[02 - XML and XML Signatures for Non-XML People]]).
> - **No audience, time, recipient or `InResponseTo` checks.** Assertions for other SPs, expired assertions, replayed and injected assertions all pass ([[08 - SAML Validation Rules]]).
> - **No metadata refresh.** Even with a pinned key, rotation will break login or tempt someone to disable checks.
> - **Fix:** use a maintained SP library (or Polis), load trust from metadata, and test with the validation matrix in [[08 - SAML Validation Rules]].

## Common interview and system-design question

*"A large customer requires SAML SSO. How would you add it to a product whose identity layer is OIDC-based?"* A strong answer explains the vocabulary (entity ID, ACS URL, metadata exchange), places a SAML SP at the edge rather than spreading XML handling through the codebase (a broker such as Ory Polis that turns SAML into OIDC for the rest of the system), covers per-customer metadata and key rollover, lists the validation an SP must do (signature with metadata keys, audience, recipient, time, `InResponseTo`, replay), discusses IdP-initiated login and logout expectations, and keeps API authorization on OAuth.

## What to build next

Read [[02 - XML and XML Signatures for Non-XML People]] next: every SAML security property rests on verifying an XML signature correctly. Then run the shared demo harness in `demos/03-protocols/05-00-saml-lab/` (Keycloak 26.8.2 as the IdP, a Go SP on `github.com/crewjam/saml` v0.6.3), which the following chapters use.

**Next:** [[02 - XML and XML Signatures for Non-XML People]]
