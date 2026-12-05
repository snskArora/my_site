#iam-ory #protocols

# Bindings: Redirect, POST and Artifact

> [!abstract] What you will learn
> - What a SAML binding is, and why the same `AuthnRequest` or `Response` can travel in three very different ways.
> - HTTP-Redirect: DEFLATE, base64 and URL encoding, and a signature over the query string instead of inside the XML, verified by hand with `openssl`.
> - HTTP-POST: an auto-submitting HTML form carrying base64 XML with an embedded XML signature, and why responses almost always use it.
> - HTTP-Artifact: the browser carries a 44-byte reference, and the SP fetches the real message over a SOAP (XML messaging over HTTP) back channel; every byte of the artifact decoded.
> - RelayState: what it is for, its 80-byte limit, and the integrity gap between RelayState and the message.
> - Which binding to choose for requests and responses, and what each one exposes.

## The problem

SAML messages are XML documents, but the SP and the IdP never talk to each other directly during browser SSO: the browser carries everything ([[02 - Logged In Here but Not There]]). A browser can move data between sites in only a few ways: a redirect (data in the URL), a form post (data in the body) or a cookie (useless across sites). URLs have length limits and end up in logs and `Referer` headers; form posts need a page with a form; and neither keeps the content away from the browser and whoever controls it.

SAML's answer is a set of *bindings*, each a precise recipe for mapping a protocol message onto HTTP ([saml-bindings-2.0-os](https://docs.oasis-open.org/security/saml/v2.0/saml-bindings-2.0-os.pdf)). Picking the wrong one, or implementing one loosely, causes failures that look mysterious until you decode the wire format. This chapter captures all three browser bindings between Keycloak 26.8.2 and the Go SP, and takes each one apart.

## The three browser bindings at a glance

| Binding | Message carried as | Signature lives | Typical use |
|---|---|---|---|
| HTTP-Redirect (§3.4) | `SAMLRequest` or `SAMLResponse` query parameter: DEFLATE, then base64, then URL-encoded | In separate `SigAlg` and `Signature` query parameters, over the query string | Small requests: `AuthnRequest`, `LogoutRequest`, `LogoutResponse` |
| HTTP-POST (§3.5) | Hidden form field with base64 XML, auto-submitted by a page | Inside the XML (`ds:Signature`) | Responses carrying assertions |
| HTTP-Artifact (§3.6) | `SAMLart` parameter or form field: a 44-byte reference | On the SOAP messages exchanged over the back channel | When the message must not pass through the browser |

Metadata lists one endpoint per binding ([[04 - Metadata and Certificates]]), and the `AuthnRequest`'s `ProtocolBinding` attribute tells the IdP which binding to use for the response. There are also non-browser bindings: SOAP (§3.2), reverse SOAP for ECP (Enhanced Client or Proxy) clients (§3.3) and the URI binding (§3.7). The eduGAIN census showed HTTP-Redirect dominating IdP request endpoints and HTTP-POST dominating SP response endpoints ([[01 - Why Enterprises Still Use SAML]]).

## RelayState

Every browser binding can carry a `RelayState` value next to the message. It is the SP's opaque bookmark: "where was the user going?" or, in `crewjam/saml`, the name of the cookie that remembers the pending request. The rules ([saml-bindings §3.4.3 and §3.5.3](https://docs.oasis-open.org/security/saml/v2.0/saml-bindings-2.0-os.pdf)):

