#iam-ory #protocols #hydra

# OAuth 2.1 and the consolidated rules

> [!abstract] What you will learn
> - Why OAuth 2.0 in 2026 is not one document but six, and what the OAuth 2.1 draft does about it.
> - The standardisation status of OAuth 2.1 on 2026-11-29, checked at the IETF, and why "OAuth 2.1 compliant" is not yet a precise claim.
> - Each consolidated rule (PKCE for every authorization code, no implicit grant, no password grant, exact redirect URI matching, no tokens in query strings, protected refresh tokens) and the attack it closes.
> - The two changes that break old clients: `plain` PKCE is gone, and `redirect_uri` disappears from the token request.
> - A probe that runs 21 checks against Ory Hydra v26.2.0, with and without `oauth2.pkce.enforced`, and shows which rules Hydra enforces, which are configuration and which it does not apply.
> - How to move an existing authorization server and its clients to the 2.1 rules one client at a time.

## The problem

OAuth 2.0 was published as [RFC 6749](https://www.rfc-editor.org/rfc/rfc6749) in October 2012. A decade of attacks then produced a stack of corrections, each in its own document:

| Document | Year | What it changed |
|---|---|---|
| [RFC 6750](https://www.rfc-editor.org/rfc/rfc6750) Bearer Token Usage | 2012 | How to send access tokens, including in a query string |
| [RFC 7636](https://www.rfc-editor.org/rfc/rfc7636) Proof Key for Code Exchange (PKCE) | 2015 | Binds the authorization code to the client instance that asked for it |
| [RFC 8252](https://www.rfc-editor.org/rfc/rfc8252) OAuth 2.0 for Native Apps | 2017 | System browser, loopback and app-claimed redirect URIs, PKCE for apps |
| [RFC 9700](https://www.rfc-editor.org/rfc/rfc9700) OAuth 2.0 Security Best Current Practice | January 2025 | Deprecates the implicit and password grants, requires exact redirect matching, and much more |
| [RFC 10017](https://www.rfc-editor.org/rfc/rfc10017) OAuth 2.0 for Browser-Based Applications | August 2026 | Backend for frontend (BFF), token storage and refresh rules for JavaScript apps |

An engineer reading RFC 6749 alone learns a protocol that the rest of the stack forbids in places. The implicit grant is in section 4.2 of RFC 6749 and deprecated by RFC 9700. Redirect URI matching is loosely described in RFC 6749 and must be exact under RFC 9700. Libraries, blog posts and interview answers drift between the two worlds.

OAuth 2.1 is the Internet Engineering Task Force (IETF) OAuth working group's answer: one document that folds the corrections into the core framework and deletes what they deprecated. It is not a new protocol. An OAuth 2.0 deployment that already follows RFC 9700 is, almost entirely, an OAuth 2.1 deployment.

> [!info] Earlier chapters
> This chapter assumes the authorization code flow from [[03 - Authorization Code Flow with PKCE]] and the attacks from [[12 - OAuth Attacks and the Security BCP]]. It explains the rules as a set; those chapters explain the mechanics.

## Where OAuth 2.1 stands

The current text is [`draft-ietf-oauth-v2-1-17`](https://datatracker.ietf.org/doc/draft-ietf-oauth-v2-1/), dated 31 October 2026. The IETF Datatracker (read 2026-11-29) lists it as an active working group document with no request for publication yet. Its header says "Intended status: Standards Track" and "Obsoletes: 6749, 6750 (if approved)", and it expires on 4 May 2027 unless replaced by a newer draft.

Two things follow:

- **It is still an Internet-Draft.** The draft's own boilerplate says drafts are "work in progress" and "inappropriate to use … as reference material". Vendors who claim "OAuth 2.1 support" mean "we follow the rules in the current draft", which can move.
- **The normative rules already exist elsewhere.** Almost every 2.1 rule is a MUST or SHOULD in RFC 9700, which is a published Best Current Practice. When you need something to cite in a contract or an audit, cite RFC 9700 and RFC 7636, and use 2.1 as the readable summary.

> [!question] Verify against current documentation
> OAuth 2.1 has been in progress since 2020 and is at revision 17 (eighteen versions, `-00` to `-17`). Before you quote it, check the latest revision and state at [datatracker.ietf.org/doc/draft-ietf-oauth-v2-1](https://datatracker.ietf.org/doc/draft-ietf-oauth-v2-1/).

```mermaid
flowchart LR
    R6749["RFC 6749 core"] --> O21["OAuth 2.1 draft-17"]
    R6750["RFC 6750 bearer tokens"] --> O21
    R7636["RFC 7636 PKCE"] --> O21
    R8252["RFC 8252 native apps"] --> O21
    R9700["RFC 9700 security BCP"] --> O21
    R10017["RFC 10017 browser apps"] --> O21
    O21 -.->|"not folded in, stays separate"| EXT["PAR, JAR, RAR, DPoP, mTLS, RFC 8707, RFC 9470"]
```

The extensions on the right of the diagram are the rest of this sub-module. OAuth 2.1 mentions some of them (DPoP and mTLS as the ways to sender-constrain tokens, for example) but does not absorb them.

## The consolidated rules

Section 10 of the draft lists the changes from OAuth 2.0. Each one maps to an attack you have met before.

| Rule in OAuth 2.1 | OAuth 2.0 (RFC 6749) | Normative source today | Attack it closes |
|---|---|---|---|
| Every authorization code request uses PKCE (`code_challenge`, `code_verifier`) | Optional extension (RFC 7636) | RFC 9700 §2.1.1 | Authorization code injection and interception |
| PKCE `plain` method removed; only `S256` | Both allowed | RFC 9700 §2.1.1 (SHOULD use S256) | An attacker who reads the authorization request learns the verifier |
| Redirect URIs compared by exact string match (port may vary for loopback IPs) | Loose, prefix matching common | RFC 9700 §2.1, §4.1.3 | Code and token theft through redirect manipulation |
| Implicit grant (`response_type=token`) removed | Defined in §4.2 | RFC 9700 §2.1.2 (SHOULD NOT) | Tokens in URLs leak and can be injected; cannot be sender-constrained |
| Resource owner password credentials grant removed | Defined in §4.3 | RFC 9700 §2.4 (MUST NOT) | Clients handling passwords; no MFA; phishing training |
| Bearer tokens never in a URI query string | Allowed by RFC 6750 §2.3 | RFC 9700 §4.3.2 | Tokens in logs, history and `Referer` headers |
| Refresh tokens for public clients are sender-constrained or one-time use | Not required | RFC 9700 §2.2.2, §4.14.2 | Replay of a stolen refresh token |
| Token request no longer carries `redirect_uri` | Required if it was in the authorization request | (new in 2.1; PKCE makes it redundant) | None new: simplification |
| Authorization servers support client credentials in the request body | Optional (`client_secret_post` was a MAY) | (new in 2.1) | Interoperability |

### PKCE for every authorization code

PKCE (Proof Key for Code Exchange, RFC 7636) has the client invent a random `code_verifier`, send its SHA-256 hash as `code_challenge` in the authorization request, and prove knowledge of the verifier when redeeming the code. A code stolen from the redirect, or injected into another user's session, is useless without the verifier.

It was designed for mobile apps, but the draft is explicit that every client needs it: "all kinds of OAuth clients, including web applications and other confidential clients, are susceptible to authorization code injection attacks, which are addressed by the code_challenge and code_verifier mechanism" (§7.5.1.1). The only exception, carried over from RFC 9700, is a confidential client using the OpenID Connect `nonce` correctly, and even then PKCE is "still RECOMMENDED". The draft explains why the authorization server should prefer PKCE: with `nonce`, the client "would still exchange the injected authorization code and obtain tokens, and would only later reject the ID token", whereas with PKCE the server "is able to recognize the authorization code injection attack preemptively and avoid issuing any tokens in the first place".

The `plain` method, where `code_challenge` equals `code_verifier`, is "removed and explicitly prohibited" (§4.1.1): anyone who can read the authorization request, such as a proxy log or a malicious browser extension, reads the verifier.

### Exact redirect URI matching

"Authorization servers MUST reject authorization requests that specify a redirect URI that doesn't exactly match one that was registered, with an exception for loopback interface redirect URIs, where an exact match is required except for the port URI component" (draft §2.3.1, from RFC 9700 §2.1). No prefix matching, no wildcards, no case folding, no path normalisation. Every "clever" matching rule in the history of OAuth has been bypassed by someone ([[12 - OAuth Attacks and the Security BCP]] and [[08 - Open Redirects, Fixation, Hijacking and Replay]] show the classic ones).

The loopback exception exists because a command-line tool cannot know in advance which port the operating system will give it ([[07 - OAuth for Native Apps and CLIs]]).

### No implicit grant

The implicit grant returned the access token in the URL fragment of the redirect. RFC 9700 §2.1.2 lists the consequences: tokens leak through browser history and referrers, an attacker can inject a stolen token into the response, and "no standardized method for sender-constraining exists to bind access tokens to a specific client … when the access tokens are issued in the authorization response". Browser applications use the authorization code flow with PKCE instead, ideally behind a BFF ([[10 - Tokens vs Sessions]]).

The draft notes that removing `response_type=token` "does not have an effect on other extension response types", such as OpenID Connect's `id_token` (§10.1).

### No password grant

With the resource owner password credentials grant, the client collects the user's password and sends it to the token endpoint. RFC 9700 §2.4: it "MUST NOT be used", because it "insecurely exposes the credentials of the resource owner to the client", trains users to type passwords into third-party screens, and "is not designed to work with two-factor authentication". [[11 - Legacy Grants - Implicit and Password]] covers the migration path.

### No bearer tokens in query strings

RFC 6750 allowed `?access_token=…`. OAuth 2.1 §5.1: "clients MUST NOT send the access token in a URI query parameter, and resource servers MUST ignore access tokens in a URI query parameter." Query strings end up in access logs, proxy logs, browser history and `Referer` headers ([[01 - HTTP for Identity Engineers]]).

### Protected refresh tokens for public clients

A public client (a mobile app, a single-page app, a CLI) cannot keep a secret, so a stolen refresh token would be usable by anyone. RFC 9700 §2.2.2: "Refresh tokens for public clients MUST be sender-constrained or use refresh token rotation". Rotation makes each refresh token single-use, so a thief and the real client collide and the server can revoke the whole grant ([[05 - Refresh Tokens and Rotation]]). Sender-constraining binds the token to a key ([[04 - Sender-Constrained Tokens - DPoP and mTLS]]). The draft also warns about rotation's cost: a lost response "can leave the client holding only an invalidated refresh token, forcing a new authorization flow" (§4.3.3).

### No `redirect_uri` in the token request

In OAuth 2.0 the client repeats `redirect_uri` when redeeming the code, so the server can check that the code is redeemed by whoever started the flow. PKCE now does that job, so 2.1 drops the parameter (§10.2). For backward compatibility, a server that supports both versions "MUST allow clients to send the redirect_uri parameter in the token request … and MUST enforce the parameter as described in [RFC6749]". In practice this means a client that follows only 2.1 can break against a server that still enforces 2.0 behaviour, which the demo below shows with Hydra.

## What OAuth 2.1 does not do

- **It does not add a version handshake.** "This specification does not define a way for a client or authorization server to signal which version it implements" (§1.8). The server decides per client, typically at registration.
- **It does not make OAuth an authentication protocol.** Sign-in is still OpenID Connect ([[01 - What OIDC Adds to OAuth]]).
- **It does not require sender-constrained access tokens.** RFC 9700 says SHOULD. Profiles such as FAPI 2.0 ([[06 - FAPI 2.0 Overview]]) make it mandatory.
- **It does not absorb PAR, JAR, RAR, resource indicators or step-up.** Those remain separate RFCs, covered in the next chapters.

## Seeing it: probing Hydra against the 2.1 rules

The probe below registers two clients in Hydra v26.2.0 (a confidential web client that is allowed the implicit grant, and a public CLI client with loopback redirect URIs), then runs 21 checks. A tiny login and consent app accepts everything as Asha, and a Go HTTP client plays the browser, following redirects until the browser would leave Hydra. It runs twice: once with Hydra's defaults and once with `oauth2.pkce.enforced: true`.

The full source is in `demos/03-protocols/04-01-oauth21/` (`main.go`, the shared helper `kit.go`, `hydra.yml`, `pkce-enforced.yml`, `run.sh`). The heart of the probe is a table of redirect URIs and a set of token requests:

```go
for _, t := range []struct{ id, label, redirect, client string }{
	{"P6", "exact match", cb, id},
	{"P7", "trailing slash", cb + "/", id},
	{"P8", "extra query parameter", cb + "?next=/admin", id},
	{"P9", "upper-case host", "https://APP.example.com/callback", id},
	{"P10", "different path", "https://app.example.com/callback/../evil", id},
	{"P11", "loopback IP, any port (registered without port)", "http://127.0.0.1:20591/callback", cliID},
	{"P12", "localhost name, different port", "http://localhost:20508/callback", cliID},
} {
	e := url.Values{"redirect_uri": {t.redirect}}
	for k, v := range pk {
		e[k] = v
	}
	row(t.id, t.label, result(authorize(t.client, e)))
}

fmt.Println("-- Token endpoint")
verifier, challenge := pkce()
code := authorize(id, url.Values{"code_challenge": {challenge}, "code_challenge_method": {"S256"}}).Query().Get("code")
tok := call("POST", public+"/oauth2/token", url.Values{
	"grant_type": {"authorization_code"}, "code": {code}, "code_verifier": {verifier}}, id, secret)
row("P13", "token request without redirect_uri (OAuth 2.1 style)", tokenErr(tok))
```

The CLI client is registered with `http://127.0.0.1/callback` (no port) and `http://localhost:20509/callback`. `pkce-enforced.yml` contains only:

```yaml
oauth2:
  pkce:
    enforced: true
```

`run.sh`:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
HYDRA=${ORY_BIN:-../../bin}/hydra
go build -o probe . || exit 1
start() {
  $HYDRA serve all --dev --sqa-opt-out "$@" > hydra.log 2>&1 &
  PID=$!
  until curl -sf http://127.0.0.1:20500/health/ready > /dev/null; do sleep 0.2; done
}
start -c hydra.yml
./probe "default config"
kill $PID; wait $PID 2>/dev/null
echo
start -c hydra.yml -c pkce-enforced.yml
./probe "oauth2.pkce.enforced: true (only the PKCE probes change; the rest is identical)"
kill $PID; wait $PID 2>/dev/null
rm -f probe
```

Output (Ory Hydra v26.2.0 built with SQLite, Go 1.27.4, captured 2026-11-29; two consecutive runs produced identical output):

```text
######## Hydra v26.2.0, default config
discovery code_challenge_methods_supported: ["plain","S256"]
discovery response_types_supported:        ["code","code id_token","id_token","token id_token","token","token id_token code"]
discovery grant_types_supported:           ["authorization_code","implicit","client_credentials","refresh_token","urn:ietf:params:oauth:grant-type:device_code"]
discovery authorization_response_iss_parameter_supported: null
-- PKCE
P1   confidential client, no PKCE                       -> code issued; token exchange: HTTP 200, token_type=bearer
P2   public client, no PKCE                             -> code issued
P3   code_challenge_method=plain                        -> error=invalid_request (Clients must use code_challenge_method=S256, plain is not allowed.)
-- Implicit and password grants
P4   response_type=token (client allows it)             -> access token in URL fragment; iss in response: false
P5   grant_type=password                                -> HTTP 400 invalid_request (Make sure that the various parameters are correct, be aware of case sensitivity and trim your parameters. Make sure that the client you are using has exactly whitelisted the redirect_uri you specified.)
-- Redirect URI matching (registered: https://app.example.com/callback)
P6   exact match                                        -> code issued
P7   trailing slash                                     -> error=invalid_request (The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls.)
P8   extra query parameter                              -> error=invalid_request (The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls.)
P9   upper-case host                                    -> error=invalid_request (The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls.)
P10  different path                                     -> error=invalid_request (The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls.)
P11  loopback IP, any port (registered without port)    -> code issued
P12  localhost name, different port                     -> error=invalid_request (The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls.)
-- Token endpoint
P13  token request without redirect_uri (OAuth 2.1 style) -> HTTP 400 invalid_grant (The 'redirect_uri' from this request does not match the one from the authorize request.)
P14  same, with redirect_uri (OAuth 2.0 style)          -> HTTP 200, token_type=bearer
P15  same code used a second time                       -> HTTP 400 invalid_grant (The authorization code has already been used.)
P16  client secret in the body (client registered for basic) -> HTTP 401 invalid_client (The OAuth 2.0 Client supports client authentication method 'client_secret_basic', but method 'client_secret_post' was requested. You must configure the OAuth 2.0 client's 'token_endpoint_auth_method' value to accept 'client_secret_post'.)
P17  refresh token, first use                           -> HTTP 200, token_type=bearer, new refresh token: true
P18  same refresh token, second use                     -> HTTP 400 invalid_grant (The refresh token was already used.)
P19  the refresh token issued by P17, after P18         -> HTTP 400 invalid_grant (The refresh token is malformed or not valid.)
-- Resource requests
P20  userinfo, token in Authorization header            -> HTTP 200 sub=asha
P21  userinfo, token in query string                    -> HTTP 200 sub=asha

######## Hydra v26.2.0, oauth2.pkce.enforced: true (only the PKCE probes change; the rest is identical)
-- PKCE
P1   confidential client, no PKCE                       -> error=invalid_request (Clients must include a code_challenge when performing the authorize code flow, but it is missing.)
P2   public client, no PKCE                             -> error=invalid_request (Clients must include a code_challenge when performing the authorize code flow, but it is missing.)
P3   code_challenge_method=plain                        -> error=invalid_request (Clients must use code_challenge_method=S256, plain is not allowed.)
```

### Reading the output

- **Discovery overstates PKCE `plain`.** Hydra advertises `["plain","S256"]` but P3 shows it rejects `plain` with "plain is not allowed". The rejection is hard-coded: `fositex/config.go` `GetEnablePKCEPlainChallengeMethod` returns `false`, while `oauth2/handler.go` `discoverOidcConfiguration` lists both methods. A client that picks the first advertised method fails. The behaviour is the 2.1 behaviour; the metadata is not.
- **PKCE is optional by default (P1, P2).** Both the confidential and the public client got a code without PKCE. With `oauth2.pkce.enforced: true` both were refused. Hydra also has `oauth2.pkce.enforced_for_public_clients` for a gentler migration.
- **The implicit grant still works if a client is registered for it (P4).** Discovery lists `token` and `implicit`. Nothing in Hydra's configuration turns it off globally; the control is per client, by never registering `response_types: ["token"]` or `grant_types: ["implicit"]`.
- **The password grant is refused (P5),** with a generic error. Open-source Hydra has no handler for it: the list of grant handlers in `fositex/config.go` (`defaultFactories`) contains no password-grant factory.
- **Redirect matching is exact (P6 to P12).** A trailing slash, an extra query parameter, an upper-case host and a `..` path all fail. A loopback IP literal registered without a port accepts any port (P11); the hostname `localhost` does not get that exception (P12), matching RFC 8252 §8.3, which calls `localhost` "NOT RECOMMENDED" for loopback redirects.
- **The 2.1-style token request fails (P13).** The authorization request contained `redirect_uri`, so Hydra enforces it at the token endpoint, which is exactly the backward-compatible behaviour the draft requires of a server that still serves OAuth 2.0 clients. A client library that follows only the 2.1 text would break here. Send `redirect_uri` in the token request whenever you sent it in the authorization request.
- **Codes are single-use (P15),** and the reuse also revokes the tokens issued from that code (an earlier run of this probe failed its refresh tests for exactly that reason, until they were given a fresh code).
- **Client authentication is per client (P16).** A client registered for `client_secret_basic` cannot switch to `client_secret_post`. Hydra supports body credentials when the client is registered with `token_endpoint_auth_method: client_secret_post`, which satisfies the 2.1 rule for servers.
- **Refresh tokens rotate (P17 to P19).** The first refresh returned a new refresh token. Reusing the old one failed, and it also killed the new one: that is reuse detection revoking the whole grant ([[05 - Refresh Tokens and Rotation]]).
- **Tokens in the query string are accepted (P21).** Hydra's userinfo endpoint read `?access_token=`. The fosite function `AccessTokenFromRequest` (`fosite/introspect.go`) falls back to the form and query parameter `access_token` when there is no `Authorization` header. OAuth 2.1 says resource servers "MUST ignore" such tokens. Your own APIs should never do this, and clients should never send it.
- **No `iss` in the authorization response (P4 and discovery).** Hydra does not implement [RFC 9207](https://www.rfc-editor.org/rfc/rfc9207), the authorization response `iss` parameter that RFC 9700 §2.1 recommends against mix-up attacks when a client talks to several authorization servers. OAuth 2.1 does not require it; FAPI 2.0 does ([[06 - FAPI 2.0 Overview]]).

## What each party must do under 2.1

| Party | Must |
|---|---|
| Authorization server | Enforce PKCE with S256; compare redirect URIs exactly (port-flexible only for loopback IPs); not issue tokens from the authorization endpoint; not offer the password grant; rotate or sender-constrain public clients' refresh tokens; accept the token request with or without `redirect_uri` according to each client's version |
| Client | Generate a fresh `code_verifier` per authorization request and send `S256`; register complete redirect URIs; use the authorization code flow only; send access tokens in the `Authorization` header (or the form body); expect refresh token rotation |
| Resource server | Accept tokens only from the `Authorization` header or form body; ignore query-string tokens; validate audience and lifetime as before ([[10 - Calling APIs with Access Tokens]]) |

## How it looks in Ory

| 2.1 rule | Hydra v26.2.0 behaviour | What to configure |
|---|---|---|
| PKCE required | Optional by default | `oauth2.pkce.enforced: true` (or `enforced_for_public_clients: true` during migration) |
| No `plain` | Rejected always (`fositex/config.go`) though discovery lists it | Nothing; ignore the metadata |
| Exact redirect matching | Exact, loopback-IP port flexible (`fosite/authorize_helper.go` `isMatchingRedirectURI`, `isMatchingAsLoopback`) | Register complete URIs |
| No implicit grant | Allowed per client | Never register `token` response types or the `implicit` grant |
| No password grant | Not available in open source | Nothing |
| No query-string tokens | Hydra's own userinfo accepts them | Put your APIs behind a validator that reads only the header |
| Refresh rotation | Always rotates, reuse revokes the grant | Optional `oauth2.grant.refresh_token.rotation_grace_period` (default `0s`, maximum 5 minutes without a reuse count) for flaky networks |
| No `redirect_uri` at token endpoint | Enforced if it was in the authorization request | Clients keep sending it |
| Client secret in the body | Supported per client | `token_endpoint_auth_method: client_secret_post` |

Hydra also accepts a missing `redirect_uri` in the authorization request when the client has exactly one registered redirect URI (`MatchRedirectURIWithClientRedirectURIs` in `fosite/authorize_helper.go`). OpenID Connect requests always need it, and fosite enforces that.

> [!tip] A 2.1-leaning Hydra baseline
> `oauth2.pkce.enforced: true`; clients registered with `response_types: ["code"]` and `grant_types` limited to `authorization_code`, `refresh_token` (and `client_credentials` for machines); public clients only with `token_endpoint_auth_method: none` plus PKCE; resource servers that read tokens from the header only. [[02 - Clients, Redirect URIs, Scopes and Lifetimes]] covers the client settings in detail.

## Failure modes

| Symptom | Likely cause |
|---|---|
| `invalid_request` "Clients must include a code_challenge" after an upgrade | PKCE enforcement switched on before every client sends PKCE |
| `invalid_request` "plain is not allowed" | Client library chose `plain`, possibly from discovery metadata that lists it |
| `invalid_grant` "redirect_uri … does not match the one from the authorize request" | Client dropped `redirect_uri` from the token request (2.1 style) while the server enforces 2.0 behaviour |
| Redirect URI errors after moving a site behind a proxy | Registered URI and actual URI differ by scheme, host case, port or trailing slash |
| CLI login fails only on some machines | Redirect registered with `localhost` or a fixed port instead of `http://127.0.0.1/...` |
| Users logged out after a mobile network glitch | Refresh token rotation with no grace period; the new refresh token was lost in transit |
| Access tokens appear in proxy or CDN logs | A client sends `?access_token=` and something accepts it |

## Debugging

- **Read the hint, not the description.** Hydra's errors start with the generic RFC 6749 sentence; the useful part is `error_hint` (in the redirect to the error page) or the second sentence of `error_description` (at the token endpoint). The probe's `hint` helper strips the generic part.
- **Compare redirect URIs byte by byte.** Print the registered list (`GET /admin/clients/{id}`) next to the URI in the failing request. Look for trailing slashes, `http` versus `https`, upper-case letters and default ports (`:443`).
- **Check what PKCE parameters were sent.** Hydra stores `code_challenge` and `code_challenge_method` with the code. An `invalid_grant` "code verifier must be at least 43 characters" means the client sent something that is not a proper verifier.
- **Look for implicit-grant clients.** List clients and search for `token` in `response_types`. Each one is a migration task.
- **Search logs for `access_token=`.** Any hit is a token that has already leaked.

## When to use which rule

| Situation | Decision |
|---|---|
| New authorization server or new client | Apply every 2.1 rule from the start |
| Existing server with mixed clients | Enforce PKCE for public clients first, then all clients; migrate per client as §1.8 allows |
| Single-page app still on the implicit grant | Move to code + PKCE behind a BFF ([[10 - Tokens vs Sessions]]) |
| Legacy app using the password grant | Move to code + PKCE with the system browser; for machine access use client credentials ([[11 - Legacy Grants - Implicit and Password]]) |
| Need to cite a requirement in an audit | Cite RFC 9700 and RFC 7636; mention 2.1 as the consolidated draft |
| High-value API (payments, health data) | 2.1 is the floor; add PAR, sender-constrained tokens and the rest of FAPI 2.0 ([[06 - FAPI 2.0 Overview]]) |

## Key takeaways

- OAuth 2.1 is a consolidation of OAuth 2.0 plus a decade of fixes, not a new protocol. On 2026-11-29 it is still an Internet-Draft (revision 17).
- The rules: PKCE with S256 for every authorization code, exact redirect matching, no implicit grant, no password grant, no tokens in query strings, protected refresh tokens for public clients.
- Most of these rules are already normative in RFC 9700; cite that when precision matters.
- Two changes can break old clients or old servers: `plain` PKCE is gone, and `redirect_uri` leaves the token request.
- Hydra v26.2.0 enforces exact redirect matching, single-use codes, refresh rotation and S256-only PKCE; PKCE enforcement and the absence of implicit clients are your configuration; its userinfo endpoint still accepts query-string tokens and its discovery still lists `plain`.

## Common misconceptions

- **"OAuth 2.1 is a published standard."** It is a working group draft. RFC 9700 is the published document behind most of its rules.
- **"PKCE is only for mobile apps."** Code injection affects every client type; 2.1 requires PKCE for confidential clients too, with one narrow exception.
- **"Exact matching breaks CLIs."** The loopback exception allows any port on `127.0.0.1` and `[::1]`.
- **"Dropping `redirect_uri` from the token request is safe everywhere."** Only against servers that apply 2.1 to that client. Hydra rejects it if the authorization request had one.
- **"If discovery lists a method, the server accepts it."** Hydra lists `plain` and rejects it.

## Self-check questions

1. Which six documents does OAuth 2.1 consolidate, and which of them is a Best Current Practice?
2. Why does the draft say the authorization server should prefer enforcing PKCE over trusting the client's use of `nonce`?
3. What exactly is the loopback exception to exact redirect URI matching, and why does `localhost` not get it in Hydra?
4. In the demo, why did P13 fail, and what does the draft say a server supporting both versions must do?
5. Why is the implicit grant incompatible with sender-constrained tokens?
6. Which two Hydra behaviours in the demo do not match the 2.1 rules even though the server is otherwise well behaved?

> [!success]- Answers
> 1. RFC 6749, RFC 6750, RFC 7636, RFC 8252, RFC 9700 and RFC 10017. RFC 9700 (OAuth 2.0 Security BCP) and RFC 10017 (browser-based apps) are Best Current Practice documents.
> 2. With `nonce`, an injected code is still redeemed and tokens are issued; the client only notices later when it validates the ID token. With PKCE, the server refuses to issue tokens at all because the verifier does not match, and the server can see that the protection is in place.
> 3. For loopback IP redirect URIs (`http://127.0.0.1/...`, `http://[::1]/...`) the port may differ from the registered one; everything else must match exactly. Hydra applies the exception only when the host parses as a loopback IP (`net.ParseIP(host).IsLoopback()`), following RFC 8252 §8.3, which recommends the IP literal over `localhost`.
> 4. The authorization request included `redirect_uri`, so Hydra required the same value at the token endpoint. Draft §10.2: a server supporting both versions "MUST allow clients to send the redirect_uri parameter in the token request … and MUST enforce the parameter as described in [RFC6749]".
> 5. The token is delivered in the redirect URL fragment to whatever is at the redirect URI. There is no token request in which the client could prove possession of a key, so there is no standardised point at which to bind the token (RFC 9700 §2.1.2).
> 6. Its discovery document advertises PKCE `plain` although it rejects it, and its userinfo endpoint accepts an access token in the query string. (PKCE being optional and implicit clients being allowed are configuration, not mismatches.)

## Exercises

1. Run the probe with `oauth2.pkce.enforced_for_public_clients: true` instead of `enforced: true`. Predict P1 and P2 first.
2. Add a probe that sends `code_verifier` at the token endpoint for a code issued without `code_challenge`. Which RFC 9700 section does Hydra's answer implement? (Hint: PKCE downgrade, §4.8.2; look at `fosite/handler/pkce/handler.go`.)
3. Register a client with `redirect_uris: ["http://[::1]/callback"]` and test ports. Does the IPv6 loopback behave like IPv4?
4. Write a ten-line Go middleware for your API that rejects any request carrying `access_token` in the query string with `400`, and log the client ID so you can find the offender.
5. Audit a real authorization server you use (the homelab's future Hydra, or a test tenant of a SaaS provider) against the rules table and write down each gap.

## What changed in your mental model?

Before: OAuth 2.0 is RFC 6749, and "secure OAuth" is a vague set of best practices. After: modern OAuth is RFC 6749 minus the implicit and password grants, plus PKCE everywhere, exact redirect matching, header-only bearer tokens and protected refresh tokens, and OAuth 2.1 is the draft that writes this down in one place. Compliance is checked behaviour by behaviour, not claimed by version number, and a well-built server like Hydra can still differ from the draft in small ways that a probe finds in minutes.

## Can you explain this to a teammate?

A teammate says "our identity provider supports OAuth 2.1, so we're fine". Explain in two minutes what that claim can and cannot mean today, which three probes from this chapter you would run against it first, and why you would still read RFC 9700.

## Red-team this design

> A company's authorization server registers redirect URIs as prefixes (`https://app.example.com/` matches anything under it). Its single-page app uses the implicit grant because "PKCE is for mobile". The CLI uses the password grant so users do not have to open a browser. Refresh tokens issued to the mobile app never expire and are not rotated. APIs accept `?access_token=` so that download links work.

What can go wrong?

> [!success]- Discussion
> - **Prefix redirect matching:** any open redirect or user-controlled page under `app.example.com` receives codes and tokens (RFC 9700 §4.1). Register complete URIs.
> - **Implicit grant in the SPA:** tokens in URL fragments leak through history and can be injected; they cannot be sender-constrained. Use code + PKCE, ideally behind a BFF.
> - **"PKCE is for mobile":** wrong; every client needs it against code injection.
> - **Password grant in the CLI:** the CLI handles passwords, MFA is impossible, users are trained to type passwords into non-browser prompts. Use the device flow or a loopback redirect with PKCE ([[07 - OAuth for Native Apps and CLIs]]).
> - **Unrotated, non-expiring mobile refresh tokens:** a stolen token works forever. Rotate (with reuse detection) or sender-constrain, and expire inactive tokens.
> - **Query-string tokens for downloads:** every link leaks a token into logs and `Referer`. Use short-lived, single-purpose signed URLs issued by the API instead.

## Common interview and system-design question

*"What is OAuth 2.1 and should we adopt it?"* A strong answer says it is an IETF draft (revision 17 at the time of writing) consolidating RFC 6749 with PKCE, the native-apps and browser-apps guidance, bearer-token usage and the security BCP; lists the concrete rules (PKCE with S256 everywhere, exact redirect matching, no implicit or password grant, no query-string tokens, rotated or sender-constrained refresh tokens for public clients, no `redirect_uri` in the token request); notes that most rules are already normative in RFC 9700; and proposes adoption per client with a probe-driven audit rather than a version switch. Strong candidates mention the backward-compatibility trap at the token endpoint and that 2.1 still leaves sender-constraining, PAR and audience as separate decisions.

## What to build next

Do exercise 2, then read [[02 - PAR, JAR and RAR]]: the next weakness after the 2.1 rules is that the whole authorization request still travels, unprotected, through the browser.

**Next:** [[02 - PAR, JAR and RAR]]
