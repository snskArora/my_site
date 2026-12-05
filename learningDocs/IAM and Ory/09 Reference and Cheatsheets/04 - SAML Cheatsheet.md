#iam-ory #reference #polis

# SAML cheatsheet

> [!abstract] What you will learn
> - The SAML 2.0 vocabulary, message structure, bindings, NameID formats, confirmation methods and status codes on one page, each with its OASIS section.
> - The complete service provider validation checklist for a Web Browser SSO response, in the order to apply it.
> - The XML signature rules SAML imposes and the attacks each rule stops.
> - Which metadata elements matter and what each one controls.
> - How Ory Polis 26.2.0 behaves against those rules, with links to the threat model where it falls short.
> - One-liners to decode Redirect and POST messages safely.

SAML 2.0 (Security Assertion Markup Language, an OASIS standard of 15 March 2005) lets an identity provider (IdP) send a signed XML statement about a user, an assertion, to a service provider (SP) through the browser. The background is in [[01 - Why Enterprises Still Use SAML]]; this page is for lookups during integration and debugging. Open-source Kratos and Hydra v26.2.0 do not speak SAML; in this book's stack Ory Polis terminates SAML and presents it to Kratos as OpenID Connect ([[01 - Ory Polis - Enterprise SSO as OAuth]]).

