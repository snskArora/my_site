#iam-ory #protocols #hydra

# FAPI 2.0 overview

> [!abstract] What you will learn
> - What FAPI 2.0 is: the OpenID Foundation's hardened profile of OAuth 2.0 and OpenID Connect for high-value APIs, final since February 2025, adopted by open-banking and open-data ecosystems.
> - Why it is built on an explicit attacker model and a formal security analysis, and what that buys you over a checklist of best practices.
> - The requirements that matter, grouped: confidential clients only, PAR and PKCE, sender-constrained tokens, `private_key_jwt` or mTLS, `iss` in the response, 60-second codes, strict algorithms and clock rules.
> - The FAPI 2.0 Message Signing profile and when non-repudiation is worth it.
> - A probe that measures Ory Hydra v26.2.0 against 21 FAPI 2.0 requirements, with defaults and with a FAPI-leaning configuration, and shows which gaps configuration can close and which it cannot.
> - What to borrow from FAPI 2.0 even if nobody requires it of you.

## The problem

OAuth 2.0 is a framework with options. RFC 9700 narrows them, but still leaves choices: sender-constrained tokens are a SHOULD, PAR is optional, client authentication can be a shared secret, the implicit grant is a SHOULD NOT. For a photo-sharing app that flexibility is fine. For an API that moves money, exposes health records or verifies identity, every open option is a place where two implementations differ and an attacker gets in.

Regulators in open banking faced this directly: hundreds of banks and thousands of third-party apps had to interoperate securely without bilateral negotiations. They needed one profile that says "do exactly this", with no optional security.

