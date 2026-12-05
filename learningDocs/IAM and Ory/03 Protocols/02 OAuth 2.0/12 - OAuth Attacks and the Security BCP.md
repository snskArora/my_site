#iam-ory #protocols #hydra

# OAuth attacks and the Security BCP

> [!abstract] What you will learn
> - The attacker model of the IETF's OAuth 2.0 Security Best Current Practice (RFC 9700): web attackers, network attackers, and attackers who can read authorization requests, authorization responses or access tokens.
> - The attacks that matter in practice, each with its mechanism, its defence and who must implement it: redirect URI manipulation, code interception, authorization code and access token injection, CSRF on the callback, mix-up, PKCE downgrade, code replay, open redirectors, token leakage and replay at resource servers, audience and issuer failures, key confusion, and client impersonation of a user.
> - Which of these the authorization server stops, which only the client can stop, and which only the resource server can stop.
> - Eight probes against Ory Hydra v26.2.0 and a toy client, captured: what Hydra rejects, what it allows by default, and the configuration that closes the gaps.
> - A hardening checklist for a Hydra deployment and its clients, mapped to RFC 9700 sections.

## The problem

Every chapter in this sub-module has included an attack or two. This chapter collects them, because in a real review you will not be asked "is our PKCE correct?" but "is our OAuth deployment secure?", and the answer depends on a dozen controls spread across three parties.

