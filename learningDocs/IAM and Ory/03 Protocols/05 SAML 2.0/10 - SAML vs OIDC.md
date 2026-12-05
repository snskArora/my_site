#iam-ory #protocols

# SAML vs OIDC

> [!abstract] What you will learn
> - The same login done twice against one Keycloak 26.8.2 realm, once with SAML 2.0 and once with OpenID Connect (authorization code with PKCE), measured side by side.
> - Where the two protocols are the same underneath (browser-mediated SSO, signed statements about a user, an audience, a short lifetime) and where they really differ.
> - Why the delivery channel matters more than the token format: SAML posts the assertion through the browser, OIDC sends only a code through it.
> - How identifiers, audiences, lifetimes, signatures and logout compare, with the chapter in this book that covers each in depth.
> - How to decide which protocol to use for a new integration, and when you need both.
> - How the open-source Ory stack bridges them (Ory Polis).

## The problem

Every enterprise SSO project hits the question "SAML or OIDC?". Opinions are easy to find and usually about XML versus JSON. That is the least important difference. The ones that change your design are how the security token travels, what the protocol offers beyond login (API access, mobile apps, logout, discovery), and what your customers' IdPs and your own libraries actually support. [[05 - Enterprise SSO with SAML and OIDC]] looks at the business side; this chapter compares the protocols on the wire.

## Seeing it: one user, one IdP, two protocols

The demo uses the shared harness (`demos/03-protocols/05-00-saml-lab/`: Keycloak 26.8.2 distribution on OpenJDK 21, Go SP on `github.com/crewjam/saml` v0.6.3, Python 3.13 scripted browser). It registers two clients in the same realm: the SAML SP from its metadata, and a confidential OIDC client `app-oidc` with PKCE (S256) required. `compare.py` then logs Asha in once through each and prints the same properties for both. For OIDC it plays the client itself: builds the authorization request with `state`, `nonce` and a PKCE challenge, follows the browser redirects, then exchanges the code at the token endpoint ([[03 - Authorization Code Flow with PKCE]]).

`run.sh`:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
source ../05-00-saml-lab/env.sh
trap cleanup EXIT
rm -rf "$RUN"
kc_start > /dev/null
sp_start app 20610
python3 "$LAB/setup.py" client http://app.example.com:20610/saml/metadata saml.encrypt=false > /dev/null
python3 -c '
import sys
sys.path.insert(0, "../05-00-saml-lab")
import lab
lab.admin("POST", "/example/clients", {"clientId": "app-oidc", "protocol": "openid-connect", "publicClient": False,
  "secret": "demo-oidc-secret", "standardFlowEnabled": True, "redirectUris": ["http://app.example.com:20610/oidc/callback"],
  "attributes": {"pkce.code.challenge.method": "S256"}})
'
python3 compare.py
```

The OIDC half of `compare.py`, after the browser has returned to the callback with a code:

```python
    q = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
    assert q["state"][0] == state
    body = urllib.parse.urlencode({"grant_type": "authorization_code", "code": q["code"][0], "redirect_uri": REDIRECT, "client_id": "app-oidc", "client_secret": "demo-oidc-secret", "code_verifier": verifier}).encode()
    tok = json.load(lab.urllib.request.urlopen(KC + "/token", body))
    h, p = (b64url_json(x) for x in tok["id_token"].split(".")[:2])
```

The client secret is a fixed demo value for a throwaway local realm.

Output (Keycloak 26.8.2, crewjam/saml v0.6.3, Python 3.13, captured 2026-11-29):

```text
browser requests, IdP entry to app callback
   SAML: 3 (GET IdP, POST password, POST /saml/acs)
   OIDC: 3 (GET /auth, POST password, GET /oidc/callback)
request size
   SAML: 472 chars (SAMLRequest, deflated)
   OIDC: 268 chars (query string)
security token
   SAML: Response with signed Assertion (XML)
   OIDC: ID token (JWT), plus access and refresh tokens
token size
   SAML: 7043 bytes XML, 9392 chars base64
   OIDC: 1110 chars ID token; token response 3438 bytes JSON
how it reaches the app
   SAML: browser POST to /saml/acs (front channel)
   OIDC: back-channel POST /token with the code (browser carries only the code)