FAPI is that profile. The name began as "Financial-grade API"; the specification now calls itself simply "OIDF FAPI 2.0 … an API security profile suitable for high-security applications". The FAPI working group's page (read 2026-11-29) says FAPI "has been adopted by many ecosystems in many countries to support open data, open banking and identity initiatives", and lists UK Open Banking and Australia's Consumer Data Right among the FAPI 1.0 implementations ([openid.net/wg/fapi](https://openid.net/wg/fapi/)).

> [!question] Verify against current documentation
> Which ecosystems require FAPI 1.0 versus FAPI 2.0 changes over time. If you build for a specific scheme, read that scheme's own technical standards rather than relying on a general list.

## The documents

| Document | Status | What it is |
|---|---|---|
| [FAPI 2.0 Security Profile](https://openid.net/specs/fapi-security-profile-2_0-final.html) | Final, 22 February 2025 | The requirements for authorization servers, clients and resource servers |
| [FAPI 2.0 Attacker Model](https://openid.net/specs/fapi-attacker-model-2_0-final.html) | Final, 22 February 2025 | Security goals and the attackers the profile must withstand |
| [FAPI 2.0 Message Signing](https://openid.net/specs/fapi-message-signing-2_0-final.html) | Final, 25 September 2025 | Optional add-on: signed requests, responses, introspection responses and ID tokens, for non-repudiation |

The **attacker model** is what makes FAPI 2.0 different from a best-practice list. It states the goals, for example authorization: "no attacker can access protected resources other than their own" (§5.2), and defines attackers by capability: A1 a web attacker who runs websites and lures users, A1a a web attacker who also runs a malicious authorization server, A2 a network attacker, A3a one who can read authorization requests, A4 one who can read and tamper with token requests and responses, A5 one who can read resource requests (§7). The profile's introduction says it "has been proved by formal analysis to meet the stated attacker model" (§1), and lists the published formal analyses in its references. Because the proof covers the whole profile, the profile forbids weakening it: a derived profile "shall not remove or override mandatory behaviors, as doing so is likely to invalidate the formal security analysis" (§5.1.2).

## The requirements, grouped

Section numbers refer to the Security Profile. "Shall" in FAPI follows ISO wording and means MUST.

### Clients and client authentication

- Authorization servers "shall only support confidential clients" (§5.3.2.1). FAPI is "not currently aware of any mechanisms that would allow public clients to be secured to the same degree" (§5.1.1), so mobile apps talk to their own backend, which is the FAPI client.
- Client authentication is mutual TLS (RFC 8705 §2) or `private_key_jwt` (OpenID Connect Core §9). No shared secrets.
- In client assertions the server "shall only accept its issuer identifier value … as a string in the aud claim" (§5.3.2.1).

### The authorization request

- Only `response_type=code`; PKCE with `S256`; and PAR is mandatory: servers "shall reject authorization requests sent without [RFC9126]", with client authentication at the PAR endpoint and `redirect_uri` required in the pushed request (§5.3.2.2). Clients "shall only send client_id and request_uri request parameters to the authorization endpoint" (§5.3.3.2). See [[02 - PAR, JAR and RAR]].
- `request_uri` lifetime "of less than 600 seconds" (§5.3.2.2).
- RAR "is recommended when the scope parameter is not expressive enough" (§5.3.2.2, note 5).

### The authorization response

- The server "shall return an iss parameter in the authorization response according to [RFC9207]" and the client "shall check" it, against mix-up attacks (§5.3.2.2, §5.3.3.2).
- Codes are single-use with "a maximum lifetime of 60 seconds" (§5.3.2.1, §5.3.2.2).
- Redirects use 303, never 307 (§5.3.2.2). `http` redirect URIs only for native loopback.
- `state` is not the CSRF defence any more; PKCE is (§5.3.2.2, note 4).

### Tokens

- Servers "shall only issue sender-constrained access tokens", by mTLS or DPoP, and resource servers "shall support and verify" them (§5.3.2.1, §5.3.4). See [[04 - Sender-Constrained Tokens - DPoP and mTLS]].
- If DPoP is used, the server supports `dpop_jkt` code binding and may use nonces.
- Refresh token rotation is prohibited "except in extraordinary circumstances", because with confidential clients and bound tokens it adds no security and causes "user experience degradation and operational issues whenever the client fails to store or receive the new refresh token"; if used, the server must offer "the time-limited option to retry with the old refresh token" (§5.3.2.1, note 1).
- Resource servers accept tokens only in the header, never in the query string, and check validity, integrity, expiry and revocation (§5.3.4).

### Cryptography and clocks

- JWTs use PS256, ES256 or EdDSA (Ed25519), never `none`; RSA keys at least 2048 bits, elliptic-curve keys at least 224 bits; tokens and codes carry at least 128 bits of entropy (§5.4.1).
- Servers "shall accept JWTs with an iat or nbf timestamp between 0 and 10 seconds in the future but shall reject JWTs with an iat or nbf timestamp greater than 60 seconds in the future" (§5.3.2.1), because "Even a few hundred milliseconds of clock skew can cause JWTs to be rejected" (note 3).

### Network

- TLS 1.2 or later everywhere, BCP 195 cipher suites, TLS server certificate checks; HSTS-style protection against TLS stripping for browser-facing endpoints; and no CORS on the authorization endpoint (§5.2).

### What changed from FAPI 1.0

§5.5 summarises: PAR replaces JAR for request integrity; only `code` comes back in the front channel, so JARM (signed authorization responses) is no longer needed for security; PKCE replaces `state` and the ID token's detached-signature role; redirect URIs can be supplied in PAR without pre-registration.

## Message Signing: when you need proof, not just security

The Security Profile protects against attackers. It does not let a bank prove, months later in a dispute, that a third-party provider really asked for a particular payment. The Message Signing profile adds application-level signatures that can be stored "together with the payload and meaningful metadata" (§5.2) for five messages: pushed authorization requests (signed JAR at the PAR endpoint), front-channel authorization requests, authorization responses (JARM), introspection responses (RFC 9701) and ID tokens. A signed request object must carry `aud` equal to the issuer, `nbf` no more than 60 minutes in the past and `exp` no more than 60 minutes after `nbf` (§5.3.1). Ecosystems pick which of the signed message types they need.

## What each party trusts under FAPI 2.0

| Party | Trusts | Because |
|---|---|---|
| Authorization server | The client's private key (assertion or TLS certificate) | No shared secrets exist |
| Authorization server | Only the pushed request | The front channel carries a reference |
| Client | The `iss` in the response | Mix-up defence; it talks to many servers |
| Resource server | Only a token presented with proof of the bound key | Tokens are sender-constrained |
| Everyone | Clocks within seconds | Tight `iat`/`nbf` windows with a defined tolerance |

## Seeing it: Hydra against FAPI 2.0

The demo in `demos/03-protocols/04-06-fapi2-probe/` registers a `private_key_jwt` client with an ES256 key in Hydra v26.2.0 and checks 21 requirements by behaviour where possible and by discovery metadata otherwise. It runs twice: with Hydra's defaults, and with `fapi.yml` plus an ES256 key for ID tokens, to see how far configuration gets.

`fapi.yml`:

```yaml
oauth2:
  pkce:
    enforced: true
  grant:
    refresh_token:
      rotation_grace_period: 1m
ttl:
  auth_code: 1m
```

In the second run the probe also creates an ES256 key in Hydra's ID-token key set (`POST /admin/keys/hydra.openid.id-token` with `{"alg":"ES256","use":"sig"}`); Hydra signs with the newest key.

The client assertions are built like this (`main.go`):

```go
// assertion builds a private_key_jwt client assertion (OIDC Core Section 9).
func assertion(client string, aud any, iat time.Time) url.Values {
	return url.Values{"client_assertion_type": {"urn:ietf:params:oauth:client-assertion-type:jwt-bearer"},
		"client_assertion": {signES256(map[string]any{"iss": client, "sub": client, "aud": aud, "jti": randStr(16),
			"iat": iat.Unix(), "exp": iat.Add(time.Minute).Unix()})}}
}
```

and each row of the report is one behaviour, for example the code lifetime:

```go
code, v = codeFor(id)
time.Sleep(61 * time.Second)
row("5.3.2.1", "authorization code lifetime at most 60 s", "code redeemed after 61 s: "+outcome(exchange(id, code, v)))
```

`run.sh` starts Hydra with `hydra.yml`, runs `./probe default`, restarts it with `-c hydra.yml -c fapi.yml` and runs `./probe fapi`. Each run waits 61 seconds for the code-lifetime check.

Output (Ory Hydra v26.2.0, Go 1.27.4, captured 2026-11-29; two consecutive runs produced identical output):

```text
######## Hydra v26.2.0, default configuration
  FAPI 2.0  requirement (Security Profile, Final, 22 Feb 2025)         what Hydra does
  5.3.2.1   publish metadata (OIDC Discovery / RFC 8414)               openid-configuration 200, oauth-authorization-server 200
  5.3.2.1   reject the password grant                                  rejected: invalid_request (Make sure that the various parameters are correct, be aware of case sensitivity and trim your parameters. Make sure that the client you are using has exactly whitelisted the redirect_uri you specified.)
  5.3.2.1   only confidential clients                                  registering a public client (auth method none): HTTP 201
  5.3.2.1   only sender-constrained access tokens (mTLS or DPoP)       dpop_signing_alg_values_supported=null tls_client_certificate_bound_access_tokens=null
  5.3.2.1   client auth: mTLS or private_key_jwt                       token_endpoint_auth_methods_supported=["client_secret_post","client_secret_basic","private_key_jwt","none"]
  5.3.2.1   accept assertion aud = issuer (string)                     rejected: invalid_client (Claim 'audience' from 'client_assertion' must match the authorization server's token endpoint 'http://127.0.0.1:20550/oauth2/token'.)
              (for comparison) aud = token endpoint URL                accepted
  5.3.2.1   no refresh token rotation (or retry window)                refresh: new refresh token=true; old one again: rejected: invalid_grant (The refresh token was already used.)
  5.3.2.1   accept assertion iat 5 s in the future                     rejected: error (The error is unrecognizable)
  5.3.2.1   reject assertion iat 120 s in the future                   rejected: error (The error is unrecognizable)
  5.3.2.1   authorization code lifetime at most 60 s                   code redeemed after 61 s: accepted
  5.3.2.2   response_type must be code                                 response_type=token for a code-only client: error=unsupported_response_type (The client is not allowed to request response_type 'token'.)
  5.3.2.2   support and require PAR (RFC 9126)                         pushed_authorization_request_endpoint=null; POST /oauth2/par: HTTP 404
  5.3.2.2   require PKCE with S256                                     request without PKCE: code issued
  5.3.2.2   return iss in the authorization response (RFC 9207)        iss present: false; authorization_response_iss_parameter_supported=null
  5.3.2.2   redirect with 303, never 307                               final redirect to the client: HTTP 303
  5.3.2.2   reject a reused authorization code                         rejected: invalid_grant (The authorization code has already been used.)
  5.3.2.2   support nonce values of 64 characters                      code issued
  5.4.1     JWTs signed with PS256, ES256 or EdDSA only                ID token alg=RS256; id_token_signing_alg_values_supported=["RS256"]
  5.4.1     never accept alg none                                      request_object_signing_alg_values_supported=["none","RS256","ES256"]
  5.2.3     no CORS on the authorization endpoint                      preflight: HTTP 404, Access-Control-Allow-Origin=""

######## Hydra v26.2.0, hydra.yml + fapi.yml + ES256 ID token key
  FAPI 2.0  requirement (Security Profile, Final, 22 Feb 2025)         what Hydra does
  5.3.2.1   publish metadata (OIDC Discovery / RFC 8414)               openid-configuration 200, oauth-authorization-server 200
  5.3.2.1   reject the password grant                                  rejected: invalid_request (Make sure that the various parameters are correct, be aware of case sensitivity and trim your parameters. Make sure that the client you are using has exactly whitelisted the redirect_uri you specified.)
  5.3.2.1   only confidential clients                                  registering a public client (auth method none): HTTP 201
  5.3.2.1   only sender-constrained access tokens (mTLS or DPoP)       dpop_signing_alg_values_supported=null tls_client_certificate_bound_access_tokens=null
  5.3.2.1   client auth: mTLS or private_key_jwt                       token_endpoint_auth_methods_supported=["client_secret_post","client_secret_basic","private_key_jwt","none"]
  5.3.2.1   accept assertion aud = issuer (string)                     rejected: invalid_client (Claim 'audience' from 'client_assertion' must match the authorization server's token endpoint 'http://127.0.0.1:20550/oauth2/token'.)
              (for comparison) aud = token endpoint URL                accepted
  5.3.2.1   no refresh token rotation (or retry window)                refresh: new refresh token=true; old one again: accepted
  5.3.2.1   accept assertion iat 5 s in the future                     rejected: error (The error is unrecognizable)
  5.3.2.1   reject assertion iat 120 s in the future                   rejected: error (The error is unrecognizable)
  5.3.2.1   authorization code lifetime at most 60 s                   code redeemed after 61 s: rejected: invalid_grant (The provided authorization grant (e.g., authorization code, resource owner credentials) or refresh token is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client.)
  5.3.2.2   response_type must be code                                 response_type=token for a code-only client: error=unsupported_response_type (The client is not allowed to request response_type 'token'.)
  5.3.2.2   support and require PAR (RFC 9126)                         pushed_authorization_request_endpoint=null; POST /oauth2/par: HTTP 404
  5.3.2.2   require PKCE with S256                                     request without PKCE: error=invalid_request (Clients must include a code_challenge when performing the authorize code flow, but it is missing.)
  5.3.2.2   return iss in the authorization response (RFC 9207)        iss present: false; authorization_response_iss_parameter_supported=null
  5.3.2.2   redirect with 303, never 307                               final redirect to the client: HTTP 303
  5.3.2.2   reject a reused authorization code                         rejected: invalid_grant (The authorization code has already been used.)
  5.3.2.2   support nonce values of 64 characters                      code issued
  5.4.1     JWTs signed with PS256, ES256 or EdDSA only                ID token alg=ES256; id_token_signing_alg_values_supported=["ES256"]
  5.4.1     never accept alg none                                      request_object_signing_alg_values_supported=["none","RS256","ES256"]
  5.2.3     no CORS on the authorization endpoint                      preflight: HTTP 404, Access-Control-Allow-Origin=""
```

### Reading the output

The rows fall into three groups.

**Met by Hydra out of the box:** metadata published, password grant refused, code-only clients cannot use `response_type=token`, 303 redirects, single-use codes, 64-character nonces accepted, `private_key_jwt` available, and no CORS on `/oauth2/auth` (the preflight gets a 404 because Hydra wraps only the token, revocation, userinfo, discovery and verifiable-credentials routes with its CORS middleware in `oauth2/handler.go` `SetPublicRoutes`).

**Closed by configuration or policy (second run):**

- PKCE enforced (`oauth2.pkce.enforced`).
- Codes expire after 60 seconds (`ttl.auth_code: 1m`; the default is `10m`, so the first run redeemed a 61-second-old code).
- ID tokens signed with ES256 after adding an ES256 key; the default RS256 is not on FAPI's list.
- A retry window for refresh tokens: `rotation_grace_period: 1m` let the old refresh token work again, which matches FAPI's "time-limited option to retry with the old refresh token". Hydra still rotates, which FAPI allows only "in extraordinary circumstances", so this is a mitigation, not compliance.
- "Only confidential clients" and "never `none`" are registration policy: Hydra accepts public clients and advertises `none` for request objects, so you must not register public clients and must pin `request_object_signing_alg` ([[02 - PAR, JAR and RAR]]).

**Not achievable with Hydra v26.2.0:**

- **No PAR** (404), so the central request-integrity mechanism of FAPI 2.0 is missing.
- **No sender-constrained tokens**: neither DPoP nor mTLS ([[04 - Sender-Constrained Tokens - DPoP and mTLS]]).
- **No mTLS client authentication.** `private_key_jwt` remains, so this one is satisfiable.
- **No `iss` in the authorization response** (RFC 9207).
- **Client assertion `aud`:** FAPI requires the server to accept its issuer identifier as a string; Hydra accepts only its token endpoint URL (`fosite/client_authentication.go` checks `aud` against `GetTokenURLs`, which in `fositex/config.go` contains only token endpoint URLs). A FAPI-conformant client following §5.3.3.1 (`aud` = issuer) is refused.
- **Clock tolerance:** an assertion with `iat` five seconds in the future is refused, and with an unhelpful `error=error`. FAPI requires acceptance up to 10 seconds. The 120-second case is correctly refused, but by the same rule.

The demo runs Hydra with `--dev` over plain HTTP on `127.0.0.1`, so the network-layer requirements (TLS versions, cipher suites, HSTS) were not tested; in production those belong to your TLS termination, not to Hydra.

## How it looks in Ory

Open-source Hydra v26.2.0 cannot be made FAPI 2.0 conformant: PAR, sender-constrained tokens and the `iss` response parameter are missing, and its client-assertion `aud` and clock rules differ. It can be configured to follow most of the remaining rules. A FAPI-leaning Hydra baseline:

| Setting or policy | Value |
|---|---|
| `oauth2.pkce.enforced` | `true` |
| `ttl.auth_code` | `1m` or less |
| ID-token key set | add an ES256 (or PS256) key so new tokens use it |
| Clients | confidential only, `token_endpoint_auth_method: private_key_jwt`, `token_endpoint_auth_signing_alg: ES256`, `response_types: ["code"]`; request objects only with a pinned `request_object_signing_alg` |
| Refresh tokens | short `rotation_grace_period` so a lost response is recoverable |
| Access tokens | short-lived and audience-restricted ([[03 - Resource Indicators and Audience]]); opaque with introspection if revocation must be immediate |
| Clients' clocks | synchronised; Hydra tolerates no future `iat` |

> [!question] Verify against current documentation
> The OpenID Foundation runs conformance tests and publishes certified implementations. Whether any Ory edition is certified for FAPI 2.0 is a question for the OpenID Foundation's certification listings and Ory's current documentation; this chapter only measured open-source v26.2.0.

## In the homelab

FAPI is not a requirement for a personal homelab, and the capstone does not need it. What transfers is the reasoning: if you choose it for the capstone ([[10 Capstone - Homelab Identity Platform/_landing]], an option rather than a decided design), the same baseline (PKCE everywhere, short codes, `private_key_jwt` for machine clients, ES256 ID tokens, no public clients except the CLI) costs almost nothing in Hydra's configuration.

## Failure modes

| Symptom | Likely cause |
|---|---|
| FAPI client gets `invalid_client` "Claim 'audience' … must match the authorization server's token endpoint" from Hydra | Client sends `aud` = issuer, as FAPI requires; Hydra wants the token endpoint URL |
| Intermittent `error=error` "The error is unrecognizable" at the token endpoint | Client clock a few seconds ahead; Hydra refuses future `iat` |
| Users must log in again after network glitches | Refresh rotation without a retry window |
| Conformance suite fails on PAR, DPoP or `iss` | Features not implemented by the server |
| Mobile app cannot be a FAPI client | Public clients are out of scope; put a confidential backend in front |
| ID tokens rejected by a FAPI relying party | RS256 signature; FAPI allows PS256, ES256, EdDSA |

## Debugging

- **Run the OpenID Foundation conformance suite** against a test deployment before claiming anything; it encodes the profile far more completely than this chapter's probe.
- **Check discovery first:** `pushed_authorization_request_endpoint`, `dpop_signing_alg_values_supported`, `tls_client_certificate_bound_access_tokens`, `authorization_response_iss_parameter_supported` and `id_token_signing_alg_values_supported` tell you most of the story in one request.
- **Synchronise clocks** (NTP) on every client and server before debugging assertion failures.
- **Decode client assertions** and compare `aud` with what the server expects.

## When to borrow from FAPI 2.0

| Situation | Choice |
|---|---|
| A regulator or scheme requires FAPI | Use a certified authorization server; follow the scheme's version and options exactly |
| High-value API without a mandate (payments, health, admin APIs) | Borrow everything you can: PAR, sender-constrained tokens, `private_key_jwt`, `iss`, 60-second codes, strict algorithms |
| Ordinary business API | Borrow the cheap parts: PKCE everywhere, confidential clients with `private_key_jwt`, short codes, ES256 or PS256, header-only tokens |
| Mobile or single-page front end | Put a confidential backend (BFF) in front; FAPI's "confidential clients only" is a good rule for anything sensitive |
| Disputes or audits need proof of who asked for what | Add the Message Signing profile (signed PAR requests, signed introspection responses) |
| Authorization server is open-source Hydra | Apply the FAPI-leaning baseline; accept and document the PAR, binding and `iss` gaps, or place high-value flows on a server that has them |

## Key takeaways

- FAPI 2.0 is a final OpenID Foundation profile (Security Profile and Attacker Model February 2025, Message Signing September 2025) that removes OAuth's optional security for high-value APIs.
- It is defined against an explicit attacker model and backed by formal analysis, which is why derived profiles must not weaken it.
- Its core: confidential clients with `private_key_jwt` or mTLS, PAR plus PKCE, `iss` in responses, 60-second single-use codes, sender-constrained tokens, strict algorithms, a defined clock tolerance and no routine refresh rotation.
- Hydra v26.2.0 meets many rules by default or by configuration but lacks PAR, DPoP/mTLS binding and RFC 9207, and differs on assertion `aud` and future `iat`.
- Even without a mandate, FAPI is the best available list of what "secure OAuth" means for an API that matters.

## Common misconceptions

- **"FAPI is only for banks."** It began there; the profile itself says it is "designed to be universally applicable" for high-value and sensitive data, including e-health and e-government.
- **"FAPI 2.0 is FAPI 1.0 with more rules."** It is simpler in places: PAR replaces JAR and JARM for security, PKCE replaces `state`, only `code` in the front channel.
- **"Refresh token rotation is always more secure."** FAPI forbids it in normal operation for confidential clients with bound tokens, because it adds failure modes without adding security there.
- **"We pass most rows of the probe, so we are mostly compliant."** Missing PAR or sender-constraining breaks the formal security argument; compliance is all or nothing.
- **"Public mobile apps can be FAPI clients with enough care."** The profile excludes public clients.

## Self-check questions

1. What three documents make up FAPI 2.0, and what is each for?
2. Why does FAPI 2.0 forbid derived profiles from removing mandatory behaviour?
3. Why does FAPI 2.0 prohibit routine refresh token rotation, and what must a server offer if it rotates anyway?
4. Which Hydra gaps in the probe can configuration close, and which cannot be closed?
5. What does FAPI require for `aud` in client assertions, and what does Hydra accept?
6. What clock tolerance does FAPI require for `iat` and `nbf`, and how did Hydra behave?

> [!success]- Answers
> 1. The Security Profile (requirements), the Attacker Model (security goals and attacker capabilities) and Message Signing (optional signed messages for non-repudiation).
> 2. The profile was proven secure against the attacker model as a whole; removing or overriding mandatory behaviour "is likely to invalidate the formal security analysis" (§5.1.2).
> 3. With confidential clients and sender-constrained tokens rotation adds no security but causes failures when the new refresh token is lost. If rotation is used, the server must offer a time-limited retry with the old refresh token.
> 4. Configuration: PKCE enforcement, 60-second codes, ES256 ID tokens, a refresh retry window, and registration policy for confidential clients and pinned request-object algorithms. Not closable: PAR, DPoP or mTLS token binding, mTLS client authentication, the RFC 9207 `iss` parameter, the assertion `aud` rule and the future-`iat` tolerance.
> 5. FAPI: the server "shall only accept its issuer identifier value … as a string in the aud claim". Hydra accepts only its token endpoint URL and refuses the issuer.
> 6. Accept up to 10 seconds in the future, reject beyond 60 seconds. Hydra rejected an assertion only 5 seconds in the future.

## Exercises

1. Add rows to the probe for `private_key_jwt` with PS256 and with RS256 keys, and for an RSA key smaller than 2048 bits. Which does Hydra accept?
2. Extend the toy PAR server from [[02 - PAR, JAR and RAR]] with `iss` checking on the client side and an expiry under 600 seconds, and write down which FAPI rows it would now pass.
3. Write a one-page "FAPI-leaning baseline" for an API you know, marking each item as cheap, moderate or expensive to adopt.
4. Read the FAPI 2.0 Attacker Model's description of attacker A3a (reads authorization requests) and explain which FAPI requirement defeats it.
5. Compare FAPI 2.0 §5.5 with your understanding of FAPI 1.0 Advanced and explain why JARM became unnecessary for security.

## What changed in your mental model?

Before: securing OAuth means following recommendations and choosing sensible options. After: for high-value APIs there is a finished, formally analysed answer in which no security option is left open, and it is a coherent whole rather than a menu. Measuring a server against it shows clearly which gaps are configuration and which are missing features, and for open-source Hydra the missing features (PAR, sender-constrained tokens, `iss`) are exactly the ones the earlier chapters of this sub-module explained.

## Can you explain this to a teammate?

A product manager asks whether "FAPI" is worth it for a new internal payments API that is not regulated. In two minutes, explain what FAPI 2.0 is, which three requirements you would adopt immediately, and what adopting the full profile would mean for your choice of authorization server.

## Red-team this design

> A fintech claims "FAPI-grade security": its authorization server is open-source Hydra with PKCE enforced and 60-second codes. Its mobile app is the OAuth client and uses `client_secret_post` with a secret compiled into the app. Access tokens are JWT bearer tokens valid for 24 hours. Refresh tokens rotate with no grace period. The app sends `aud` = token endpoint in assertions "because Hydra wants that".

What can go wrong?

> [!success]- Discussion
> - **Public client pretending to be confidential:** a secret compiled into an app is extractable; FAPI allows only confidential clients, with `private_key_jwt` or mTLS. Put a backend in front.
> - **No PAR:** authorization requests are unprotected in the front channel.
> - **24-hour bearer tokens:** no sender-constraining and a long lifetime make a leaked token valuable for a day.
> - **Rotation without retry:** users lose sessions on flaky mobile networks; FAPI prohibits routine rotation and requires a retry window if rotating.
> - **No `iss` response parameter:** mix-up attacks are possible if the app ever talks to more than one server.
> - **The claim itself:** "FAPI-grade" without PAR, sender-constrained tokens and conformance testing is marketing. Either use a server that implements the profile and test it, or describe the actual controls honestly.

## Common interview and system-design question

*"Design the OAuth setup for an open-banking API."* A strong answer names FAPI 2.0 and its attacker model; requires confidential clients with `private_key_jwt` or mTLS; PAR with PKCE (S256) and only `client_id` and `request_uri` in the front channel; RAR for payment details; `iss` in authorization responses; 60-second single-use codes; DPoP- or mTLS-bound access tokens verified by every resource server; PS256/ES256/EdDSA; tight clock rules; refresh tokens without routine rotation; and conformance testing. Strong candidates add Message Signing where disputes need evidence and explain that a mobile app reaches the API through its own confidential backend.

## What to build next

Do exercise 1, then read [[07 - OAuth for Native Apps and CLIs]]: FAPI excludes public clients, but most developers still have to ship one, and the native-app rules are what keep them safe.

**Next:** [[07 - OAuth for Native Apps and CLIs]]