Specifications cited (all OASIS SAML V2.0, 15 March 2005, at `docs.oasis-open.org/security/saml/v2.0/`): **Core** ([saml-core-2.0-os](https://docs.oasis-open.org/security/saml/v2.0/saml-core-2.0-os.pdf)), **Bindings** ([saml-bindings-2.0-os](https://docs.oasis-open.org/security/saml/v2.0/saml-bindings-2.0-os.pdf)), **Profiles** ([saml-profiles-2.0-os](https://docs.oasis-open.org/security/saml/v2.0/saml-profiles-2.0-os.pdf)), **Metadata** ([saml-metadata-2.0-os](https://docs.oasis-open.org/security/saml/v2.0/saml-metadata-2.0-os.pdf)). The PDFs have no anchors, so section numbers are given in the text. The approved errata (E26, E68 and others) change a few rules; where they matter, the linked chapter quotes them.

## Vocabulary

| Term | Meaning | Chapter |
|---|---|---|
| IdP, asserting party | Authenticates the user and issues assertions | [[09 - Identity Providers and the Role Map]] |
| SP, relying party | Consumes assertions and creates its own session | same |
| Entity ID | The globally unique URI naming an IdP or SP; at most 1024 characters (Metadata §2.2.1) | [[04 - Metadata and Certificates]] |
| Assertion | Signed statement: issuer, subject, conditions, statements (Core §2.3.3) | [[03 - Assertions, Subjects, NameID and Conditions]] |
| Protocol message | `AuthnRequest`, `Response`, `LogoutRequest`, `LogoutResponse`, … (Core §3) | [[06 - SP-Initiated SSO Annotated]] |
| Binding | How a message travels over HTTP: Redirect, POST, Artifact, SOAP (Bindings §3) | [[05 - Bindings - Redirect, POST and Artifact]] |
| Profile | A use case built from messages and bindings, such as Web Browser SSO (Profiles §4.1) or Single Logout (§4.4) | [[06 - SP-Initiated SSO Annotated]] |
| ACS | Assertion Consumer Service: the SP URL that receives responses | same |
| Metadata | XML describing an entity's ID, endpoints and keys; the root of trust | [[04 - Metadata and Certificates]] |
| RelayState | Opaque value the SP sends and gets back, typically the return URL or a state reference | [[07 - IdP-Initiated SSO and RelayState]] |

## Message anatomy

### `AuthnRequest` (Core §3.4.1, plus common attributes from §3.2.1)

| Attribute or element | Requirement | What it does | Note |
|---|---|---|---|
| `ID` | Required | Unique request ID; the response's `InResponseTo` must equal it | Store it in a signed, `HttpOnly` cookie or server-side |
| `Version` | Required | `2.0` | |
| `IssueInstant` | Required | UTC time of issue | |
| `Destination` | Optional; required in effect if signed (Bindings §3.4.5.2, §3.5.5.2) | The IdP URL the message was sent to | Recipient checks it |
| `Issuer` | Optional in Core; the SP entity ID in practice | Who is asking | |
| `ds:Signature` | Optional | XML signature (POST) or query-string signature (Redirect) | IdP may demand it: `WantAuthnRequestsSigned` |
| `NameIDPolicy` | Optional (§3.4.1.1) | Requested NameID `Format`, `AllowCreate` | |
| `RequestedAuthnContext` | Optional | Requested authentication strength | Failure gives `NoAuthnContext` |
| `ForceAuthn` | Optional | IdP must authenticate freshly | Like OIDC `prompt=login` |
| `IsPassive` | Optional | IdP must not show UI | Like `prompt=none`; failure gives `NoPassive` |
| `AssertionConsumerServiceURL` + `ProtocolBinding`, or `AssertionConsumerServiceIndex` | Optional | Which ACS to answer at | Must match metadata; never trust an unregistered URL |
| `AttributeConsumingServiceIndex` | Optional | Which attribute set the SP wants | IdP MAY ignore |

### `Response` and `Assertion`

| Element | Where | What to check | Core / Profiles |
|---|---|---|---|
| `Response/@Destination` | Response | Equals the URL you received it at, if the response is signed | Bindings §3.5.5.2 |
| `Response/@InResponseTo` | Response | Equals your stored request ID, or absent for unsolicited | Core §3.2.2; Profiles §4.1.5 (unsolicited) |
| `Response/Issuer` | Response | MAY be omitted; if present, the IdP entity ID | Profiles §4.1.4.2 |
| `Status/StatusCode` | Response | `Success`, otherwise no assertion may be present | Core §3.2.2.2, Profiles §4.1.4.2 |
| `Assertion/Issuer` | Assertion | MUST be the IdP entity ID | Profiles §4.1.4.2 |
| `Assertion/ds:Signature` | Assertion | Valid, with a key from the IdP's metadata | Core §5.4, Profiles §4.1.4.5 |
| `Subject/NameID` | Assertion | The user identifier; format per table below | Core §2.4, §8.3 |
| `SubjectConfirmation/@Method` | Assertion | `urn:oasis:names:tc:SAML:2.0:cm:bearer` for browser SSO | Core §2.4.1.1, Profiles §4.1.4.2 |
| `SubjectConfirmationData` | Assertion | `Recipient` = your ACS URL; `NotOnOrAfter` in the future; `InResponseTo` = request ID; MUST NOT have `NotBefore`; optional `Address` | Core §2.4.1.2, Profiles §4.1.4.2 |
| `Conditions/@NotBefore`, `@NotOnOrAfter` | Assertion | Current time inside the window, with small skew | Core §2.5.1.2 |
| `AudienceRestriction/Audience` | Assertion | Contains **your** entity ID | Core §2.5.1.4, Profiles §4.1.4.2 |
| `OneTimeUse` | Assertion | Do not cache the assertion for reuse | Core §2.5.1.5 |
| `AuthnStatement` | Assertion | `AuthnInstant`, `SessionIndex` (needed for SLO), `SessionNotOnOrAfter`, `AuthnContext` | Core §2.7.2, Profiles §4.1.4.3 |
| `AttributeStatement` | Assertion | Attributes (email, groups); trust only what your contract with this IdP allows | Core §2.7.3 |
| `EncryptedAssertion` | Response | Decrypt with your key from metadata, then validate as above | Core §2.3.4 |

## Identifiers

### NameID formats (Core §8.3)

| Format URI | Use | Advice | Chapter |
|---|---|---|---|
| `urn:oasis:names:tc:SAML:2.0:nameid-format:persistent` | Opaque, stable per SP, at most 256 characters (§8.3.7) | **Prefer this** as the account key, together with the IdP entity ID | [[03 - Assertions, Subjects, NameID and Conditions]] |
| `urn:oasis:names:tc:SAML:2.0:nameid-format:transient` | New value each login (§8.3.8) | Never use as an account key | same |
| `urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress` | Email (§8.3.2) | Changes on rename and can be reassigned; risky as a key | [[05 - Identity Resolution]] |
| `urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified` | Anything (§8.3.1) | Agree its meaning per IdP | |
| `urn:oasis:names:tc:SAML:1.1:nameid-format:X509SubjectName`, `…:WindowsDomainQualifiedName`, `urn:oasis:names:tc:SAML:2.0:nameid-format:kerberos` | Certificate DN, `DOMAIN\user`, Kerberos principal (§8.3.3 to §8.3.5) | Rare in SaaS integrations | [[06 - Active Directory for IAM Engineers]] |
| `urn:oasis:names:tc:SAML:2.0:nameid-format:entity` | Entity IDs, used in `Issuer` (§8.3.6) | | |

### Subject confirmation methods

| URI | Meaning | Defined in |
|---|---|---|
| `urn:oasis:names:tc:SAML:2.0:cm:bearer` | Whoever presents it may use it, within `Recipient`, `NotOnOrAfter`, `InResponseTo` limits; the browser SSO default | Core, Profiles §3 |
| `urn:oasis:names:tc:SAML:2.0:cm:holder-of-key` | Presenter must prove possession of a key | Core §2.4.1.3, Profiles §3 |
| `urn:oasis:names:tc:SAML:2.0:cm:sender-vouches` | Sender vouches for the subject | Profiles §3 |

## Bindings

| Binding URI (`urn:oasis:names:tc:SAML:2.0:bindings:…`) | Carries | Encoding | Signature | Rules | Bindings section |
|---|---|---|---|---|---|
| `HTTP-Redirect` | Requests, logout messages | Raw DEFLATE (RFC 1951), base64, URL-encode into `SAMLRequest` or `SAMLResponse` | Over the query string `SAMLRequest=…&RelayState=…&SigAlg=…` as sent, in `Signature`; anything else in the query is unsigned | Length-limited by URLs; MUST NOT carry the Web SSO `Response` (Profiles §4.1.2) | §3.4 |
| `HTTP-POST` | Responses, requests | Base64 XML in an auto-submitting form field | Embedded XML signature; assertions **MUST** be signed (Profiles §4.1.4.5) | Cross-site `POST` to the ACS | §3.5 |
| `HTTP-Artifact` | Reference to a message | Short artifact in the URL or form; SP resolves it over SOAP | On the SOAP exchange | Keeps the assertion out of the browser | §3.6 |
| `SOAP` | Back-channel (artifact resolution, back-channel logout) | SOAP envelope | XML signature or TLS | | §3.2 |

Common rules: `RelayState` "MUST NOT exceed 80 bytes" and SHOULD be integrity-protected (§3.4.3, §3.5.3); a signed message's `Destination` MUST be the delivery URL and the recipient MUST check it (§3.4.5.2, §3.5.5.2).

## Status codes (Core §3.2.2.2)

All are `urn:oasis:names:tc:SAML:2.0:status:<name>`.

| Level | Codes | Meaning |
|---|---|---|
| Top level | `Success` | Request succeeded |
| | `Requester` | The requester's fault |
| | `Responder` | The responder's fault |
| | `VersionMismatch` | SAML version problem |
| Second level (inside a top-level code) | `AuthnFailed` | IdP could not authenticate the user |
| | `NoPassive` | `IsPassive` set but UI needed |
| | `NoAuthnContext` | Requested authentication context not possible |
| | `InvalidNameIDPolicy` | Requested NameID format not supported |
| | `RequestDenied`, `RequestUnsupported`, `UnsupportedBinding` | Refused or not implemented |
| | `UnknownPrincipal` | User unknown |
| | `PartialLogout` | Logout did not reach every session participant |
| | `InvalidAttrNameOrValue`, `UnknownAttrProfile`, `NoAvailableIDP`, `NoSupportedIDP`, `ProxyCountExceeded`, `ResourceNotRecognized`, `TooManyResponses`, `RequestVersionDeprecated`, `RequestVersionTooHigh`, `RequestVersionTooLow` | Less common cases |

## SP validation checklist (Web Browser SSO, POST binding)

Apply all of them, on every response. Sources: Profiles §4.1.4.2, §4.1.4.3, §4.1.4.5; Core §2.5.1 and §5.4; Bindings §3.5.5.2.

| # | Check | Rule | Stops | Chapter |
|---|---|---|---|---|
| 1 | XML is well-formed, one `Response`, no DTDs or external entities | Parser hardening | XXE (XML external entity) and entity-expansion attacks | [[02 - XML and XML Signatures for Non-XML People]] |
| 2 | Signature present on the `Response` or the `Assertion` (errata E26: either suffices); no signature always fails | Profiles §4.1.4.5 | Unsigned forgeries | [[08 - SAML Validation Rules]] |
| 3 | Signature verifies with a key from the IdP's metadata, never from `KeyInfo` in the message | Metadata trust | Self-signed forgeries | [[04 - Metadata and Certificates]] |
| 4 | The signed element is the one you read: one `Reference`, `URI="#<ID of that element>"`, only enveloped-signature and exclusive-C14N transforms | Core §5.4.2, §5.4.4 | XML signature wrapping | [[02 - XML and XML Signatures for Non-XML People]] |
| 5 | `Destination` equals your ACS URL | Bindings §3.5.5.2 | Responses for another endpoint | [[05 - Bindings - Redirect, POST and Artifact]] |
| 6 | `InResponseTo` equals a request ID this browser started; absent only if you accept unsolicited responses | Profiles §4.1.4.3 | Response injection, login CSRF | [[07 - IdP-Initiated SSO and RelayState]] |
| 7 | `Issuer` of response (if present) and assertion equals the expected IdP | Profiles §4.1.4.2 | Cross-IdP confusion | [[08 - SAML Validation Rules]] |
| 8 | `StatusCode` is `Success` | Core §3.2.2.2 | Treating errors as logins | same |
| 9 | Bearer `SubjectConfirmationData`: `Recipient` = ACS, `NotOnOrAfter` not passed, `InResponseTo` matches, no `NotBefore` | Profiles §4.1.4.2, §4.1.4.3 | Replay elsewhere and later | [[03 - Assertions, Subjects, NameID and Conditions]] |
| 10 | `Conditions` window holds (small skew); any invalid or not-understood condition means reject | Core §2.5.1.1: Invalid or Indeterminate "MUST be rejected" | Expired or exotic assertions | same |
| 11 | `Audience` contains your entity ID, compared as an exact URI | Core §2.5.1.4 | Assertions minted for another SP | [[08 - SAML Validation Rules]] |
| 12 | Assertion `ID` not seen before, remembered until `NotOnOrAfter` | Profiles §4.1.4.5 | Replay | same |
| 13 | Key the account on (IdP entity ID, persistent NameID); bind tenant by connection, not email domain | Design rule | Account takeover across tenants | [[04 - JIT Provisioning, Account Linking and Domain Claiming]] |
| 14 | `RelayState` treated as untrusted: map to a stored value or a local path | Bindings §3.4.3 | Open redirect | [[07 - IdP-Initiated SSO and RelayState]] |
| 15 | Honour `SessionNotOnOrAfter` for your session | Profiles §4.1.4.3 (SHOULD) | Sessions outliving the IdP's limit | [[05 - Session Lifetimes, Reauthentication and Step-Up]] |

## XML signature rules (Core §5.4)

| Rule | Text | Why |
|---|---|---|
| ID on the signed root | Signed assertions and messages "MUST supply a value for the ID attribute on the root element" (§5.4.2) | The reference needs a target |
| One reference | "Signatures MUST contain a single `<ds:Reference>`" pointing to that ID, `URI="#foo"` (§5.4.2) | Multi-reference tricks |
| Canonicalization | Exclusive C14N SHOULD be used (§5.4.3) | Signature survives being embedded in a SOAP envelope or response |
| Transforms | SHOULD NOT contain transforms other than enveloped-signature and exclusive C14N; verifiers MAY reject others, else MUST ensure nothing is excluded (§5.4.4) | XPath and XSLT transform abuse |
| Keys | `KeyInfo` is a hint; trust comes from metadata (§5.4.5) | Attacker-supplied keys |

## Metadata elements that matter (Metadata §2)

| Element or attribute | Controls | Section |
|---|---|---|
| `EntityDescriptor/@entityID` | The entity's name; must equal `Issuer` and `Audience` values | §2.3.2 |
| `@validUntil`, `@cacheDuration` | How long the metadata may be trusted and cached | §2.3.1, §2.3.2, §2.4.1 |
| `KeyDescriptor/@use` | `signing` or `encryption` | §2.4.1.1 |
| `IDPSSODescriptor/@WantAuthnRequestsSigned` | IdP requires signed requests | §2.4.3 |
| `IDPSSODescriptor/SingleSignOnService` | IdP endpoints per binding | §2.4.3 |
| `SPSSODescriptor/@AuthnRequestsSigned`, `@WantAssertionsSigned` | SP signs requests; SP requires signed assertions | §2.4.4 |
| `SPSSODescriptor/AssertionConsumerService` (`index`, `isDefault`) | Where responses may be sent; the only valid ACS URLs | §2.2.3, §2.4.4 |
| `SingleLogoutService` | SLO endpoints | §2.4.2 |
| `NameIDFormat` | Supported NameID formats | §2.4.2 |

Accept any listed signing key so that certificate rollover can overlap (errata E68); expiry enforcement on metadata certificates is up to the SP ([[04 - Metadata and Certificates]]).

## Single Logout (Core §3.7, Profiles §4.4)

| Item | Rule | Reality | Chapter |
|---|---|---|---|
| `LogoutRequest` | Names the user (`NameID`) and the `SessionIndex` from the `AuthnStatement` | SP must keep server-side session records to act on it | [[09 - Single Logout and Its Limits]] |
| `LogoutResponse` status | `PartialLogout` second-level code when not every participant confirmed | Keycloak 26.8.2 returned plain `Success` with one SP down | same |
| Front-channel SLO | Chain of browser redirects through every SP | One unreachable SP breaks the chain | same |
| Back-channel SLO | SOAP calls from the IdP | More reliable, needs reachable SP endpoints | same |

Treat SLO as best effort; keep SP sessions short ([[06 - Logout and Why It Is Hard]]).

## Ory Polis 26.2.0 reality

Polis 26.2.0 is the SP in this book's stack. Findings from [[01 - Ory Polis - Enterprise SSO as OAuth]] and [[08 - Threat Model - Enterprise SAML Federation]] (captured against Polis 26.2.0, Keycloak 26.8.2 and Kratos v26.2.0 on local servers). Exploit details are deliberately kept in the threat model.

| Checklist item | Polis 26.2.0 default | Gap against the spec | Control available | Where |
|---|---|---|---|---|
| SP entity ID / audience | `SAML_AUDIENCE`, default `https://saml.boxyhq.com` (`npm/src/index.ts`) | Shared default value across installations | Set a unique, random URN | [[08 - Threat Model - Enterprise SAML Federation]] |
| #11 Audience comparison | **String prefix** match (`@boxyhq/saml20` 1.13.2) | Core §2.5.1.4 expects membership, not a prefix: an audience that merely starts with yours is accepted | A unique audience that no other SP's ID can start with | same |
| #6 `InResponseTo` | Read from the outer `Response`, compared only if present | The browser-to-login binding is not covered by the signature | No configuration fix; upstream issue | same |
| #12 Replay cache | None; the Polis login session is single-use | A copied response stays usable inside its window | No configuration fix; short IdP assertion lifetimes help | same |
| #10 Clock skew | 10 minutes on both ends of `Conditions` | Bearer `NotOnOrAfter` not separately checked | NTP on all hosts | same |
| #6 Unsolicited responses | Rejected unless `IDP_ENABLED=true` | Matches the safe default | Keep `IDP_ENABLED` off | same |
| #2, #3 Signatures | Edited attributes and unsigned responses rejected | None found | | same |
| Certificate rollover | All certificates in the metadata are kept and tried | Matches errata E68 | Ask the customer for the next certificate in advance | same |
| Traces | SSO traces keep full SAML responses, TTL 7 days | Second copy of bearer assertions | `SSO_TRACES_REDACT=true` or `SSO_TRACES_DISABLE=true`, short `SSO_TRACES_TTL` | same |
| OAuth side to Kratos | Redirect matched by origin only; client secret skipped on PKCE flows; verifier secret `dummy` | OAuth hygiene, not SAML | `OPENID_REDIRECT_EXACT_MATCH=true`, random `CLIENT_SECRET_VERIFIER` | [[01 - Ory Polis - Enterprise SSO as OAuth]] |
| #13 Account key in Kratos | Identifier `<provider id>:<NameID>` | Email NameIDs change and get reassigned | One Kratos provider per connection; persistent NameIDs | [[04 - JIT Provisioning, Account Linking and Domain Claiming]] |

> [!warning] Disclosure
> The audience prefix match and the replayable response are behaviours of Polis 26.2.0 as shipped, verified only against local servers. The threat model recommends reporting them through the Polis project's security policy before publishing details outside this vault.

Kratos organizations with built-in SAML exist only in Ory Network and the Ory Enterprise License ([[03 - Ory Network vs Self-Hosted vs Enterprise License]]).

## Decoding messages

> [!tip] Decode locally
> SAML responses are bearer credentials. Decode them on your own machine, never in an online decoder, and redact them before sharing ([[04 - Reading SAML Messages]]).

```bash
# HTTP-POST: SAMLResponse form field is plain base64 XML
printf '%s' "$SAMLRESPONSE" | base64 -d | xmllint --format -

# HTTP-Redirect: URL-decode, base64-decode, raw-inflate (RFC 1951, no zlib header)
python3 -c 'import sys,zlib,base64,urllib.parse; print(zlib.decompress(base64.b64decode(urllib.parse.unquote(sys.argv[1])), -15).decode())' "$SAMLREQUEST"
```

The inflate line was checked on 2026-11-29 (Python 3.13) against a request deflated with `zlib.compressobj(9, zlib.DEFLATED, -15)`. In the browser, the request and the form post are visible in DevTools with "Preserve log" on ([[01 - Browser DevTools for Identity]]).

## Common errors

| Symptom (wording varies by library) | Usual cause | Chapter |
|---|---|---|
| Signature does not verify | IdP signs with a certificate not in your metadata; metadata stale after rollover | [[04 - Metadata and Certificates]] |
| Audience rejected | SP entity ID differs between SP config and IdP config (trailing slash, http vs https) | [[08 - SAML Validation Rules]] |
| Assertion expired or not yet valid | Clock skew, or a long login at the IdP | same |
| `InResponseTo` does not match a stored request | Request-tracking cookie lost: `SameSite=Lax` on the cross-site POST, or a different host | [[06 - SP-Initiated SSO Annotated]], [[03 - Cookie and Session Settings Cheatsheet]] |
| `Destination` or `Recipient` mismatch | Proxy changes scheme or host; ACS URL registered differently | [[07 - The Usual Suspects]] |
| Duplicate users after an email change | Email NameID | [[05 - Identity Resolution]] |
| Users still logged in at one SP after SLO | Unreachable SP, no `PartialLogout` handling | [[09 - Single Logout and Its Limits]] |

**Next:** [[05 - LDAP Filter and Command Cheatsheet]]
