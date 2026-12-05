#iam-ory #protocols

# SP-initiated SSO annotated

> [!abstract] What you will learn
> - Every hop of a real SP-initiated SAML login between a Go SP (`crewjam/saml` v0.6.3) and Keycloak 26.8.2, with status codes and the cookies each hop sets.
> - The decoded `AuthnRequest` and the decoded, signed `Response`, read side by side, and how `ID` and `InResponseTo` tie them together.
> - What the SP remembers between sending the request and receiving the response (a signed tracking cookie named after the RelayState), and why that matters for security.
> - Which cookies belong to the SP and which to the IdP, and what each one is for.
> - The order in which the SP validates the response before it creates a session.
> - Why the cross-site `POST` to the ACS URL collides with SameSite cookies, and how libraries deal with it.

## The problem

[[02 - Logged In Here but Not There]] explained SSO in general, and the previous chapters took SAML apart piece by piece. Now put it back together: a user opens a protected page at the SP, gets sent to the IdP, logs in, and comes back logged in. Five browser requests, two SAML messages, six cookies. When a real login breaks, you will be reading a capture like this one and asking at which hop, and in which field, things went wrong. This chapter is the reference capture to compare against.

SP-initiated means the flow starts at the SP, which sends an `AuthnRequest`. It is what the Web Browser SSO profile describes first ([saml-profiles-2.0-os §4.1](https://docs.oasis-open.org/security/saml/v2.0/saml-profiles-2.0-os.pdf)), and the safest variant because the response can be matched to a request. The alternative, IdP-initiated, is [[07 - IdP-Initiated SSO and RelayState]].

## The flow

```mermaid
sequenceDiagram
    participant B as Browser (Asha)
    participant SP as app.example.com:20610
    participant IdP as idp.example.com:20600 (Keycloak)
    B->>SP: 1. GET /hello (no session)
    SP-->>B: 302 to IdP with SAMLRequest, RelayState, SigAlg, Signature, and Set-Cookie saml_(RelayState value)
    B->>IdP: 2. GET /realms/example/protocol/saml?SAMLRequest=...
    IdP-->>B: 200 login page, and Set-Cookie AUTH_SESSION_ID, KC_AUTH_SESSION_HASH, KC_RESTART
    B->>IdP: 3. POST login form (username, password)
    IdP-->>B: 200 auto-submitting form with SAMLResponse and RelayState, and Set-Cookie KEYCLOAK_IDENTITY, KEYCLOAK_SESSION
    B->>SP: 4. POST /saml/acs (SAMLResponse, RelayState) + cookie saml_(RelayState value)
    SP-->>B: 302 /hello, and Set-Cookie app_session
    B->>SP: 5. GET /hello + cookie app_session
    SP-->>B: 200 hello from app.example.com
```

The profile's numbered steps ([saml-profiles §4.1.3](https://docs.oasis-open.org/security/saml/v2.0/saml-profiles-2.0-os.pdf)) map onto these hops: the browser requests a resource (hop 1), the SP sends an `AuthnRequest` to the IdP (hops 1 to 2), the IdP identifies the user (hops 2 to 3), the IdP issues a `Response` to the SP (hops 3 to 4), and the SP grants or refuses access (hops 4 to 5).

## Seeing it: a full login, decoded

The demo uses the shared harness (`demos/03-protocols/05-00-saml-lab/`: Keycloak 26.8.2 distribution on OpenJDK 21, Go SP on `github.com/crewjam/saml` v0.6.3, and a Python 3.13 scripted browser with a cookie jar that follows redirects, fills the Keycloak login form and submits auto-posting forms). The SP signs its requests and asks for responses by HTTP-POST; encryption is turned off so the assertion is readable.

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
python3 flow.py
echo "== SP log"
cat "$RUN/app.log"
```

`flow.py`:

```python
import sys
sys.path.insert(0, "../05-00-saml-lab")
import lab

b = lab.Browser()
b.show_cookies = True
print("== Browser hops")
status, body = b.go("http://app.example.com:20610/hello")
print("== Final page\n" + body.rstrip())
for i, m in enumerate(b.messages, 1):
    print(f"== Message {i}: {m['kind']} via {m['binding']}, RelayState={m['relay']!r}" + (f", SigAlg={m['sig']}" if m["sig"] else ""))
    print(f"   size on the wire: {len(m['raw'])} characters ({'DEFLATE + base64 + URL-encoding' if m['binding'] == 'HTTP-Redirect' else 'base64 in a form field'})")
    print(lab.pretty(lab.shorten_b64(m["xml"])))
print("== Cookies in the browser")
for domain, name in b.cookies():
    print(f"   {domain:<18} {name}")
```

Output (Keycloak 26.8.2, crewjam/saml v0.6.3, Python 3.13, captured 2026-11-29; the two XML signatures are collapsed to `...`, see [[02 - XML and XML Signatures for Non-XML People]] for one in full):

```text
== Browser hops
 1. GET  http://app.example.com:20610/hello
    -> 302 Location: http://idp.example.com:20600/realms/example/protocol/saml?SAMLRequest=nJLRb9MwEMb%2FFcvviR2XptRaI...
       Set-Cookie: saml_bT5csGUXyu3GA_QtQNkxftZJKj1iXYXZjPcIaGey-WV9XrPiakC03YsF
 2. GET  http://idp.example.com:20600/realms/example/protocol/saml?SAMLRequest=nJLRb9MwEMb%2FFcvviR2XptRaIpVViEoDqjX...
    -> 200
       Set-Cookie: AUTH_SESSION_ID, KC_AUTH_SESSION_HASH, KC_RESTART
    (login page: the browser submits Asha's username and password)
 3. POST http://idp.example.com:20600/realms/example/login-actions/authenticate?session_code=S9ctxxeuJ4whoFVdxjXksV9...
    -> 200
       Set-Cookie: KEYCLOAK_IDENTITY, KEYCLOAK_SESSION
    (auto-submitting form carries SAMLResponse to http://app.example.com:20610/saml/acs)
 4. POST http://app.example.com:20610/saml/acs
    -> 302 Location: /hello
       Set-Cookie: app_session
 5. GET  http://app.example.com:20610/hello
    -> 200
== Final page
hello from app.example.com
  SessionIndex = cJOHyCzDLKgDfPBezG0588NL::e137eb99-b193-4865-85d2-9a5aada2142e
  email = asha@example.com
  givenName = Asha
  groups = engineering
== Message 1: SAMLRequest via HTTP-Redirect, RelayState='bT5csGUXyu3GA_QtQNkxftZJKj1iXYXZjPcIaGey-WV9XrPiakC03YsF', SigAlg=http://www.w3.org/2001/04/xmldsig-more#rsa-sha256
   size on the wire: 468 characters (DEFLATE + base64 + URL-encoding)
<samlp:AuthnRequest xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" ID="id-8a72dc6ebe236def54c513e9e27d69e50c96b116" Version="2.0" IssueInstant="2026-11-29T03:52:02.607Z" Destination="http://idp.example.com:20600/realms/example/protocol/saml" AssertionConsumerServiceURL="http://app.example.com:20610/saml/acs" ProtocolBinding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST">
  <saml:Issuer Format="urn:oasis:names:tc:SAML:2.0:nameid-format:entity">http://app.example.com:20610/saml/metadata</saml:Issuer>
  <samlp:NameIDPolicy Format="urn:oasis:names:tc:SAML:2.0:nameid-format:transient" AllowCreate="true"/>
</samlp:AuthnRequest>
== Message 2: SAMLResponse via HTTP-POST, RelayState='bT5csGUXyu3GA_QtQNkxftZJKj1iXYXZjPcIaGey-WV9XrPiakC03YsF'
   size on the wire: 9392 characters (base64 in a form field)
<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" Destination="http://app.example.com:20610/saml/acs" ID="ID_b156cb67-e8f0-429b-a450-8a49502500f9" InResponseTo="id-8a72dc6ebe236def54c513e9e27d69e50c96b116" IssueInstant="2026-11-29T03:52:03.095Z" Version="2.0">
  <saml:Issuer>http://idp.example.com:20600/realms/example</saml:Issuer>
  <dsig:Signature xmlns:dsig="http://www.w3.org/2000/09/xmldsig#">... Reference URI="#ID_b156cb67-e8f0-429b-a450-8a49502500f9" ...</dsig:Signature>
  <samlp:Status>
    <samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/>
  </samlp:Status>
  <saml:Assertion ID="ID_233b6048-f49d-401d-a336-7f619f90d53b" IssueInstant="2026-11-29T03:52:03.093Z" Version="2.0">
    <saml:Issuer>http://idp.example.com:20600/realms/example</saml:Issuer>
    <dsig:Signature xmlns:dsig="http://www.w3.org/2000/09/xmldsig#">... Reference URI="#ID_233b6048-f49d-401d-a336-7f619f90d53b" ...</dsig:Signature>
    <saml:Subject>
      <saml:NameID Format="urn:oasis:names:tc:SAML:2.0:nameid-format:transient">G-667da592-008c-4397-bdf4-1a658f6f60bc</saml:NameID>
      <saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">
        <saml:SubjectConfirmationData InResponseTo="id-8a72dc6ebe236def54c513e9e27d69e50c96b116" NotOnOrAfter="2026-11-29T03:57:01.093Z" Recipient="http://app.example.com:20610/saml/acs"/>
      </saml:SubjectConfirmation>
    </saml:Subject>
    <saml:Conditions NotBefore="2026-11-29T03:52:01.093Z" NotOnOrAfter="2026-11-29T03:53:01.093Z">
      <saml:AudienceRestriction>
        <saml:Audience>http://app.example.com:20610/saml/metadata</saml:Audience>
      </saml:AudienceRestriction>
    </saml:Conditions>
    <saml:AuthnStatement AuthnInstant="2026-11-29T03:52:03.096Z" SessionIndex="cJOHyCzDLKgDfPBezG0588NL::e137eb99-b193-4865-85d2-9a5aada2142e" SessionNotOnOrAfter="2026-11-29T13:52:03.096Z">
      <saml:AuthnContext>
        <saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:unspecified</saml:AuthnContextClassRef>
      </saml:AuthnContext>
    </saml:AuthnStatement>
    <saml:AttributeStatement>
      ... givenName = Asha, groups = engineering, email = asha@example.com (in full in chapter 03) ...
    </saml:AttributeStatement>
  </saml:Assertion>
</samlp:Response>
== Cookies in the browser
   app.example.com    app_session
   idp.example.com    AUTH_SESSION_ID
   idp.example.com    KC_AUTH_SESSION_HASH
   idp.example.com    KEYCLOAK_IDENTITY
   idp.example.com    KEYCLOAK_SESSION
== SP log
[app] listening on http://app.example.com:20610 (entityID http://app.example.com:20610/saml/metadata)
[app] ACCEPTED assertion ID_233b6048-f49d-401d-a336-7f619f90d53b for NameID "G-667da592-008c-4397-bdf4-1a658f6f60bc"
```

A second run produced the same five hops, the same cookie names and the same message structure. Random per run: every ID, the RelayState and tracking-cookie name, the Keycloak session code and `SessionIndex`, the transient NameID, signature values, and the order of the three attributes.

## Reading the output

### Hop 1: the SP decides to authenticate

`/hello` is protected and there is no session cookie, so the SP builds an `AuthnRequest` and redirects. Three things happen at once:

- **The request ID is generated:** `id-8a72dc6e...`. The SP must remember it, because the response must quote it.
- **A RelayState is generated:** `bT5csGUX...`, 56 characters (42 random bytes, base64url), under the 80-byte limit of [saml-bindings §3.4.3](https://docs.oasis-open.org/security/saml/v2.0/saml-bindings-2.0-os.pdf).
- **A tracking cookie is set:** `saml_bT5csGUX...`, named after the RelayState. In `crewjam/saml` it holds a signed JWT with the request ID and the original URL (`/hello`), is `HttpOnly`, and lives 10 minutes (`DefaultTrackedRequestMaxAge`).

So the SP's memory of "I asked for a login" lives in the browser, signed so the browser cannot forge it, and bound to this browser. That binding is what later stops an attacker from injecting their own response into Asha's browser ([[07 - IdP-Initiated SSO and RelayState]]).

The request itself is minimal: who is asking (`Issuer`, the SP's entity ID), where it is going (`Destination`), where and how to answer (`AssertionConsumerServiceURL`, `ProtocolBinding` HTTP-POST), and what identifier format it wants (`NameIDPolicy` transient, `AllowCreate`). The 468 characters are the base64 form; URL-encoding makes it a few dozen characters longer ([[05 - Bindings - Redirect, POST and Artifact]]). Its signature is in the query string, not the XML.

### Hops 2 and 3: the IdP authenticates

Keycloak verifies the request's query-string signature against the SP certificate it imported from metadata, checks the ACS URL against the client's registered redirect URIs (the import in [[04 - Metadata and Certificates]] registered `/saml/acs`), and shows the login page. Its cookies at hop 2 track the half-finished login (`AUTH_SESSION_ID`, `KC_AUTH_SESSION_HASH`, and `KC_RESTART`, which by its name supports restarting the flow; it is gone from the jar at the end). After the password is accepted, hop 3 sets `KEYCLOAK_IDENTITY` and `KEYCLOAK_SESSION`: the IdP session that makes the next SP login password-free ([[04 - Sessions in Depth]]).

Hop 3 returns status 200, not a redirect: the body is an HTML page with a form whose `action` is the ACS URL and whose hidden fields are `SAMLResponse` and `RelayState`, submitted by JavaScript on load. That is the HTTP-POST binding.

### The response, read against the request

| Response field | Value | Ties back to |
|---|---|---|
| `Response/@InResponseTo` | `id-8a72dc6e...` | The `AuthnRequest` `ID` |
| `Response/@Destination` | `.../saml/acs` | The `AssertionConsumerServiceURL` and the URL it was posted to |
| `Response/Issuer`, `Assertion/Issuer` | `http://idp.example.com:20600/realms/example` | The IdP entity ID in the SP's metadata copy |
| `StatusCode` | `Success` | Anything else means no assertion should be accepted |
| `SubjectConfirmationData/@InResponseTo` | `id-8a72dc6e...` | The same request ID, inside the signed assertion |
| `SubjectConfirmationData/@Recipient` | `.../saml/acs` | The ACS URL |
| `Audience` | `http://app.example.com:20610/saml/metadata` | The `Issuer` of the request, the SP's entity ID |
| `RelayState` (form field) | `bT5csGUX...` | Echoed exactly, as §3.1.1 of the bindings requires |

Keycloak signed twice, with the settings its metadata import derived from the SP's metadata (`WantAssertionsSigned="true"` turned on assertion signing; only encryption was switched off): once over the `Response` (reference `#ID_b156...`) and once over the `Assertion` (reference `#ID_233b...`). In the Web Browser SSO profile with HTTP-POST, the assertion must be protected by a signature on either the assertion or the response (errata E26 to profiles §4.1.4.5, [[08 - SAML Validation Rules]]). Signing the response also protects `Destination`, `InResponseTo` and `Status` at the response level.

### Hop 4: the ACS validates

The browser posts the form, and sends the `saml_bT5csGUX...` cookie with it. The SP reads `RelayState`, finds the matching tracking cookie, recovers the expected request ID and the original URL, and validates. In `crewjam/saml` v0.6.3 the main checks are, in short:

1. Parse the XML safely, find the signature(s) and verify them with the IdP's key from metadata, using only what the signature covers ([[02 - XML and XML Signatures for Non-XML People]]).
2. `Destination` equals the ACS URL; `InResponseTo` is one of the tracked request IDs; `IssueInstant` is recent (90 seconds, `MaxIssueDelay`); `Issuer` equals the IdP entity ID; `Status` is `Success`.
3. On the assertion: `Issuer`, `IssueInstant`, bearer `SubjectConfirmationData` (`Recipient`, `NotOnOrAfter`, `InResponseTo`), the `Conditions` window with 180 seconds of skew (`MaxClockSkew`), and the audience.

All passed, the SP log says `ACCEPTED assertion ID_233b...`, and the SP responds with a redirect to the URL saved in the tracking cookie (`/hello`) and a new `app_session` cookie. The tracking cookie is cleared. The full checklist, with a failing example for each item, is [[08 - SAML Validation Rules]].

### Hop 5: the SP session

From here SAML is out of the picture. `app_session` is the SP's own session: in `crewjam/saml` a signed JWT holding the NameID, `SessionIndex` and attributes (the values printed on the final page), `HttpOnly`, lifetime one hour (`defaultSessionMaxAge`). It is independent of Keycloak's 10-hour `SessionNotOnOrAfter`, which the profile says the SP "SHOULD" honour (saml-profiles §4.1.4.3). Two sessions, two lifetimes: this is the session model of [[10 - Tokens vs Sessions]].

### The cookies at the end

| Domain | Cookie | Owner | Purpose |
|---|---|---|---|
| `app.example.com` | `app_session` | SP | The SP's login session |
| `idp.example.com` | `AUTH_SESSION_ID`, `KC_AUTH_SESSION_HASH` | Keycloak | The authentication flow in progress or just finished |
| `idp.example.com` | `KEYCLOAK_IDENTITY`, `KEYCLOAK_SESSION` | Keycloak | The IdP SSO session; next SP login skips the password |

## The SameSite collision

Hop 4 is a cross-site top-level `POST` from Keycloak's page to the SP. The SP needs its tracking cookie on that request. A cookie with `SameSite=Lax` is not sent on a cross-site `POST` ([[03 - Cookies in Depth]]), so a tracking cookie marked Lax breaks every login with "request not found". `crewjam/saml` v0.6.3 handles it explicitly: when the SP runs on https and no SameSite mode is configured, the tracking cookie is issued with `SameSite=None` (and `Secure`), as its `CookieSameSite` option comment says, "because browsers do not send a SameSite=Lax cookie with the IDP's cross-site POST to the ACS URL". On plain http, as in this demo, it sets no SameSite attribute at all, because browsers reject `SameSite=None` without `Secure`. The scripted browser in the demo ignores SameSite, so the demo cannot show the failure; test with a real browser over https.

> [!warning] Trap: tightening cookies breaks SAML
> A security review that sets every cookie to `SameSite=Lax` or `Strict` breaks SAML logins at the ACS. The fix is narrow: the short-lived, single-purpose tracking cookie gets `SameSite=None; Secure; HttpOnly`; the session cookie set after the ACS can stay Lax. See [[09 - Third-Party Cookies and Browser Privacy Changes]] for how browser privacy changes interact with SSO.

## How it looks in Ory

With Ory Polis in front of Kratos, this exact flow happens between the customer IdP and Polis (Polis is the SP and owns the ACS and the tracking state), and then an OAuth/OIDC authorization code flow runs between Polis and Kratos ([[01 - Ory Polis - Enterprise SSO as OAuth]], [[Lab 13 - SAML SSO Through Polis]]). A capture of a Polis login therefore shows this chapter's hops nested inside the OIDC hops of [[03 - Tracing OAuth and OIDC Redirect Chains]]. Kratos never sees SAML; it sees ID token claims mapped from the assertion.

> [!question] Verify against current documentation
> The names, lifetimes and SameSite settings of Polis's own state cookies are release-specific. Capture them from your deployment rather than assuming they match `crewjam/saml`.

## Failure modes

| Hop | Symptom | Likely cause |
|---|---|---|
| 1 | Redirect loop between `/hello` and the IdP | Session cookie never set or never sent (wrong domain, path, `Secure` on http) |
| 2 | IdP error page "Invalid requester" or signature error | SP entity ID or signing certificate not registered at the IdP |
| 2 | IdP error about the ACS URL | `AssertionConsumerServiceURL` not registered for the client |
| 3 | Form posts to the wrong URL | IdP has a stale ACS URL; request lacked one and the IdP used its default |
| 4 | SP says request ID unknown or "InResponseTo does not match" | Tracking cookie missing: SameSite, expired after 10 minutes, different host name, or login started in another tab |
| 4 | SP rejects as expired | Clock skew or a slow login page; [[08 - SAML Validation Rules]] |
| 5 | Logged in, but attributes empty | IdP mappers not configured, or SP reads the wrong attribute names |

## Debugging

- Capture the whole chain (browser network panel with "Preserve log", or a SAML browser extension) and compare it, hop by hop, with the capture in this chapter ([[04 - Reading SAML Messages]]).
- Check that the request `ID`, the response's `InResponseTo` and the assertion's `InResponseTo` are all the same value.
- Check the tracking cookie on hop 4: present in the request, with the same name as `saml_` plus the RelayState.
- Use the SP's rejection reason (`crewjam/saml` logs a private error with the exact failed check) before guessing.

## When to use SP-initiated SSO

| Situation | Choice |
|---|---|
| User starts at the application (bookmark, link, deep link) | SP-initiated, always |
| User starts at an IdP portal tile | Make the tile point to the SP's login URL, which then runs SP-initiated |
| Application cannot keep request state | Fix that; falling back to IdP-initiated loses `InResponseTo` protection |

## Key takeaways

- An SP-initiated login took five browser requests: SP redirect, IdP login page, password post, form post to the ACS, and the protected page.
- The SP remembers its request in a signed, `HttpOnly` tracking cookie named after the RelayState; the response's `InResponseTo` must match the request ID stored there.
- Keycloak signed both the `Response` and the `Assertion`; either is enough under errata E26, both is stronger.
- The SP checked signatures, `Destination`, `InResponseTo`, issuer, status, timestamps with skew, bearer confirmation and audience before creating its own one-hour session.
- IdP cookies (`KEYCLOAK_IDENTITY`, `KEYCLOAK_SESSION`) and the SP cookie (`app_session`) are separate sessions with separate lifetimes.
- The cross-site POST to the ACS needs the tracking cookie to be `SameSite=None; Secure` on https.

## Common misconceptions

- **"The IdP redirects back to the SP."** For responses it usually returns a page that posts a form; that is why the ACS receives a cross-site `POST`.
- **"The SP needs no state for SAML."** Without request state it cannot check `InResponseTo`, which is the main defence against injected responses.
- **"Logging in at the IdP logs you in at the SP."** It creates an IdP session; each SP still creates its own session after validating an assertion.
- **"The RelayState is the return URL."** In `crewjam/saml` it is a random key for the tracking cookie; the return URL lives in the signed cookie.

## Self-check questions

1. Which three values in the response must equal the `AuthnRequest`'s `ID` or `AssertionConsumerServiceURL`?
2. Where does `crewjam/saml` store the request ID between hop 1 and hop 4, and why there?
3. Why is hop 3 a 200 and not a 302?
4. Which cookies make Asha's next login at a second SP password-free?
5. Why would setting the tracking cookie to `SameSite=Lax` break hop 4?
6. Which lifetime governs Asha's session at the SP in this demo: one hour, ten hours, or 60 seconds?

> [!success]- Answers
> 1. `Response/@InResponseTo` and `SubjectConfirmationData/@InResponseTo` equal the request `ID`; `Response/@Destination` (and `Recipient`) equal the ACS URL.
> 2. In a signed JWT inside an `HttpOnly` cookie named `saml_` plus the RelayState. It survives without server-side storage and binds the pending login to the browser that started it.
> 3. The HTTP-POST binding returns an HTML page with an auto-submitting form, because the response is too large and too sensitive for a URL.
> 4. Keycloak's `KEYCLOAK_IDENTITY` and `KEYCLOAK_SESSION` on `idp.example.com`.
> 5. Lax cookies are not sent on a cross-site `POST`, so the SP would not find the tracked request and would reject the response.
> 6. One hour, the SP's own `app_session` lifetime. The 60-second window limits when the assertion may be accepted; the 10-hour `SessionNotOnOrAfter` is the IdP's upper bound, which the SP should respect.

## Exercises

1. Run the flow twice in the same browser object (`b.go` twice, with the SP session cookie deleted in between). Which hops disappear the second time, and why?
2. Run the demo with a real browser over https (a local reverse proxy with a self-signed certificate), and inspect the `Set-Cookie` attributes of the tracking cookie. Then set `CookieSameSite: http.SameSiteLaxMode` and record the failure.
3. Start two logins in two tabs, complete the second first, then the first. Does the SP accept both? Explain using the tracking cookies.
4. Change the SP to the HTTP-POST binding for requests (`-binding post`) and redraw the sequence diagram.

## What changed in your mental model?

Before: SAML login is a redirect to the IdP and back. After: it is five specific requests, with the SP's request state held in a signed cookie, a form post across sites, a response tied to the request by ID, URL and audience, a stack of validation checks, and two independent sessions at the end. Each hop has its own failure signature.

## Can you explain this to a teammate?

A teammate reports "SAML login fails with InResponseTo mismatch, but only in Chrome and only in production". Using this capture, explain in two minutes what the SP compares at hop 4 and the two most likely causes.

## Red-team this design

> To scale horizontally without sticky sessions, an SP stores pending request IDs in a shared Redis set (not per browser) and accepts any response whose `InResponseTo` is in the set. It uses the RelayState as the post-login redirect URL. It skips validating the `Response` signature when the `Assertion` is signed and vice versa, and it does not check `Destination` "because the load balancer rewrites URLs".

What can go wrong?

> [!success]- Discussion
> - **Global request pool:** Mallory starts a login herself, gets a valid response for her own account, and makes Asha's browser post it: its `InResponseTo` is in the shared set, so Asha is logged in as Mallory (login CSRF; the same attack succeeds against IdP-initiated SSO in [[07 - IdP-Initiated SSO and RelayState]]). Request state must be bound to the browser, as the tracking cookie is, and consumed on use.
> - **RelayState as redirect:** an open redirect ([[08 - Open Redirects, Fixation, Hijacking and Replay]]).
> - **Either signature is fine** is actually correct per errata E26, but only if the SP then uses exclusively what the verified signature covers; with a response-only signature that includes everything, with an assertion-only signature `Destination` and `InResponseTo` at the response level are unsigned and must not be trusted.
> - **No `Destination` check:** a response for another SP's ACS from the same IdP can be replayed here. Configure the external URL explicitly instead of disabling the check.

## Common interview and system-design question

*"Walk me through an SP-initiated SAML login and what the SP checks."* A strong answer lists the hops (redirect with a signed `AuthnRequest`, IdP login, auto-posting form to the ACS, SP session), explains how the SP stores and binds request state to the browser, ties `InResponseTo`, `Destination`, `Recipient` and `Audience` back to the request and metadata, names the signature, time and audience checks, mentions the SameSite requirement for the ACS `POST`, and distinguishes the SP session from the IdP session.

## What to build next

Read [[07 - IdP-Initiated SSO and RelayState]] to see the same flow without hop 1, and what an attacker can do when there is no request to match.

**Next:** [[07 - IdP-Initiated SSO and RelayState]]