OAuth 2.0 (RFC 6749, 2012) came with a threat model (RFC 6819, 2013). A decade of deployments, formal analysis and real incidents then showed attacks the original documents did not anticipate. The IETF collected the lessons in **RFC 9700, "Best Current Practice for OAuth 2.0 Security"** (BCP 240, January 2025). It updates RFC 6749, RFC 6750 and RFC 6819, and it is the document a security reviewer will hold you to. Its introduction describes the shift: OAuth is used "in environments with higher security requirements than considered initially" and "in much more dynamic setups than originally anticipated", in which a client talks to many authorization servers it learns about at runtime ([RFC 9700 §1](https://www.rfc-editor.org/rfc/rfc9700#section-1)).

## The attacker model

RFC 9700 §3 makes the attacker explicit:

| Attacker | Can | Example |
|---|---|---|
| (A1) Web attacker | Run websites, servers, browsers, her own OAuth clients and even her own authorization servers; lure users to any URL | Mallory with a domain and a registered client |
| (A2) Network attacker | Additionally eavesdrop on, change and block network traffic not protected by TLS | A hostile Wi-Fi network |
| (A3) Reads the authorization response | Sees codes or tokens in responses but cannot change them | Open redirectors, mix-up, leaked URLs in history or logs, apps registering the same URI on mobile |
| (A4) Reads the authorization request | Sees the request, including `state` and `code_challenge` | The same leaks, on the way in |
| (A5) Obtains an access token | Holds a token issued by the authorization server | A compromised or counterfeit resource server |

The model is a minimum: "Implementers MUST take into account all possible types of attackers in the environment of their OAuth implementations" ([RFC 9700 §3](https://www.rfc-editor.org/rfc/rfc9700#section-3)). Keep it in mind for every defence below: PKCE, for instance, is designed to hold even against (A3) and (A4).

## Who defends what

```mermaid
flowchart LR
    subgraph AS["Authorization server (Hydra)"]
        A1["Exact redirect URI matching"]
        A2["PKCE enforcement and downgrade check"]
        A3["Single-use codes, revoke on replay"]
        A4["No open redirects, 303 not 307"]
        A5["Refresh token rotation and reuse detection"]
        A6["Audience-restricted tokens"]
    end
    subgraph CL["Client"]
        C1["PKCE S256 per transaction"]
        C2["state or PKCE bound to the browser"]
        C3["Issuer check or distinct redirect URIs (mix-up)"]
        C4["No open redirector on callback host"]
        C5["Token storage, no tokens in URLs"]
    end
    subgraph RS["Resource server"]
        R1["iss, aud, exp, signature with pinned algorithms"]
        R2["Scope and object-level checks"]
        R3["Distinguish user tokens from client tokens"]
    end
```

The authorization server can enforce its column for every client at once. The client and resource server columns must be implemented correctly in every client and every API, which is why most real vulnerabilities live there.

## The attacks

### Redirect URI manipulation

**Mechanism.** If the authorization server accepts a `redirect_uri` that is not exactly what the client registered (a pattern, a prefix, a different path), Mallory crafts an authorization request whose redirect points somewhere she can read, and the code or token is delivered to her (RFC 9700 §4.1). With the implicit grant she gets the access token directly; RFC 9700 §4.1.2 shows how browsers reattaching fragments through an open redirector defeat even narrow patterns ([[11 - Legacy Grants - Implicit and Password]]).

**Defence.** Authorization servers "MUST utilize exact string matching except for port numbers in localhost redirection URIs of native apps" ([RFC 9700 §2.1](https://www.rfc-editor.org/rfc/rfc9700#section-2.1); details in §4.1.3, which cites RFC 3986 §6.2.1, "Simple String Comparison"). Loopback redirects for native apps are the one exception: the port may vary ([RFC 8252 §7.3](https://www.rfc-editor.org/rfc/rfc8252#section-7.3)). The server must also never redirect to an unverified URI on error: RFC 6749 §4.1.2.1 says it "MUST NOT automatically redirect the user agent" for an invalid `client_id` and `redirect_uri` combination (RFC 9700 §4.11.2).

### Code interception and injection

**Interception.** A malicious app on the same phone registers the same custom URI scheme, or a log or proxy records the callback URL (A3). It now holds Asha's code. If the client is public, the code alone is enough to get tokens.

**Injection.** Mallory obtains a code for Asha's account (by interception), starts her own login at the honest client, and swaps her code for Asha's in the callback. The client redeems it and Mallory's session at the client is now logged in to Asha's account (RFC 9700 §4.5). The reverse direction, injecting *Mallory's* code into *Asha's* browser, is login CSRF (below).

**Defence: PKCE.** The client creates a random `code_verifier` per transaction, sends its SHA-256 hash (`code_challenge`, method `S256`) in the authorization request, and the verifier at the token endpoint. "When the attacker attempts to inject an authorization code, the check of the code_verifier fails", and PKCE "ensures that an attacker cannot redeem a stolen authorization code at the token endpoint … without knowledge of the code_verifier" ([RFC 9700 §4.5.3.1](https://www.rfc-editor.org/rfc/rfc9700#section-4.5.3.1)). Public clients MUST use it; confidential clients are RECOMMENDED to; authorization servers MUST support it, MUST enforce it when a challenge was sent, and should advertise it in metadata (RFC 9700 §2.1.1). Only `S256` hides the verifier from (A4). [[03 - Authorization Code Flow with PKCE]] has the mechanics.

### PKCE downgrade

**Mechanism.** Mallory strips `code_challenge` from Asha's authorization request. If the server then accepts a token request that carries a `code_verifier` for a code that was issued without a challenge, the client believes it is protected while the code is not bound to anything (RFC 9700 §4.8).

**Defence.** "[T]he authorization server MUST ensure that if there was no code_challenge in the authorization request, a request to the token endpoint containing a code_verifier is rejected" ([RFC 9700 §4.8.2](https://www.rfc-editor.org/rfc/rfc9700#section-4.8.2)). Servers that require PKCE get this for free.

### Code replay

**Mechanism.** A code leaks after the client redeemed it, or before (via `Referer`, history, logs).

**Defence.** Codes are single-use. RFC 6749 §4.1.2 requires invalidation after first use and recommends that "when an attempt is made to redeem a code twice, the authorization server SHOULD revoke all tokens issued previously based on that code" (quoted in [RFC 9700 §4.2.4](https://www.rfc-editor.org/rfc/rfc9700#section-4.2.4)). That turns a race into a detected incident.

### CSRF on the callback (login CSRF)

**Mechanism.** Mallory completes an authorization with *her* account at the honest client, stops before her browser reaches the callback, and makes Asha's browser visit `https://app.example.com/callback?code=MALLORY_CODE`. A client that accepts any callback logs Asha's browser in as Mallory; Asha then uploads documents or saves a card into Mallory's account (RFC 9700 §4.7; [[06 - CSRF]]).

**Defence.** The client must tie the callback to the browser that started the flow. "Clients MUST prevent Cross-Site Request Forgery (CSRF)" with one of: PKCE (if the server is known to support it), the OpenID Connect `nonce`, or "one-time use CSRF tokens carried in the state parameter that are securely bound to the user agent" ([RFC 9700 §2.1](https://www.rfc-editor.org/rfc/rfc9700#section-2.1)). PKCE is the strongest of the three, because it holds even if Mallory can read the response (§4.7.1). [[05 - state, nonce and PKCE - Who Protects Against What]] compares them.

### Mix-up

**Mechanism.** A client that works with several authorization servers (say "log in with GitHub" and "log in with Mallory's IdP") uses the same redirect URI for all of them. Asha picks Mallory's IdP; Mallory's server redirects her browser to the *honest* server's authorization endpoint with the client's honest `client_id`. Asha authorizes there, the honest server sends a code to the shared callback, and the client, still believing it is talking to Mallory's server, redeems the code at **Mallory's** token endpoint. Mallory now holds a valid honest code ([RFC 9700 §4.4.1](https://www.rfc-editor.org/rfc/rfc9700#section-4.4.1)).

**Defence.** Only relevant to clients that talk to more than one authorization server, and then REQUIRED (§2.1). The client records which issuer it sent each request to and checks the response against it: preferably through the `iss` authorization response parameter of RFC 9207 ("OAuth 2.0 Authorization Server Issuer Identification", March 2022), or the `iss` claim of an ID token returned in the response; otherwise by using a distinct redirect URI per issuer (RFC 9700 §4.4.2). RFC 9700 notes that "just storing the authorization server URL is not sufficient", because an attacker can claim an honest authorization endpoint with her own token endpoint.

### Open redirectors

**On the client.** A client endpoint like `/go?to=` that redirects anywhere lets an attacker launder authorization responses (with fragment reattachment) and phish under the client's name. "Clients and authorization servers MUST NOT expose URLs that forward the user's browser to arbitrary URIs obtained from a query parameter" ([RFC 9700 §2.1](https://www.rfc-editor.org/rfc/rfc9700#section-2.1); [[08 - Open Redirects, Fixation, Hijacking and Replay]]).

**On the authorization server.** An attacker who can register a client (for example through open dynamic registration) can use the server's trusted URL as a redirector: an authorization request with an invalid scope makes the server redirect to the attacker's registered URI with an error. RFC 9700 §4.11.2 says the server "MUST always authenticate the user first … before redirecting the user" (except for silent authentication) and "SHOULD only automatically redirect the user agent if it trusts the redirection URI".

### Credential leakage: `Referer`, history, 307, proxies

- **`Referer` and history:** a callback page that loads third-party resources leaks the URL, code and `state` in `Referer`; history keeps callback URLs. Use the code flow, short-lived single-use codes, `Referrer-Policy`, and no third-party content on callback and authorization pages (RFC 9700 §4.2, §4.3).
- **307 redirect:** if the authorization server redirects a `POST` that carried the user's password with HTTP 307, the browser re-posts the password to the client. Servers "MUST NOT use the HTTP 307 status code" for such redirects and "SHOULD use HTTP status code 303" ([RFC 9700 §4.12](https://www.rfc-editor.org/rfc/rfc9700#section-4.12); demonstrated in [[01 - HTTP for Identity Engineers]]).
- **TLS-terminating proxies:** "A reverse proxy MUST therefore sanitize any inbound requests to ensure the authenticity and integrity of all header values relevant for the security of the application servers" (§4.13), for example `X-Forwarded-For` or client-certificate headers.

### Token leakage and replay at resource servers

**Mechanism.** A counterfeit resource server, a compromised API or its logs (A5) collect access tokens and replay them elsewhere (RFC 9700 §4.9, §4.10).

**Defences.** Audience-restricted tokens that every resource server checks (§4.10.2, [[10 - Calling APIs with Access Tokens]]); sender-constrained tokens with mTLS (RFC 8705) or DPoP (RFC 9449) so that a token without its key is useless (§4.10.1, [[04 - Sender-Constrained Tokens - DPoP and mTLS]]); resource servers that "treat access tokens like other sensitive secrets and not store or transfer them in plaintext" (§4.9.3); short lifetimes.

### Token substitution: access token injection

**Mechanism.** A client that receives an access token in the front channel, or that accepts tokens from its own front end, cannot tell which client the token was issued to. Mallory feeds it a token issued to her own app for Asha's account (RFC 9700 §4.6, RFC 6749 §10.16). Captured in [[11 - Legacy Grants - Implicit and Password]].

**Defence.** Do not receive access tokens in the authorization response (use the code flow), and never treat an access token as proof of login: use an OpenID Connect ID token whose `aud` is your client ID, or check the token's `client_id` by introspection.

### Audience and issuer failures, key confusion

These are resource-server and client failures with JWTs, covered with demos in Module 02:

- **Missing `aud` check:** a token for one API, or an ID token, is accepted by another ([[13 - JWT Validation and Attacks]], [[10 - Calling APIs with Access Tokens]]).
- **Missing or loose `iss` check:** tokens from a different issuer whose keys the validator also trusts, or an issuer string compared by prefix. RFC 9068 §4 requires exact matching.
- **Key confusion and `alg` tricks:** `alg: none`, RS256 public key used as an HS256 secret, attacker-supplied `jku`/`x5u`/`kid` ([[12 - JWT Algorithms, Keys and JWKS]], [[13 - JWT Validation and Attacks]]). Pin the algorithms per key and take keys only from the issuer's configured JWKS.

### Client impersonating a resource owner

**Mechanism.** With client credentials, the token's subject is the *client*. If a client can choose its own `client_id`, and a resource server treats `sub` as a user identifier without asking how the token was obtained, a client named `asha` gets Asha's data ([RFC 9700 §4.15](https://www.rfc-editor.org/rfc/rfc9700#section-4.15)).

**Defence.** Authorization servers "SHOULD NOT allow clients to influence their client_id or any other claim that could cause confusion with a genuine resource owner" (RFC 9700 §2.6), and resource servers must distinguish user tokens from client tokens.

### Refresh token theft, clickjacking, in-browser messaging

- **Refresh tokens** for public clients "MUST be sender-constrained or use refresh token rotation" with reuse detection (RFC 9700 §2.2.2, §4.14.2; [[05 - Refresh Tokens and Rotation]]).
- **Clickjacking:** "Authorization servers MUST prevent clickjacking attacks" on the authorization endpoint and on login, consent, device and error pages, with `X-Frame-Options` and CSP `frame-ancestors` (RFC 9700 §4.16; [[07 - XSS, Clickjacking and CSP]]).
- **postMessage flows:** both sender and receiver origins must be checked exactly (RFC 9700 §4.17).

## Seeing it: probing Hydra and a toy client

The demo in `demos/03-protocols/02-12-oauth-attacks/` runs Ory Hydra v26.2.0 in memory, the login and consent UI from [[07 - Device Authorization Flow]] in form mode (users `asha` and `mallory`), and `client/main.go`, a confidential client (`web`) whose callback protection is selected at start-up: `none`, `state` or `pkce`. Clients registered by `run.sh`:

| Client | Type | Redirect URI |
|---|---|---|
| `web` | Confidential (`client_secret_basic`) | `http://127.0.0.1:20353/callback` |
| `spa` | Public | `http://127.0.0.1:20353/spa-callback` |
| `cli` | Public | `http://127.0.0.1/callback` (loopback, no port) |
| `asha` | Confidential, client credentials only | none |

A bash function `browse user url jar` plays a browser: it follows redirects, fills in the login and consent forms as the given user, and stops when Hydra redirects to a client callback, printing that URL without visiting it, which is exactly the position an attacker who intercepts or withholds a callback is in.

The callback logic of the toy client, the part each mode changes:

```go
	if p.mode == "state" && r.URL.Query().Get("state") != p.state {
		logger.Printf("[%s] callback rejected: state does not match this browser's login", p.mode)
		http.Error(w, "state mismatch", http.StatusBadRequest)
		return
	}
	form := url.Values{"grant_type": {"authorization_code"}, "code": {r.URL.Query().Get("code")}, "redirect_uri": {self + "/callback"}}
	if p.mode == "pkce" {
		form.Set("code_verifier", p.verifier)
	}
```

> [!warning] Toy code
> The `none` mode is deliberately vulnerable, the client keeps sessions in memory, and everything runs over plain HTTP on `127.0.0.1`. The attacks run only against these local servers.

Output (Ory Hydra v26.2.0, Go 1.27.4, curl 8.14.1, captured 2026-11-29; two consecutive runs produced identical output apart from token prefixes):

```text
Version:    v26.2.0
== 1. Discovery: what Hydra advertises
{"code_challenge_methods_supported":["plain","S256"],"authorization_response_iss_parameter_supported":null}
== 2. Redirect URI manipulation (registered: http://127.0.0.1:20353/callback)
  http://127.0.0.1:20353/callback      -> 302 http://127.0.0.1:20352/login
  http://127.0.0.1:20353/callback/     -> 302 http://127.0.0.1:20350/oauth2/fallbacks/error (error=invalid_request)
  http://127.0.0.1:20353/callback/../evil -> 302 http://127.0.0.1:20350/oauth2/fallbacks/error (error=invalid_request)
  http://127.0.0.1:20353/callbackx     -> 302 http://127.0.0.1:20350/oauth2/fallbacks/error (error=invalid_request)
  http://127.0.0.1:20353/callback?next=x -> 302 http://127.0.0.1:20350/oauth2/fallbacks/error (error=invalid_request)
  http://127.0.0.1:20354/callback      -> 302 http://127.0.0.1:20352/login
  http://localhost:20353/callback      -> 302 http://127.0.0.1:20350/oauth2/fallbacks/error (error=invalid_request)
  HTTP://127.0.0.1:20353/callback      -> 302 http://127.0.0.1:20352/login
  loopback client (registered: http://127.0.0.1/callback):
  http://127.0.0.1:20354/callback      -> 302 http://127.0.0.1:20352/login
  http://localhost:20354/callback      -> 302 http://127.0.0.1:20350/oauth2/fallbacks/error (error=invalid_request)
  valid redirect, invalid scope, nobody logged in:
  -> 303 http://127.0.0.1:20353/callback?error=invalid_scope
== 3. The authorization response: which parameters come back?
  http://127.0.0.1:20353/spa-callback?code=...&scope=reports%3Aread&state=state-0123456789
== 4. PKCE
  method=plain (advertised in step 1): error=invalid_request hint=se malformed. Clients must use code_challenge_method=S256, plain is not allowed.
  correct verifier:                 {"access_token":"ory_at_eFDoS...","error":null}
  wrong verifier:                   {"error":"invalid_grant","error_description":"nt. The PKCE code challenge did not match the code verifier."}
  no challenge, Mallory redeems an intercepted code with only client_id=spa:
                                    {"access_token":"ory_at_eN4fc...","error":null}
  downgrade (no challenge, verifier sent): {"error":"invalid_grant","hint":"ed to another client. Unable to find initial PKCE data tied to this request"}
== 5. Authorization code replay
  first redemption:  access token ory_at_Beylb...  introspection {"active":true,"sub":"asha"}
  second redemption: {"error":"invalid_grant","hint":"ssued to another client. The authorization code has already been used."}
  first token now:   introspection {"active":false,"sub":null}
  the same without PKCE: first redemption ory_at_JE2dI..., second: {"error":"invalid_grant","hint":" The authorization code has already been used."}
  first token now:   introspection {"active":false,"sub":null}
== 6. Login CSRF: Mallory injects her own code into Asha's browser at http://127.0.0.1:20353/callback
  client mode none : Asha opens Mallory link -> logged in as mallory
  client mode state: Asha opens Mallory link -> state mismatch
  client mode pkce : Asha opens Mallory link -> login failed
== 7. A client registered with client_id "asha" uses client credentials
  client credentials token: {"sub":"asha","client_id":"asha","token_use":"access_token"}
  Asha's own token (step 5): {"sub":"asha","client_id":"spa","token_use":"access_token"}
== 8. Hydra restarted with oauth2.pkce.enforced_for_public_clients: true
  public client without challenge:       error=invalid_request hint=ude a code_challenge when performing the authorize code flow, but it is missing.
  confidential client without challenge: http://127.0.0.1:20353/callback?code=...&scope=reports%3Aread&state=state-0123456789

== client log (step 6)
[client] listening on http://127.0.0.1:20353, mode none
[client] [none] browser session now logged in as mallory
[client] listening on http://127.0.0.1:20353, mode state
[client] [state] callback rejected: state does not match this browser's login
[client] listening on http://127.0.0.1:20353, mode pkce
[client] [pkce] code exchange failed: invalid_grant: ...another client. The PKCE code verifier must be at least 43 characters.
```

### Reading the output

- **Step 1:** Hydra advertises `plain` and `S256` for PKCE, and does not advertise RFC 9207's `iss` response parameter.
- **Step 2, redirect URIs:** a trailing slash, a `..` path, an extra character, an added query and `localhost` instead of `127.0.0.1` were all refused, and the refusal went to **Hydra's own error page**, not to the requested URI, so Hydra is not an open redirector for bad redirect URIs. Two variants passed: another port and an upper-case scheme. Both pass because the registered URI is a loopback address: fosite applies RFC 8252's loopback rule to any registered `http://127.0.0.1` or `[::1]` URI, requiring the requested scheme to be `http` (after parsing, so case-insensitively) and comparing host, path and query but not port (`fosite/authorize_helper.go`, `isMatchingAsLoopback`). For non-loopback URIs the comparison is an exact string match (`isMatchingRedirectURI`, `b == uri`). Production web clients do not use loopback URIs, so this matters only for native apps, where it is intended.
- **Step 2, invalid scope:** with a valid client and redirect URI, Hydra redirected the error to the client's registered URI immediately (303), before anyone logged in. RFC 9700 §4.11.2 asks servers to authenticate the user first. The risk exists only if an attacker can register clients; Hydra's dynamic client registration is off by default (`oidc.dynamic_client_registration.enabled: false`) and assigns random client IDs when enabled (`client/handler.go`, "We do not allow to set the client ID for dynamic clients").
- **Step 3:** the authorization response carries `code`, `scope` and `state`, and no `iss`. A client that uses Hydra alongside other authorization servers must defend against mix-up with distinct redirect URIs per issuer, or with OpenID Connect's ID token `iss`.
- **Step 4, PKCE:** `plain` is refused ("plain is not allowed"), although discovery advertises it; Hydra hard-codes `GetEnablePKCEPlainChallengeMethod` to `false` (`fositex/config.go`). A wrong verifier is refused. The downgrade (verifier without challenge) is refused, as RFC 9700 §4.8.2 requires. But a **public client without PKCE** was accepted by default, and an intercepted code was redeemed with nothing but `client_id=spa`: this is the code interception attack, working.
- **Step 5:** a replayed code is refused with "already been used", and the tokens from the first redemption are revoked, with or without PKCE, as RFC 6749 recommends.
- **Step 6:** the client without protection logged Asha's browser in as **Mallory**. With `state`, the callback was rejected before the code was used. With PKCE, the client had no verifier for this browser, so Hydra refused the exchange. Both defences work; RFC 9700 prefers PKCE because it also holds when Mallory can read the response.
- **Step 7:** a client registered by an administrator as `asha` got a client-credentials token with `sub: "asha"`, the same `sub` as Asha's real token. Only `client_id` tells them apart. A resource server that authorizes on `sub` alone is open to RFC 9700 §4.15.
- **Step 8:** with `oauth2.pkce.enforced_for_public_clients: true`, the public client without a challenge is refused (after login, at code issuance). The confidential client is still allowed to skip PKCE; `oauth2.pkce.enforced: true` would require it for every client, as RFC 9700 recommends.

## How it looks in Ory

### Hydra v26.2.0 against RFC 9700

| RFC 9700 requirement | Hydra v26.2.0 | Evidence |
|---|---|---|
| Exact redirect URI matching; loopback port exception (§2.1, §4.1.3) | Yes; loopback rule applied to any registered loopback URI | Step 2; `fosite/authorize_helper.go` |
| No redirect to unverified URIs on error (§4.11.2) | Yes, errors go to `urls.error` or the fallback page | Step 2 |
| Authenticate before redirecting errors to a registered URI (§4.11.2) | No, errors such as `invalid_scope` redirect immediately | Step 2 |
| Support PKCE, enforce when a challenge is sent, reject downgrade (§2.1.1, §4.8.2) | Yes | Step 4; `fosite/handler/pkce/handler.go` |
| Public clients use PKCE (§2.1.1) | Not enforced by default; set `oauth2.pkce.enforced_for_public_clients` or `oauth2.pkce.enforced` | Steps 4 and 8 |
| Only S256 (§2.1.1) | Only S256 accepted; discovery still lists `plain` | Steps 1 and 4 |
| Single-use codes, revoke on replay (§4.2.4) | Yes | Step 5 |
| `iss` in authorization response (RFC 9207, §4.4.2.1) | No | Steps 1 and 3 |
| 303 for authorization responses (§4.12) | Yes, 303 | Step 2 (and [[11 - Legacy Grants - Implicit and Password]] step 2) |
| Implicit not used (§2.1.2) | Available to clients registered for it; off by default per client | [[11 - Legacy Grants - Implicit and Password]] |
| Password grant not used (§2.4) | Not available in the open-source build | [[11 - Legacy Grants - Implicit and Password]] |
| Refresh token rotation with reuse detection (§4.14.2) | Yes; reuse revokes the grant | [[14 - Access, ID and Refresh Tokens]] |
| Audience-restricted tokens (§2.3) | Yes, through the `audience` parameter and the client's allowed audiences; checking is the resource server's job | [[10 - Calling APIs with Access Tokens]] |
| Sender-constrained tokens, DPoP or mTLS (§2.2) | Not in v26.2.0 | [[08 - Open Redirects, Fixation, Hijacking and Replay]]; captured in [[04 - Sender-Constrained Tokens - DPoP and mTLS]] |
| Clients cannot choose a confusing `client_id` (§2.6) | Dynamic registration: random IDs. Admin API: any ID, including a user's identifier | Step 7 |
| Clickjacking protection on login and consent pages (§4.16) | Your login and consent UI's responsibility; Hydra's own endpoints only redirect | [[07 - XSS, Clickjacking and CSP]] |

> [!danger] Production-critical
> Two lines of Hydra configuration close the biggest default gap: `oauth2.pkce.enforced_for_public_clients: true` at minimum, and `oauth2.pkce.enforced: true` if all your clients support PKCE (RFC 9700 recommends it for confidential clients too). Then audit clients: no `implicit`, no `token` response type, exact HTTPS redirect URIs, and no client whose `client_id` could be mistaken for a user identifier.

> [!question] Verify against current documentation
> The table describes the open-source v26.2.0 release. RFC 9207 `iss` support, DPoP and the defaults for PKCE enforcement are the kind of things that change between releases; check the Hydra changelog for the version you deploy.

### A hardening checklist

**Authorization server (Hydra):**

- [ ] `oauth2.pkce.enforced: true` (or at least `enforced_for_public_clients: true`).
- [ ] No client with `implicit` or `token`; no `password` grant anywhere.
- [ ] Redirect URIs: exact HTTPS URIs for web clients; loopback or claimed HTTPS URIs for native apps ([[07 - OAuth for Native Apps and CLIs]]).
- [ ] Dynamic client registration off, unless you have a review process; client IDs that cannot collide with user identifiers.
- [ ] Audiences registered per client, so tokens can be restricted per API.
- [ ] Refresh tokens only where needed (`offline_access`), with rotation (default).
- [ ] Admin port private ([[09 - Introspection and Revocation]]); `urls.error` set to your own page.
- [ ] Login, consent, device and error pages: CSP `frame-ancestors`, `X-Frame-Options`, `Referrer-Policy`, no third-party scripts.

**Every client:**

- [ ] Authorization code with PKCE `S256`, a fresh verifier per transaction, bound to the browser session.
- [ ] `state` (or PKCE, or OIDC `nonce`) checked on the callback; single use.
- [ ] Mix-up defence if more than one authorization server: distinct redirect URI per issuer, or ID token `iss` check.
- [ ] No open redirector anywhere on the callback's origin; no third-party content on the callback page.
- [ ] Login from ID tokens (OIDC), never from access tokens.
- [ ] Tokens out of URLs, logs and browser storage where possible ([[10 - Tokens vs Sessions]]).

**Every resource server:**

- [ ] `iss`, `aud`, `exp` and signature with pinned algorithms, or introspection with `token_use` and `aud` checks.
- [ ] Scope per operation; object-level authorization per record.
- [ ] User tokens and client tokens distinguished (`client_id`, grant context), never `sub` alone.
- [ ] Tokens never logged.

## In the homelab

When the capstone registers Hydra clients for homelab tools (Grafana's generic OAuth login is the first candidate), the checklist above becomes concrete: Grafana is a confidential server-side client, so it gets an exact `https://` redirect URI on its own hostname, PKCE if its OAuth configuration supports it, and an audience of its own. Those settings are decided and verified in Module 10; nothing here changes the running homelab.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Codes from a mobile app's callback redeemed by another app | Public client without PKCE; Hydra does not enforce PKCE by default |
| Users occasionally find themselves in someone else's account after "login" | Callback without `state` or PKCE check (login CSRF), or access tokens used as proof of login |
| Security scanner flags `plain` in discovery | Hydra advertises it; it is refused at runtime. Document it as a false positive or enforce S256 in clients anyway |
| Authorization succeeds with an unexpected port on `127.0.0.1` | Loopback rule (intended for native apps) |
| Tokens issued to one user appear in another client's sessions | Token injection; use OIDC ID tokens with `aud` |
| An API grants a user's data to a machine client | `sub` used without distinguishing client-credentials tokens |
| A multi-IdP client redeems codes at the wrong token endpoint | Mix-up; no issuer binding or distinct redirect URIs |

## Debugging

- **Read the authorization request and response in DevTools** ([[03 - Tracing OAuth and OIDC Redirect Chains]]): is there a `code_challenge` with `S256`? A `state`? Does the response contain anything besides `code`, `scope`, `state`?
- **Probe your own authorization server** with the step 2 loop: every redirect URI variant your clients might be tricked into should end on your error page.
- **Replay a code** in a test environment and confirm both the `invalid_grant` and the revocation of the first tokens.
- **Run the login CSRF test** (step 6) against each client: start a flow as one user, deliver the callback to another browser, and confirm the client refuses.
- **Introspect suspicious tokens:** `client_id` and `sub` together tell you whether a token is a user's or a machine's.

## When to apply which defence

| You are building | Must have |
|---|---|
| An authorization server deployment | Exact redirect matching, PKCE enforcement, single-use codes with revocation on replay, no implicit or password grant, refresh rotation, private admin port, framing protection on its pages |
| A web client with a backend | Code with PKCE, `state` bound to the session, no open redirector, OIDC for login |
| A single-page app | The same, through a BFF where possible ([[10 - Tokens vs Sessions]]) |
| A native app or CLI | Code with PKCE through the system browser, loopback or claimed HTTPS redirect; or device grant |
| A client for several IdPs | All of the above plus mix-up defence |
| A resource server | Full token validation, audience, scope, object-level checks, user-versus-client distinction |
| A high-value API (payments, admin) | Additionally sender-constrained tokens and step-up ([[06 - FAPI 2.0 Overview]]) |

## Key takeaways

- RFC 9700 is the current security baseline for OAuth 2.0; it assumes attackers who can run their own clients and servers and read authorization requests and responses.
- The authorization server must match redirect URIs exactly, enforce PKCE (S256 only) and reject downgrades, make codes single-use, never open-redirect, and use 303.
- Every client must bind the callback to the browser (PKCE or `state`), defend against mix-up when using several authorization servers, avoid open redirectors, and log users in with ID tokens, not access tokens.
- Every resource server must check issuer, audience, expiry and signature with pinned algorithms, then scope and object-level access, and must not confuse client tokens with user tokens.
- Hydra v26.2.0 gets the server-side checks right but by default lets public clients skip PKCE, advertises `plain` while refusing it, sends no RFC 9207 `iss`, redirects some errors before login, and lets administrators choose any `client_id`.
- Most OAuth vulnerabilities are in clients and APIs. Test them the way the demo does: with the attacker's requests.

## Common misconceptions

- **"PKCE is only for mobile apps."** RFC 9700 §2.1.1 applies it to all clients; it is the strongest defence against code injection and CSRF on the callback.
- **"We use `state`, so we don't need PKCE."** `state` stops CSRF but not the redemption of an intercepted code by another party, and an attacker who reads the response can replay it.
- **"Our authorization server is certified, so our OAuth is secure."** The server cannot check your callback, your mix-up defence, your resource server's audience check or your token storage.
- **"Exact redirect matching means the port must match too."** For loopback redirects of native apps the port is deliberately ignored (RFC 8252 §7.3).
- **"Mix-up doesn't apply to us."** True only if every client talks to exactly one authorization server. Adding a second "Log in with…" button changes that.

## Self-check questions

1. Name the five attacker types of RFC 9700 §3, and which one PKCE is designed to survive that `state` is not.
2. In step 4, why could Mallory redeem the intercepted code, and which configuration stops it?
3. What is a PKCE downgrade attack, and what exactly must the authorization server check?
4. Explain the mix-up attack in four sentences and the two ways a client can defend against it. Which one can a Hydra-only deployment use?
5. In step 6, why did the PKCE-mode client refuse Mallory's code even though it did not check `state`?
6. What does step 7 show, and what must a resource server do about it?

> [!success]- Answers
> 1. (A1) web attackers, (A2) network attackers, (A3) attackers who read authorization responses, (A4) attackers who read authorization requests, (A5) attackers who obtain access tokens. PKCE (S256) holds against (A3) and (A4): an attacker who reads the response learns `state` and can replay it, but cannot compute the verifier from the challenge.
> 2. `spa` is a public client, Hydra does not require PKCE by default, and the authorization request had no `code_challenge`; with no secret and no verifier, the code alone was enough. `oauth2.pkce.enforced_for_public_clients: true` (or `oauth2.pkce.enforced: true`) makes Hydra refuse such requests (step 8).
> 3. The attacker removes `code_challenge` from the authorization request so the code is not bound; if the server later accepts a `code_verifier` at the token endpoint anyway, the client wrongly believes it is protected. The server must reject a token request containing a `code_verifier` when the authorization request had no `code_challenge` (RFC 9700 §4.8.2). Hydra does ("Unable to find initial PKCE data tied to this request").
> 4. A client uses several authorization servers with one redirect URI. The user chooses the attacker's server, which redirects to the honest server's authorization endpoint with the client's honest client ID. The honest server sends the code to the shared callback, and the client, believing it is talking to the attacker's server, redeems the code at the attacker's token endpoint. Defences: an issuer identifier in the response (`iss` per RFC 9207, or an ID token's `iss`) checked against the stored issuer, or a distinct redirect URI per authorization server. Hydra sends no RFC 9207 `iss`, so a client must use distinct redirect URIs or, with OpenID Connect, the ID token `iss`.
> 5. Mallory's code was issued against a `code_challenge` from Mallory's own browser session. Asha's browser had no pending login at the client, so the client had no matching `code_verifier` to send, and Hydra refused to exchange a code bound to a challenge without the right verifier.
> 6. An administrator-chosen `client_id` of `asha` yields client-credentials tokens with `sub: "asha"`, identical in `sub` to Asha's own tokens. A resource server must not authorize on `sub` alone; it must distinguish client tokens (for example by `client_id`, or by the absence of a user context) from user tokens, and the authorization server should not allow client IDs that collide with user identifiers (RFC 9700 §2.6, §4.15).

## Exercises

1. Add `oauth2.pkce.enforced: true` to `pkce.yml`, rerun step 8, and confirm the confidential client is now refused without a challenge. Then update the toy client so all three modes still work.
2. Build a minimal mix-up lab: run a second Hydra on another port as "Mallory's authorization server", make the toy client support both with a single redirect URI, and reproduce RFC 9700 §4.4.1. Then fix it with distinct redirect URIs.
3. Put a reverse proxy in front of Hydra's public port that rejects authorization requests without `code_challenge_method=S256`, as a stopgap for an old Hydra version. What does it not catch?
4. Write a resource server rule that rejects client-credentials tokens on user endpoints, using introspection. How do you tell the two kinds apart in Hydra v26.2.0?
5. Do [[Lab 16 - Attack Lab]] and run each attack in this chapter against your own lab, recording which control stopped it.

## What changed in your mental model?

Before: OAuth security is a property of the authorization server you choose. After: it is a set of specific controls owned by three parties, each mapped to an attack in RFC 9700, and most of them live in clients and resource servers that you write. You now review an OAuth integration by walking the attacker model: what can Mallory do if she reads this request, this response, this token, or runs her own client or server, and which line of code stops her?

## Can you explain this to a teammate?

Your team ships a mobile app with Hydra, PKCE "optional", and a callback that does not check `state`. In two minutes, using steps 4 and 6 of the demo, explain the two attacks that work today and the two changes that stop them.

## Red-team this design

> A SaaS product offers "Log in with Hydra" and "Log in with Partner IdP" on one page, both returning to `https://app.example.com/oauth/callback`. Hydra runs with default PKCE settings; the mobile app is a public client that sends no `code_challenge`. The web client checks `state` only when it is present. Redirect URIs for marketing pages are registered as `https://app.example.com/*` at the partner IdP. The callback page loads a chat widget. The admin API registers an integration client with `client_id` equal to the customer's admin email. The reports API authorizes on `sub` from introspection.

What can go wrong?

> [!success]- Discussion
> - **Two IdPs, one callback, no issuer check:** mix-up; a malicious or compromised partner IdP obtains Hydra codes (RFC 9700 §4.4).
> - **Public mobile client without PKCE, Hydra not enforcing it:** intercepted codes are redeemable by anyone (step 4).
> - **`state` checked only when present:** an attacker simply omits it; login CSRF (step 6).
> - **Wildcard redirect at the partner IdP:** codes can be routed to any page under `app.example.com`, including any open redirector (RFC 9700 §4.1).
> - **Chat widget on the callback page:** `Referer` and script access to the URL with code and `state` (RFC 9700 §4.2).
> - **`client_id` equal to an admin's email, API authorizing on `sub`:** client credentials yield tokens indistinguishable by `sub` from the admin's own (step 7, RFC 9700 §4.15).
> - **Better design:** a distinct callback per IdP plus ID token `iss` checks; `oauth2.pkce.enforced: true` and S256 in every client; `state` always required; exact redirect URIs everywhere; no third-party content on callback pages; opaque random client IDs; resource servers that distinguish client and user tokens.

## Common interview and system-design question

*"How would you review the security of an OAuth 2.0 integration?"* A strong answer starts from RFC 9700's attacker model and walks the three parties. Authorization server: exact redirect URIs, PKCE enforcement with S256 and downgrade protection, single-use codes with revocation on replay, no implicit or password grants, refresh token rotation, no open redirects, framing protection. Client: PKCE per transaction, `state` or PKCE bound to the browser, mix-up defence when more than one authorization server is involved, no open redirectors or third-party content on the callback, OIDC ID tokens for login. Resource server: issuer, audience, expiry and signature with pinned algorithms, scope and object-level checks, and no confusion between client and user tokens. Strong candidates propose testing each control with the attacker's request, as in this chapter's demo, and mention sender-constrained tokens and FAPI 2.0 for high-value APIs.

## What to build next

Do exercise 2: building the mix-up lab with two Hydra instances is the clearest way to understand why issuer identification matters, and it prepares you for OpenID Connect, where the ID token's `iss` and `aud` carry that identification. The next sub-module starts there.

**Next:** [[01 - What OIDC Adds to OAuth]]