- The value "MUST NOT exceed 80 bytes in length" and "SHOULD be integrity protected by the entity creating the message".
- A responder that receives RelayState with a request "MUST place the exact data it received with the request into the corresponding RelayState parameter in the response" (§3.4.3, §3.5.3; §3.1.1 states the same rule for every binding).
- For HTTP-Redirect, errata E1 notes that RelayState "is covered by the query string signature" ([Errata 05, E1](https://docs.oasis-open.org/security/saml/v2.0/errata05/os/saml-v2.0-errata05-os.html)).
- For HTTP-POST and Artifact, "there is no mechanism defined to protect the integrity of the relationship between the SAML protocol message and the 'RelayState' value ... an attacker can potentially recombine a pair of valid HTTP responses by switching the 'RelayState' values" (§3.5.5.2, §3.6.5.2).

So: never put a raw redirect URL in RelayState and follow it blindly, and never let RelayState decide anything security-relevant on its own. [[07 - IdP-Initiated SSO and RelayState]] shows what happens with an off-site value.

## Seeing it: three bindings on the wire

The demo uses the shared harness (`demos/03-protocols/05-00-saml-lab/`: Keycloak 26.8.2 distribution on OpenJDK 21, Go SP on `github.com/crewjam/saml` v0.6.3, a Python 3.13 scripted browser that follows redirects and auto-submitting forms and records every SAML message it carries). It runs four parts:

1. **Redirect:** take the SP's redirect to Keycloak, pull the query string apart, inflate the `AuthnRequest`, and verify its signature with `openssl` exactly as §3.4.4.1 prescribes.
2. **POST response:** stop the browser just before it posts Keycloak's response to the ACS, and measure it.
3. **POST request:** restart the SP with `-binding post` and decode its form-posted `AuthnRequest`.
4. **Artifact:** restart the SP with `-artifact` (it then sets `ProtocolBinding="...HTTP-Artifact"` in its request) and `-trace` (it logs its back-channel HTTP traffic), log in, and decode the artifact.

The signature check is the interesting code in `bindings.py`. Note that it uses the parameters exactly as they appeared in the URL, still URL-encoded:

```python
    raw = dict(p.split("=", 1) for p in query.split("&"))
    ...
    signed = "&".join(f"{k}={raw[k]}" for k in ("SAMLRequest", "RelayState", "SigAlg") if k in raw)
    open(f"{RUN}/signed.txt", "w").write(signed)
    open(f"{RUN}/sig.bin", "wb").write(base64.b64decode(urllib.parse.unquote(raw["Signature"])))
    subprocess.run(["openssl", "x509", "-in", f"{RUN}/sp.crt", "-pubkey", "-noout", "-out", f"{RUN}/sp.pub"], check=True)
    out = subprocess.run(["openssl", "dgst", "-sha256", "-verify", f"{RUN}/sp.pub", "-signature", f"{RUN}/sig.bin", f"{RUN}/signed.txt"], capture_output=True, text=True)
```

Output, parts 1 to 3 (Keycloak 26.8.2, crewjam/saml v0.6.3, OpenSSL 3.5.6, captured 2026-11-29; signature values and certificates shortened):

```text
== HTTP-Redirect: the SP's AuthnRequest, taken apart
Location: http://idp.example.com:20600/realms/example/protocol/saml?<1026 characters of query>
  SAMLRequest = nJJPbxMxEMW%2FiuX7rr3eJiVWd6XQCBGpQNQEDtwG70At%2Bc%2FimYX226NsUxSEF...  (506 chars as sent)
  RelayState = TFBI7AUteBwpBkaRwf4lYpEfNp06M9yNZBlwC_xJA20JBbsxinI2AV9Q  (56 chars as sent)
  SigAlg = http%3A%2F%2Fwww.w3.org%2F2001%2F04%2Fxmldsig-more%23rsa-sha256  (63 chars as sent)
  Signature = Pi3Htnx5V23B1yn4BNuRSmVKkWdv7SQP8LKRCnXBPVyNsGAG%2B3O%2F3ZcQas0bX4H...  (358 chars as sent)
  SAMLRequest: URL-decode -> 468 base64 chars -> base64-decode -> 350 bytes DEFLATE -> inflate -> 679 bytes XML
<samlp:AuthnRequest xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" ID="id-2c273840a91ee00323a3c1a912e9d5ca366edae3" Version="2.0" IssueInstant="2026-11-29T03:51:47.035Z" Destination="http://idp.example.com:20600/realms/example/protocol/saml" AssertionConsumerServiceURL="http://app.example.com:20610/saml/acs" ProtocolBinding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST">
  <saml:Issuer Format="urn:oasis:names:tc:SAML:2.0:nameid-format:entity">http://app.example.com:20610/saml/metadata</saml:Issuer>
  <samlp:NameIDPolicy Format="urn:oasis:names:tc:SAML:2.0:nameid-format:transient" AllowCreate="true"/>
</samlp:AuthnRequest>
  The XML has no <Signature>: the signature is over the query string itself.
  openssl verifies Signature over "SAMLRequest=...&RelayState=...&SigAlg=..." with the SP certificate: Verified OK
  same check after changing one character of RelayState: Verification failure
== HTTP-POST: the IdP's Response, as the HTML page the browser receives
  form action http://app.example.com:20610/saml/acs, fields SAMLResponse (9392 base64 chars) and RelayState
  decoded: 7043 bytes of XML starting <samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:pro...
== HTTP-POST: the same AuthnRequest when the SP uses the POST binding
  GET /hello -> 200, Content-Type text/html, 4481 bytes of HTML
  <form method="post" action="http://idp.example.com:20600/realms/example/protocol/saml"> with fields ['SAMLRequest', 'RelayState']
  SAMLRequest: 3852 base64 chars -> 2889 bytes XML (no DEFLATE); signature is inside the XML:
<samlp:AuthnRequest xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" ID="id-f7d17ef2dfda64c9866391be5602f92a8512c3cc" Version="2.0" IssueInstant="2026-11-29T03:51:47.74Z" Destination="http://idp.example.com:20600/realms/example/protocol/saml" AssertionConsumerServiceURL="http://app.example.com:20610/saml/acs" ProtocolBinding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST">
  <saml:Issuer Format="urn:oasis:names:tc:SAML:2.0:nameid-format:entity">http://app.example.com:20610/saml/metadata</saml:Issuer>
  <ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#">
    <ds:SignedInfo>
      <ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/>
      <ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"/>
      <ds:Reference URI="#id-f7d17ef2dfda64c9866391be5602f92a8512c3cc">
        <ds:Transforms>
          <ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"/>
          <ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/>
        </ds:Transforms>
        <ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>
        <ds:DigestValue>rt65mVuAYImAKUmncUK+/qalpT34lw1uLo1Ct4xdQUI=</ds:DigestValue>
      </ds:Reference>
    </ds:SignedInfo>
    <ds:SignatureValue>QSdQwQc+0Qnjyac1/P/uvuqw...</ds:SignatureValue>
    <ds:KeyInfo>
      <ds:X509Data>
        <ds:X509Certificate>MIIDFTCCAf2gAwIBAgIUdA+g...</ds:X509Certificate>
      </ds:X509Data>
    </ds:KeyInfo>
  </ds:Signature>
  <samlp:NameIDPolicy Format="urn:oasis:names:tc:SAML:2.0:nameid-format:transient" AllowCreate="true"/>
</samlp:AuthnRequest>
```

### Reading the Redirect and POST output

**HTTP-Redirect.** The 679-byte `AuthnRequest` became 350 bytes of DEFLATE, 468 base64 characters, and 506 characters once URL-encoded. These are the steps of §3.4.4.1: remove any XML signature, "The DEFLATE compression mechanism ... is then applied", base64 with whitespace removed, then URL-encode as `SAMLRequest`. The query has four parameters; the signature is computed over "a string consisting of the concatenation of the RelayState (if present), SigAlg, and SAMLRequest ... query string parameters (each one URL-encoded)" in the order `SAMLRequest=value&RelayState=value&SigAlg=value`, and "Any other content in the original query string is not included and not signed" ([saml-bindings §3.4.4.1](https://docs.oasis-open.org/security/saml/v2.0/saml-bindings-2.0-os.pdf)). `openssl` verified that string with the SP's public key, and the same check failed after one character of `RelayState` changed: in this binding, RelayState is signed too (errata E1).

> [!warning] Trap: verify the bytes you received
> The signed string uses the URL-encoded values *as sent*. A verifier that decodes the parameters and re-encodes them can produce different bytes (`%2f` versus `%2F`, `+` versus `%20`) and reject valid signatures, or, worse, accept a different message. Keep the raw query string.

**HTTP-POST response.** Keycloak's `Response` is 7,043 bytes of XML and 9,392 base64 characters: too large for a URL, and containing a signed assertion, which §3.4.4.1 says "SHOULD NOT be encoded using this mechanism". So the IdP returns an HTML page whose form posts the base64 XML to the ACS URL. That page is where responses usually live, and it is why the ACS endpoint receives a cross-site `POST` ([[06 - SP-Initiated SSO Annotated]]).

**HTTP-POST request.** With the POST binding, the same `AuthnRequest` grew to 2,889 bytes, because the XML signature (with the SP's whole certificate in `KeyInfo`) now lives inside the XML. No compression is applied in the POST binding (§3.5.4).

In both bindings, if a message is signed, its `Destination` attribute "MUST contain the URL to which the sender has instructed the user agent to deliver the message", and the recipient "MUST then verify that the value matches the location at which the message has been received" (§3.4.5.2, §3.5.5.2). Both captured `AuthnRequest`s carry `Destination="http://idp.example.com:20600/realms/example/protocol/saml"`.

## HTTP-Artifact: a reference in the browser

With the artifact binding, the IdP gives the browser a short reference instead of the response, and the SP exchanges it for the real message over a direct SOAP call ([saml-bindings §3.6](https://docs.oasis-open.org/security/saml/v2.0/saml-bindings-2.0-os.pdf)).

```mermaid
sequenceDiagram
    participant B as Browser
    participant SP as app.example.com
    participant IdP as idp.example.com
    B->>SP: GET /hello
    SP-->>B: 302 to IdP, AuthnRequest with ProtocolBinding=HTTP-Artifact
    B->>IdP: AuthnRequest, then login
    IdP-->>B: Form with SAMLart (44 bytes) and RelayState
    B->>SP: POST /saml/acs SAMLart=AAQAAOXD...
    SP->>IdP: SOAP ArtifactResolve (signed by SP), back channel
    IdP-->>SP: SOAP ArtifactResponse (signed by IdP) containing the Response
    SP-->>B: 302 /hello with session cookie
```

The artifact format (§3.6.4) is `B64(TypeCode EndpointIndex RemainingArtifact)`. SAML 2.0 defines type `0x0004`: a 20-byte `SourceID` and a 20-byte `MessageHandle`. The spec recommends that the issuer build `SourceID` "by taking the SHA-1 hash of the identification URL" (its entity ID) and the `MessageHandle` from "a cryptographically strong random or pseudorandom number sequence ... of at least 16 bytes" (§3.6.4).

Output, part 4 (first attempt, then again with plain-HTTP SOAP allowed; signatures collapsed to `...` and the inner assertion shortened):

```text
== HTTP-Artifact: the browser carries only a reference
 1. GET  http://app.example.com:20610/hello
    -> 302 Location: http://idp.example.com:20600/realms/example/protocol/saml?SAMLRequest=nJLRa9swEMb%2FFaN3W5Ibt42oD...
 2. GET  http://idp.example.com:20600/realms/example/protocol/saml?SAMLRequest=nJLRa9swEMb%2FFaN3W5Ibt42oDV7DWKAboc3...
    -> 200
    (login page: the browser submits Asha's username and password)
 3. POST http://idp.example.com:20600/realms/example/login-actions/authenticate?session_code=rfJSLEkW4IQTR0ajCY9NRyw...
    -> 200
    (auto-submitting form carries SAMLart to http://app.example.com:20610/saml/acs)
 4. POST http://app.example.com:20610/saml/acs
    -> 403
  SAMLart = AAQAAOXD2xDFX0bRX9dblUnpdsfbRibXhsO3eU472THdIZf9UM9bVNdgrKw=  (44 bytes)
  TypeCode      0004
  EndpointIndex 0000
  SourceID      e5c3db10c55f46d15fd75b9549e976c7db4626d7
  SHA-1(entityID 'http://idp.example.com:20600/realms/example') = e5c3db10c55f46d15fd75b9549e976c7db4626d7
  MessageHandle 86c3b7794e3bd931dd2197fd50cf5b54d760acac
  final page: 403 Forbidden
   SP log: [app] REJECTED /saml/acs: cannot resolve artifact: the SOAP endpoint is not an https URL: "http://idp.example.com:20600/realms/example/protocol/saml/resolve" (set AllowInsecureSOAPEndpoints to allow plain http)
== HTTP-Artifact again, SP allowed to use the plain-HTTP SOAP endpoint (local demo only)
== HTTP-Artifact: the browser carries only a reference
 ...
 4. POST http://app.example.com:20610/saml/acs
    -> 302 Location: /hello
 5. GET  http://app.example.com:20610/hello
    -> 200
  SAMLart = AAQAAOXD2xDFX0bRX9dblUnpdsfbRibXS+GYsKbpnt8R118QXdhqk230icE=  (44 bytes)
  TypeCode      0004
  EndpointIndex 0000
  SourceID      e5c3db10c55f46d15fd75b9549e976c7db4626d7
  SHA-1(entityID 'http://idp.example.com:20600/realms/example') = e5c3db10c55f46d15fd75b9549e976c7db4626d7
  MessageHandle 4be198b0a6e99edf11d75f105dd86a936df489c1
  final page: 200 hello from app.example.com
== SP log: the back-channel artifact resolution (signature values and certificates shortened)
[app] listening on http://app.example.com:20610 (entityID http://app.example.com:20610/saml/metadata)
[app] BACK-CHANNEL POST http://idp.example.com:20600/realms/example/protocol/saml/resolve
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <soapenv:Body>
    <samlp:ArtifactResolve xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:xs="http://www.w3.org/2001/XMLSchema" ID="id-cee6110d1742d4459016ab6863c18afc410de0c8" Version="2.0" IssueInstant="2026-11-29T03:51:48.341Z">
      <saml:Issuer Format="urn:oasis:names:tc:SAML:2.0:nameid-format:entity">http://app.example.com:20610/saml/metadata</saml:Issuer>
      <ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#">...</ds:Signature>
      <samlp:Artifact>AAQAAOXD2xDFX0bRX9dblUnpdsfbRibXS+GYsKbpnt8R118QXdhqk230icE=</samlp:Artifact>
    </samlp:ArtifactResolve>
  </soapenv:Body>
</soapenv:Envelope>
[app] BACK-CHANNEL response 200
<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/">
  <SOAP-ENV:Header/>
  <SOAP-ENV:Body>
    <samlp:ArtifactResponse xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" ID="ID_7bae2383-414d-4e5a-9160-16050c3fc2c1" InResponseTo="id-cee6110d1742d4459016ab6863c18afc410de0c8" IssueInstant="2026-11-29T03:51:48.334Z" Version="2.0">
      <saml:Issuer>http://idp.example.com:20600/realms/example</saml:Issuer>
      <dsig:Signature xmlns:dsig="http://www.w3.org/2000/09/xmldsig#">...</dsig:Signature>
      <samlp:Status>
        <samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/>
      </samlp:Status>
      <samlp:Response Destination="http://app.example.com:20610/saml/acs" ID="ID_94b8910d-ef39-44da-8406-38e4899ef71a" InResponseTo="id-841e2baff9371595d1afdfd9266589be194f049e" IssueInstant="2026-11-29T03:51:48.333Z" Version="2.0">
        <saml:Issuer>http://idp.example.com:20600/realms/example</saml:Issuer>
        <samlp:Status>
          <samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/>
        </samlp:Status>
        <saml:Assertion ID="ID_41d717ed-797e-4b17-9d0a-fe6b59d13242" IssueInstant="2026-11-29T03:51:48.333Z" Version="2.0">
          <saml:Issuer>http://idp.example.com:20600/realms/example</saml:Issuer>
          <dsig:Signature xmlns:dsig="http://www.w3.org/2000/09/xmldsig#">...</dsig:Signature>
          <saml:Subject>
            <saml:NameID Format="urn:oasis:names:tc:SAML:2.0:nameid-format:transient">G-1a35ccb2-c0e8-4855-95b2-142499d4502b</saml:NameID>
            ...
        </saml:Assertion>
      </samlp:Response>
    </samlp:ArtifactResponse>
  </SOAP-ENV:Body>
</SOAP-ENV:Envelope>
```

The demo was run twice with the same results; message IDs, artifacts' `MessageHandle`s, RelayState values and timestamps are random per run, while the `SourceID` is always the SHA-1 of Keycloak's entity ID.

### Reading the artifact output

- **The browser saw 44 bytes, not the assertion.** Keycloak posted only `SAMLart` and `RelayState` to the ACS. Nothing about Asha passed through the browser.
- **The artifact decodes exactly as §3.6.4 says.** Type `0004`, endpoint index `0000` (the `index="0"` `ArtifactResolutionService` in Keycloak's metadata), `SourceID` equal to the SHA-1 of the IdP's entity ID (so the SP can tell which IdP to ask), and a 20-byte random `MessageHandle`.
- **`crewjam/saml` refused plain HTTP for the back channel.** "the SOAP endpoint is not an https URL" until the demo set `AllowInsecureSOAPEndpoints`. The profile requires artifact dereferencing to be "mutually authenticated, integrity protected, and confidential" ([saml-profiles §4.1.4.4](https://docs.oasis-open.org/security/saml/v2.0/saml-profiles-2.0-os.pdf)); refusing `http://` is a sensible default.
- **Both back-channel messages are signed.** The SP signed its `ArtifactResolve` (Keycloak requires client signatures for this client), and Keycloak signed the `ArtifactResponse` and the assertion inside. The inner `Response` itself is unsigned, which is acceptable because the signed `ArtifactResponse` covers it; `crewjam/saml` handles that case explicitly (`signatureNotRequired` inside a signed `ArtifactResponse` in `service_provider.go`).
- **Single use.** "All artifacts MUST have a single-use semantic enforced by the artifact issuer", and receivers are RECOMMENDED to enforce it too (§3.6.5.2). `crewjam/saml`'s replay cache records resolved artifacts when enabled.

## What each binding exposes

| Binding | Visible to the browser and its extensions | Ends up in logs | Integrity of RelayState |
|---|---|---|---|
| HTTP-Redirect | Full message (compressed, not encrypted) | Web server logs, proxy logs, `Referer` (the spec warns about both, §3.4.5.2) | Signed with the message |
| HTTP-POST | Full message (base64), unless the assertion is encrypted | Only if something logs form bodies | Not bound to the message |
| HTTP-Artifact | Only the artifact | Artifact in logs; useless after single use | Not bound to the message |

Error handling follows the same model for all three: bindings "MUST NOT use HTTP error status codes to indicate failures in SAML processing, since the user agent is not a full party to the SAML protocol exchange" (§3.4.6, §3.5.6, §3.6.6). Errors travel as SAML `Status` codes inside responses.

## How it looks in Ory

Ory Polis, the SAML SP in the open-source stack, is where these bindings terminate: customers' IdPs redirect or post to Polis, and Polis talks OAuth/OIDC to Kratos ([[01 - Ory Polis - Enterprise SSO as OAuth]]). Hydra and Kratos use OAuth's own front-channel patterns: redirects with a short authorization code and a back-channel token request, which is conceptually the artifact binding ([[03 - Authorization Code Flow with PKCE]]).

> [!question] Verify against current documentation
> Which bindings a given Polis release accepts for requests and responses (in particular HTTP-Artifact) is version-specific. Check the Polis documentation before promising a binding to a customer.

## Failure modes

| Symptom | Likely cause |
|---|---|
| IdP says "invalid signature" on redirect requests that look correct | Verifier re-encoded the query parameters, or the SP signed decoded values |
| `414 URI Too Long` or truncated requests | A signed or large message sent with HTTP-Redirect; use POST |
| Responses never arrive at the ACS | The IdP's response binding (from `ProtocolBinding` or metadata) does not match an ACS endpoint |
| Artifact logins fail with network errors | The SP cannot reach the IdP's `ArtifactResolutionService` (firewall, DNS, TLS), or refuses plain HTTP |
| User lands on the wrong page after login | RelayState lost (longer than 80 bytes and truncated), or swapped |
| Assertions visible in a proxy's access log | Responses sent with HTTP-Redirect, or a proxy logging POST bodies |

## Debugging

- Identify the binding from the parameter location: `SAMLRequest`/`SAMLResponse` in the URL means Redirect; in a form body means POST; `SAMLart` means Artifact.
- Decode Redirect messages with URL-decode, base64-decode, raw inflate (`zlib.decompress(data, -15)` in Python); POST messages with base64 only ([[04 - Reading SAML Messages]]).
- For Redirect signature failures, reconstruct the signed string from the raw query, as the demo does, and verify with `openssl dgst`.
- For Artifact, decode the `SourceID` and compare it with the SHA-1 of each configured IdP entity ID, then test the SOAP endpoint from the SP host.

## When to use which binding

| Message | Use |
|---|---|
| `AuthnRequest` | HTTP-Redirect (small, signature over query string); HTTP-POST if the IdP requires it or the request is large |
| `Response` with assertions | HTTP-POST; HTTP-Artifact if the content must never pass through the browser and a back channel is available |
| `LogoutRequest`, `LogoutResponse` | HTTP-Redirect or HTTP-POST; SOAP for back-channel logout ([[09 - Single Logout and Its Limits]]) |
| Anything sensitive in attributes | POST with an encrypted assertion, or Artifact |

## Key takeaways

- A binding maps a SAML message onto HTTP; the same message can be a query parameter, a form field or a 44-byte reference.
- HTTP-Redirect deflates, base64-encodes and URL-encodes the message, and signs the query string (`SAMLRequest`, `RelayState`, `SigAlg`) as sent; the demo verified it with `openssl`.
- HTTP-POST carries base64 XML in an auto-submitting form with an embedded signature; it is the normal binding for responses.
- HTTP-Artifact keeps the message off the browser; the artifact's `SourceID` is the SHA-1 of the IdP's entity ID, and the SP resolves it over a signed SOAP exchange, which `crewjam/saml` insists be HTTPS.
- RelayState is limited to 80 bytes, must be echoed exactly, and is not bound to the message in POST and Artifact.
- Signed messages must carry a `Destination` that the recipient checks against where it received them.

## Common misconceptions

- **"The Redirect binding has no signature because the XML has none."** The signature moved into the query string.
- **"POST is more secure than Redirect."** Both expose the message to the browser; POST just avoids URL length limits and logs.
- **"RelayState is protected by the response's signature."** Only in the Redirect binding; in POST and Artifact it can be swapped.
- **"The artifact is a token the SP can trust."** It is a pointer; trust comes from the authenticated back-channel exchange.

## Self-check questions

1. Which three query parameters are covered by an HTTP-Redirect signature, in what order, and in what encoding?
2. Why did the POST-binding `AuthnRequest` grow from 679 bytes of XML to 2,889?
3. Why are responses carrying signed assertions not sent with HTTP-Redirect?
4. What are the four parts of a type 0x0004 artifact, and how can the SP use the `SourceID`?
5. Why did `crewjam/saml` refuse the first artifact, and is that refusal correct?
6. What can an attacker do with RelayState in the POST binding that they cannot do in the Redirect binding?

> [!success]- Answers
> 1. `SAMLRequest` (or `SAMLResponse`), `RelayState` if present, and `SigAlg`, in that order, each URL-encoded exactly as sent; other parameters are not signed.
> 2. The XML signature, including the SP's certificate in `KeyInfo`, is inside the XML in the POST binding, and POST does not compress.
> 3. They are too long for URLs after encoding, and §3.4.4.1 says messages with signed content SHOULD NOT use the DEFLATE encoding; URLs also leak into logs and `Referer`.
> 4. `TypeCode` (0x0004), `EndpointIndex`, a 20-byte `SourceID` and a 20-byte `MessageHandle`. The `SourceID` is the SHA-1 of the issuer's entity ID, so the SP can find which IdP's resolution endpoint to call.
> 5. The IdP's SOAP endpoint was plain HTTP. Yes: the profile requires artifact dereferencing to be mutually authenticated, integrity protected and confidential, which plain HTTP is not.
> 6. Swap the RelayState of one valid response with another's, because nothing binds them; in Redirect, RelayState is part of the signed string.

## Exercises

1. Change the case of the hex digits in the captured `SigAlg` (`%3A` to `%3a`) and rerun the `openssl` check. Explain the result and what a correct verifier must do.
2. Make the SP put the original URL (with a long query string) in RelayState instead of a cookie name, using `RelayStateFunc`, and observe what Keycloak does with more than 80 bytes. Then enable `LimitRelayStateLength`.
3. Enable the SP's replay cache, capture a `SAMLart`, and post it twice. Record which side rejects the second use.
4. Use the HTTP-POST binding for logout messages (`LogoutBinding`) and compare the captured `LogoutRequest` with the redirect version in [[09 - Single Logout and Its Limits]].

## What changed in your mental model?

Before: SAML sends XML through the browser. After: there are three distinct transport recipes with different encodings, different places for the signature, different exposure to the browser and logs, and different integrity for RelayState. Knowing which binding carried a message tells you how to decode it, where its signature is, and what an attacker in the browser can change.

## Can you explain this to a teammate?

A teammate's redirect-binding signature check fails for some users but not others. Using part 1 of the demo output, explain in two minutes how the signature is computed over the query string and the encoding mistake that most likely causes intermittent failures.

## Red-team this design

> An SP stores the user's full original URL in RelayState and redirects there after login without checks. It accepts responses on its ACS with HTTP-Redirect as well as POST "for flexibility" and logs full request URLs at info level. For the artifact binding it resolves artifacts over plain HTTP with an unsigned `ArtifactResolve`, and does not track used artifacts. The ACS verifies the response signature but not `Destination`.

What can go wrong?

> [!success]- Discussion
> - **Open redirect through RelayState:** any value Mallory supplies, or swaps in from another response, becomes a post-login redirect to her site ([[08 - Open Redirects, Fixation, Hijacking and Replay]]). Store a local reference and allow only local paths.
> - **Responses over Redirect plus URL logging:** full assertions land in logs and `Referer` headers, where they can be replayed while still valid.
> - **Plain-HTTP, unsigned artifact resolution:** anyone on the path can read the response, and anyone with a stolen artifact can resolve it if the IdP does not authenticate the requester (§3.6.5.2 requires authentication when the message is for a specific recipient).
> - **No artifact single-use tracking:** a stolen artifact can be raced or resubmitted.
> - **No `Destination` check:** a response signed for another SP's ACS, from the same IdP, can be replayed at this one if other checks are loose (§3.5.5.2 makes the check a MUST).

## Common interview and system-design question

*"Explain the SAML HTTP-Redirect and HTTP-POST bindings, and when you would use the Artifact binding."* A strong answer describes the Redirect encoding (DEFLATE, base64, URL-encode) and its query-string signature over `SAMLRequest`, `RelayState` and `SigAlg`; the POST binding's auto-submitting form with an embedded XML signature and why responses use it; the `Destination` check; RelayState's 80-byte limit and integrity gap; and the Artifact binding's 44-byte reference resolved over an authenticated, confidential SOAP back channel, chosen when assertions must not pass through the browser, at the cost of a direct network path from SP to IdP.

## What to build next

Read [[06 - SP-Initiated SSO Annotated]] to see a complete login with every hop, cookie and message decoded, using the Redirect binding for the request and POST for the response.

**Next:** [[06 - SP-Initiated SSO Annotated]]