user identifier
   SAML: G-fd74909b-d718-4496-9d6e-3b5a5a59bd8f (NameID, transient)
   OIDC: 4beec643-160d-49a4-866c-bbd2aa420bd2 (sub)
audience
   SAML: http://app.example.com:20610/saml/metadata
   OIDC: app-oidc
signature
   SAML: rsa-sha256 XML-DSig, exc-c14n
   OIDC: RS256 JWS
lifetime
   SAML: 58s (Conditions NotOnOrAfter - IssueInstant)
   OIDC: 300s (exp - iat)
email
   SAML: asha@example.com
   OIDC: asha@example.com
```

A second run gave the same values except the identifiers (both random per realm, and the SAML one transient per login) and small variations in sizes caused by those random values.

## Reading the output

- **Same shape of flow.** Three browser requests from the IdP's entry point to the application in both: open the IdP, post the password, return to the app. Both are browser-mediated SSO with the IdP session cookie making the next login silent ([[02 - Logged In Here but Not There]]).
- **The token travels differently.** The SAML assertion, 7,043 bytes of XML containing Asha's attributes, went through the browser in a form post. The OIDC browser leg carried only a short-lived authorization code; the ID token came over a direct, client-authenticated `POST /token` (here also bound to the PKCE verifier). That is the artifact binding idea ([[05 - Bindings - Redirect, POST and Artifact]]) made the default. Consequences: the SAML assertion is exposed to the browser, extensions and anyone who can inject a form post; the OIDC code is useless without the client credentials and the verifier.
- **Size.** 9,392 base64 characters against a 1,110-character ID token. Irrelevant for a single login, relevant where tokens go into headers or URLs.
- **Identifiers.** The SAML NameID here was transient (the SP asked for that format); the OIDC `sub` is Keycloak's user ID, stable for this realm. SAML gives you a choice of formats, including pairwise persistent ones ([[03 - Assertions, Subjects, NameID and Conditions]]); OIDC has `sub`, public or pairwise depending on the client's subject type ([[02 - ID Tokens and Their Validation]]). In both, key accounts on issuer plus stable subject.
- **Audience.** The SAML audience is the SP's entity ID (a URL); the OIDC audience is the `client_id`. Same idea: the token is for this one relying party.
- **Signatures.** Both are RSA with SHA-256, over very different encodings. XML-DSig needs canonicalization and is prone to wrapping attacks ([[02 - XML and XML Signatures for Non-XML People]]); JWS signs the exact bytes of the header and payload ([[12 - JWT Algorithms, Keys and JWKS]]).
- **Lifetime.** Keycloak gave the SAML assertion a `Conditions` window ending 58 seconds after issue (60 seconds counted from its backdated `NotBefore`, plus a 5-minute confirmation window) and the ID token 300 seconds. Both are meant to be consumed once at login; the application then creates its own session ([[10 - Tokens vs Sessions]]).
- **Attributes.** Both carried the same email, from the same user record, through different mappers.

## Side by side

| Topic | SAML 2.0 | OpenID Connect |
|---|---|---|
| Standard | OASIS, 2005, plus errata | OpenID Foundation, 2014, on OAuth 2.0 |
| Encoding | XML, XML-DSig, XML Encryption | JSON, JWS, JWE |
| Token reaches the app | Usually through the browser (HTTP-POST); optionally by artifact | Usually by back channel (code exchange) |
| Binding to the login attempt | `InResponseTo` and SP request state; none for IdP-initiated | `state`, `nonce`, PKCE |
| Configuration | Metadata exchanged per partner, often manually | Discovery document and JWKS URL, fetched automatically ([[03 - Discovery, JWKS and Key Rotation]]) |
| Key rotation | Publish-then-activate, SPs often refresh by hand ([[04 - Metadata and Certificates]]) | Clients refetch JWKS on unknown `kid` |
| API access | Not covered (separate profiles exist, little used) | OAuth access tokens are part of the same flow |
| Native and mobile apps | Awkward (the ECP, Enhanced Client or Proxy, profile exists, rarely supported) | Designed for it (PKCE, system browser) |
| Logout | Front-channel or SOAP (server-to-server XML) single logout (SLO), fragile ([[09 - Single Logout and Its Limits]]) | Front-channel, back-channel and RP-initiated logout, also fragile ([[07 - Session Management and Logout in OIDC]]) |
| Typical users | Enterprise SaaS, higher education federations, government | New applications, consumer login, mobile, APIs, cloud workloads |
| Biggest implementation risk | XML signature handling, missing validation checks | Token validation shortcuts, redirect URI handling |

## Choosing

| Situation | Use |
|---|---|
| New application, you control the IdP | OIDC |
| B2B SaaS selling to enterprises | Accept both: SAML because many customer IdPs and admins expect it, OIDC for the rest |
| Joining eduGAIN or a national federation | SAML ([[01 - Why Enterprises Still Use SAML]]) |
| Mobile or native app | OIDC with PKCE |
| Application also calls APIs on the user's behalf | OIDC (login and access tokens in one flow) |
| Legacy application that only speaks SAML | SAML, or put a SAML-to-OIDC bridge in front of a modern IdP |
| Machine-to-machine | Neither; OAuth client credentials or workload identity ([[03 - CI and CD Workload Identity Federation]]) |

> [!tip] Accept SAML at the edge, use OIDC inside
> A common architecture terminates SAML from customer IdPs in one well-tested component and issues OIDC to everything behind it. Only that component handles XML signatures, metadata and SAML validation; every internal application uses one modern protocol. Ory Polis plays exactly that role in the open-source Ory stack.

## How it looks in Ory

Ory's core components (Kratos, Hydra) speak OIDC and OAuth, not SAML. The open-source route to SAML is Ory Polis: it acts as the SAML SP for each customer IdP connection, validates the assertion, and exposes the result to Kratos as an OAuth 2.0/OIDC provider, so Kratos sees a normal OIDC social-sign-in style provider ([[01 - Ory Polis - Enterprise SSO as OAuth]], [[Lab 13 - SAML SSO Through Polis]]). Ory Network (the hosted service) and the commercial Ory Enterprise License (OEL) also offer SAML enterprise SSO through Kratos organizations, a feature absent from the open-source build ([[07 - Social, Enterprise and B2B SSO]]); in self-hosted, open-source setups, Polis is the component to deploy.

> [!question] Verify against current documentation
> Which Ory Network plans include SAML SSO, and how it relates to self-hosted Polis, changes over time. Check Ory's current pricing and documentation before choosing between them.

## Failure modes

| Symptom | Likely cause |
|---|---|
| SAML integration takes weeks per customer | Manual metadata exchange and attribute mapping; standardize a connection checklist |
| OIDC integration with an enterprise IdP fails on claims | Missing groups or email claims; enterprise IdPs often need explicit claim configuration |
| Different user identifiers after moving a customer from SAML to OIDC | NameID and `sub` are different values; plan account linking by stable attribute |
| Internal apps each implement SAML differently | No central SAML termination; bugs multiply |
| Mobile app cannot use SAML login | SAML assumes a browser POST to an SP endpoint |

## Debugging

- Decode both on the wire: SAML with base64 and inflate ([[04 - Reading SAML Messages]]), OIDC by reading the redirect chain and decoding the ID token ([[03 - Tracing OAuth and OIDC Redirect Chains]]).
- When migrating, log in with both protocols for the same user and compare identifiers and attributes, as this demo does.
- Check the same five properties for either protocol: issuer, audience, subject, time window, binding to the login attempt.

## When to use each

| Requirement | SAML | OIDC |
|---|---|---|
| Must federate with enterprise or education IdPs that only offer SAML | Yes | No |
| Mobile, single-page or native clients | Avoid | Yes |
| API authorization in the same flow | No | Yes |
| Automatic key and endpoint discovery | No | Yes |
| Encrypted assertions for attribute privacy in transit through the browser | Yes | Code flow avoids the issue |
| Smallest, simplest validation code | No | Yes |

## Key takeaways

- The same Keycloak login took three browser requests with either protocol; the difference is in what the browser carried.
- SAML delivered a 7,043-byte signed XML assertion through the browser; OIDC sent only a code through the browser and fetched a 1,110-character ID token over a client-authenticated back channel.
- Both express the same core facts (issuer, subject, audience, time window, attributes); their names and encodings differ.
- OIDC adds discovery, automatic key rotation, API access tokens and native-app support; SAML has federation reach and enterprise ubiquity.
- For new systems use OIDC internally, and accept SAML at a single, well-tested edge component such as Ory Polis when customers require it.

## Common misconceptions

- **"OIDC is more secure because JSON."** The bigger difference is the back-channel code exchange and `state`/`nonce`/PKCE; both are secure when validated correctly.
- **"SAML is obsolete."** It is still the federation protocol of research and education and of much enterprise SaaS.
- **"Switching protocols keeps the same user IDs."** NameID and `sub` are different values.
- **"OIDC solves logout."** It has its own front- and back-channel logout with the same fundamental limits.

## Self-check questions

1. What did the browser carry to the application in each protocol in the demo?
2. Which OIDC mechanisms play the role of SAML's `InResponseTo`?
3. Why is the SAML audience a URL and the OIDC audience a short string?
4. Name three things OIDC offers that SAML Web Browser SSO does not.
5. In which situation is SAML the only practical choice?
6. Why put SAML termination in one component?

> [!success]- Answers
> 1. SAML: the full signed assertion in a form post. OIDC: only the authorization code (and `state`) in a redirect.
> 2. `state` (binds the response to the browser's request), `nonce` (binds the ID token to the request) and PKCE (binds the code to the client instance that started the flow).
> 3. SAML audiences are entity IDs, which are conventionally URLs; OIDC audiences are `client_id` values.
> 4. Discovery and JWKS-based key rotation, OAuth access tokens for APIs in the same flow, and native/mobile support with PKCE.
> 5. Federating with IdPs that only offer SAML, such as eduGAIN members or many enterprise customers.
> 6. XML signature handling and SAML validation are error-prone; one tested implementation is safer than many, and internal apps can use one modern protocol.

## Exercises

1. Extend `compare.py` to request a persistent NameID and set the OIDC client to pairwise subjects. Compare stability across two logins and two clients.
2. Add the OIDC logout flow for `app-oidc` and compare it with scenario A of [[09 - Single Logout and Its Limits]].
3. Configure Keycloak's SAML client to use the artifact binding and repeat the comparison. Which rows of the table change?
4. Write a one-page decision record for a fictional B2B SaaS choosing its SSO protocols, using the tables in this chapter.

## What changed in your mental model?

Before: SAML and OIDC are rival token formats, XML against JSON. After: they are two designs for the same browser-mediated SSO, which differ mainly in how the token reaches the application, in what surrounds login (discovery, API access, native apps) and in where implementations go wrong. The practical answer is usually both: SAML at the edge for customers who need it, OIDC everywhere inside.

## Can you explain this to a teammate?

A teammate asks "why can't we just use SAML for our new mobile app, the customer already has it?". Using the demo output and the comparison table, explain in two minutes what goes wrong and what architecture serves both the customer and the app.

## Red-team this design

> A SaaS adds enterprise SSO by putting a SAML SP library into each of its eight microservices with a web front end, each with its own copy of every customer's IdP metadata. For mobile, the app opens an embedded web view to the SAML login and scrapes the session cookie. Customers' OIDC IdPs are not supported "because SAML covers everyone".

What can go wrong?

> [!success]- Discussion
> - **Eight SAML implementations:** eight chances to miss a validation check, eight places to update on every customer key rotation, and inconsistent behaviour. Terminate SAML once (Polis or an IdP broker) and issue OIDC internally.
> - **Embedded web view and cookie scraping:** the app can see the user's IdP credentials, some IdPs refuse logins from embedded web views, and the scraped cookie is a bearer credential with no binding. Use OIDC with PKCE and the system browser.
> - **No OIDC:** excludes customers whose IdP strategy is OIDC-first and blocks API access patterns.
> - **Metadata copies:** stale copies cause partial outages during IdP key rotation ([[04 - Metadata and Certificates]]).

## Common interview and system-design question

*"Compare SAML and OIDC, and design SSO for a B2B SaaS."* A strong answer explains that both are browser-mediated SSO with signed statements, contrasts front-channel assertion delivery with the back-channel code exchange, mentions `InResponseTo` versus `state`/`nonce`/PKCE, metadata versus discovery and JWKS, API and mobile support, and logout limits; then proposes accepting SAML and OIDC from customer IdPs at one broker, normalizing identities on issuer plus stable subject, and issuing OIDC to internal applications.

## What to build next

Identity providers rarely invent users: they read them from a directory. Continue with [[01 - What a Directory Is]] to see where Asha's account, groups and attributes actually live.

**Next:** [[01 - What a Directory Is]]
