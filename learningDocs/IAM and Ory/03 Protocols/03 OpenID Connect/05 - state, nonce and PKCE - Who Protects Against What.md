#iam-ory #protocols #hydra

# state, nonce and PKCE: who protects against what

> [!abstract] What you will learn
> - What `state`, `nonce` and PKCE each bind together, where each value travels, and who checks it.
> - Three attacks against an OpenID Connect login (login CSRF, authorization code injection, ID token injection) and which of the three values stops each one.
> - A captured run against real Hydra v26.2.0: a toy relying party with each defence switched on alone, attacked by Mallory in all three ways.
> - Why `state` alone does not stop code injection, why `nonce` is the only defence for ID tokens that travel through the browser, and why PKCE is the default answer for codes.
> - What Hydra enforces on the server side by default (PKCE downgrade protection, `S256` only) and what it does not (PKCE for public clients), and the setting that fixes it.
> - The checklist a client should follow, aligned with RFC 9700, the OAuth 2.0 Security Best Current Practice.

## The problem

An OpenID Connect (OIDC) login crosses the browser twice: the request to the provider and the response back to the application. Anything in a browser can be observed, replayed or swapped by someone who controls a page, a link or the user's own device. Three random-looking values were added at different times to protect different parts of that round trip:

| Value | Defined by | Sent in | Comes back in | Checked by |
|---|---|---|---|---|
| `state` | OAuth 2.0 ([RFC 6749 §4.1.1](https://www.rfc-editor.org/rfc/rfc6749#section-4.1.1)) | Authorization request | Authorization response (`?code=…&state=…`) | Client, at the callback |
| `nonce` | OIDC Core §3.1.2.1 | Authorization request | Inside the ID token | Client, after validating the ID token |
| PKCE `code_challenge` / `code_verifier` | Proof Key for Code Exchange ([RFC 7636](https://www.rfc-editor.org/rfc/rfc7636)) | Challenge in the authorization request, verifier in the token request | Nowhere; the server compares | Authorization server, at the token endpoint |

They look interchangeable: each is an unguessable value bound to the browser session that started the login. They are not, because each one is checked at a different place and therefore covers a different swap.

## Three attacks

### Login CSRF: Mallory's login finished in Asha's browser

Mallory starts a login at `app.example.com` with her own account and stops before her browser follows the redirect back. She sends Asha the callback URL (`https://app.example.com/callback?code=<Mallory's code>&state=<Mallory's state>`). Asha's browser delivers it, and Asha is now logged in to the app *as Mallory*. Whatever Asha uploads, types or saves lands in Mallory's account ([[06 - CSRF]] covers cross-site request forgery in general).

### Authorization code injection: Asha's code in Mallory's session

Mallory obtains Asha's authorization code (from a log, a `Referer` header, a malicious app on Asha's phone, an open redirect; RFC 9700 §4.5 lists the paths). She starts her own login at the app, gets her own valid `state`, and replaces the code in her callback with Asha's. RFC 9700 §4.5: "the attacker attempts to inject a stolen authorization code into the attacker's own session with the client. The aim is to associate the attacker's session at the client with the victim's resources or identity". For a confidential client, Mallory cannot redeem the code herself (she has no client secret), but the app redeems it for her.

### ID token injection: Asha's ID token in Mallory's session

When an ID token travels through the browser (implicit flow, hybrid flow, `form_post` responses), Mallory can capture one of Asha's ID tokens and paste it into her own login response. The token is genuine, signed, unexpired and addressed to the right client. RFC 9700 §4.6.1 describes the defence for the related access token injection: "The attacker also cannot inject a leaked ID Token matching the stolen access token, as the nonce claim in the leaked ID Token will contain (with a very high probability) a different value than the one expected".

```mermaid
sequenceDiagram
    participant M as Mallory's browser
    participant A as Asha's browser
    participant RP as app.example.com
    participant OP as auth.example.com
    Note over A,OP: Code injection
    A->>OP: Asha logs in (state_A, nonce_A, challenge_A)
    OP-->>A: 303 /callback?code=CODE_A&state=state_A
    Note over A: CODE_A leaks to Mallory
    M->>RP: GET /login
    RP-->>M: 302 to OP with state_M, nonce_M, challenge_M
    M->>RP: GET /callback?code=CODE_A&state=state_M
    Note over RP: state_M matches Mallory's session, so state passes
    RP->>OP: POST /token code=CODE_A, code_verifier=verifier_M
    OP-->>RP: PKCE: verifier_M does not match challenge_A, invalid_grant
    Note over RP: Without PKCE: tokens for Asha, and only nonce_A versus nonce_M can still catch it
```

## Seeing it: one relying party, each defence alone

The demo runs Hydra v26.2.0 and a toy relying party (RP) at `http://127.0.0.1:20442` whose three defences can be switched on separately. Two simulated browsers (Go HTTP clients with their own cookie jars) play Asha and Mallory; they stop just before delivering the provider's response to the RP, so Mallory can swap values. A toy login app takes the user name from `login_hint` in place of a password. The RP's callback, from `main.go` (full source in `demos/03-protocols/03-05-state-nonce-pkce/`):

```go
	mux.HandleFunc("GET /callback", func(w http.ResponseWriter, r *http.Request) {
		s := p.session(w, r)
		if p.cfg.state && (s.state == "" || r.URL.Query().Get("state") != s.state) {
			http.Error(w, "rejected: state does not match this session", http.StatusBadRequest)
			return
		}
		form := url.Values{"grant_type": {"authorization_code"}, "code": {r.URL.Query().Get("code")},
			"redirect_uri": {rp + "/callback"}}
		if p.cfg.pkce {
			form.Set("code_verifier", s.verifier)
		}
		t := call("POST", public+"/oauth2/token", form, p.codeID, p.codeSecret)
		if t["error"] != nil {
			http.Error(w, fmt.Sprintf("rejected by Hydra's token endpoint: %v: %v", t["error"], t["error_description"]), http.StatusBadRequest)
			return
		}
		sub, err := p.checkIDToken(t["id_token"].(string), p.codeID, s)
		if err != nil {
			http.Error(w, "rejected: "+err.Error(), http.StatusBadRequest)
			return
		}
		s.user, s.state = sub, ""
		fmt.Fprintf(w, "logged in as %s", sub)
	})
```

`checkIDToken` verifies the RS256 signature, `iss` and `aud`, and, when the nonce defence is on, compares the token's `nonce` with the session's. `/login` stores a fresh `state`, `nonce` and a 43-character PKCE verifier in the RP session and sends only the values that are switched on. The attack driver for code injection:

```go
	for _, d := range all {
		p.cfg = d
		mallory, asha := newBrowser("mallory"), newBrowser("asha")
		cbA, _ := asha.start("asha", "code")
		stolen, _ := url.Parse(cbA)
		cbM, _ := mallory.start("mallory", "code")
		mine, _ := url.Parse(cbM)
		q := mine.Query()
		q.Set("code", stolen.Query().Get("code"))
		mine.RawQuery = q.Encode()
		fmt.Printf("  %-12s -> Mallory's browser: %s\n", d, mallory.get(mine.String()))
	}
```

After the attacks, the program probes Hydra's own PKCE checks with a public client (`token_endpoint_auth_method: none`), first with the default configuration and then with `pkce.yml`:

```yaml
oauth2:
  pkce:
    enforced_for_public_clients: true
```

> [!warning] Toy code
> The RP keeps sessions in memory, serves plain HTTP, and lets defences be turned off. The login app has no passwords. Never ship either.

Output (Ory Hydra v26.2.0, Go 1.27.4, captured 2026-11-29; two consecutive runs produced identical output):

```text
Version:    v26.2.0
######## Hydra with hydra.yml (defaults)
== The authorization response carries these parameters: [code scope state]

################ Attack 1: login CSRF. Asha has opened the app's login; Mallory makes her browser finish Mallory's login.
  no defences  -> Asha's browser: logged in as mallory
  state only   -> Asha's browser: rejected: state does not match this session
  PKCE only    -> Asha's browser: rejected by Hydra's token endpoint: invalid_grant: The provided authorization grant (e.g., authorization code, resource owner credentials) or refresh token is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client. The PKCE code challenge did not match the code verifier.
  nonce only   -> Asha's browser: rejected: nonce in ID token does not match this session

################ Attack 2: code injection. Mallory pastes Asha's stolen code into her own callback.
  no defences  -> Mallory's browser: logged in as asha
  state only   -> Mallory's browser: logged in as asha
  PKCE only    -> Mallory's browser: rejected by Hydra's token endpoint: invalid_grant: The provided authorization grant (e.g., authorization code, resource owner credentials) or refresh token is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client. The PKCE code challenge did not match the code verifier.
  nonce only   -> Mallory's browser: rejected: nonce in ID token does not match this session

################ Attack 3: ID token injection. Mallory replays Asha's ID token from a front-channel (form_post) response.
  state only   -> Asha's own login: logged in as asha
  state only   -> Mallory posts Asha's ID token with her own state: logged in as asha
  state+nonce  -> Asha's own login: logged in as asha
  state+nonce  -> Mallory posts Asha's ID token with her own state: rejected: nonce in ID token does not match this session

################ Server-side PKCE checks in Hydra
  public client, no PKCE at all                                  -> tokens issued (id_token present: true)
  confidential client, no challenge, but a code_verifier sent    -> invalid_grant: The provided authorization grant (e.g., authorization code, resource owner credentials) or refresh token is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client. Unable to find initial PKCE data tied to this request

######## Hydra with hydra.yml + pkce.yml (oauth2.pkce.enforced_for_public_clients: true)

################ Server-side PKCE checks in Hydra
  public client, no PKCE at all                                  -> authorization endpoint: invalid_request: The request is missing a required parameter, includes an invalid parameter value, includes a parameter more than once, or is otherwise malformed. This client must include a code_challenge when performing the authorize code flow, but it is missing.
  confidential client, no challenge, but a code_verifier sent    -> invalid_grant: The provided authorization grant (e.g., authorization code, resource owner credentials) or refresh token is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client. Unable to find initial PKCE data tied to this request
```

### Reading the output

- **Attack 1, login CSRF: all three values stop it.** `state` fails because Asha's session holds her own `state`. PKCE fails at Hydra because the RP sends Asha's verifier for a code bound to Mallory's challenge. `nonce` fails because the ID token carries Mallory's nonce. This matches RFC 9700 §4.7.1: CSRF protection by `state` and "The same protection is provided by PKCE or the OpenID Connect nonce value".
- **Attack 2, code injection: `state` does nothing.** Mallory used her *own* valid `state`; only the code was foreign. PKCE stops it at the token endpoint, before any token is issued. `nonce` stops it too, but only after the RP has redeemed Asha's code and received her tokens. RFC 9700 §4.5.3.2 makes that condition explicit: the nonce countermeasure "only works if the client properly checks the nonce parameter in the ID Token obtained from the token endpoint and does not use any issued token until this check has succeeded."
- **Attack 3, ID token injection: only `nonce` helps.** There is no code, so PKCE has nothing to bind; Mallory's `state` is valid; the ID token is genuine. The nonce inside it belongs to Asha's login, not Mallory's, and that is the only thing that gives the replay away.
- **The authorization response carries `code`, `scope` and `state` only.** There is no `iss` parameter: Hydra v26.2.0 does not implement RFC 9207 (the authorization server issuer identification parameter, which lets a client that talks to several providers detect a response from the wrong one). A client that uses several providers must defend against mix-up attacks with distinct redirect URIs per provider (RFC 9700 §4.4.2.2).
- **Server side, defaults: PKCE is optional, even for public clients.** A public client (one with no secret, such as a single-page or mobile app) completed a code flow with no PKCE at all. RFC 9700 §2.1.1 says "Public clients MUST use PKCE"; Hydra leaves that to the client unless `oauth2.pkce.enforced_for_public_clients` (or `oauth2.pkce.enforced`, for every client) is set.
- **Server side: downgrade protection works.** A token request with a `code_verifier` for a code issued without a challenge is rejected ("Unable to find initial PKCE data tied to this request"), as RFC 9700 §2.1.1 requires ("a token request containing a code_verifier parameter is accepted only if a code_challenge parameter was present in the authorization request"). With `pkce.yml`, the PKCE-less public client is refused already at the authorization endpoint.

## Who protects against what

| Attack | `state` | PKCE | `nonce` |
|---|---|---|---|
| Login CSRF (attacker's response in victim's browser) | Stops it | Stops it (if the server supports PKCE) | Stops it, after redemption |
| Code injection (victim's code in attacker's session) | **No** | Stops it, before tokens are issued | Stops it, after redemption; tokens must be discarded |
| Stolen code redeemed directly (public client) | No | Stops it | No |
| ID token injection through the browser | No | Not applicable | **Only defence** |
| Access token injection (implicit flow) | No | Not applicable | Indirectly, through the ID token's `nonce` and `at_hash` (RFC 9700 §4.6.1) |
| Mix-up between providers | No | No | No; use `iss` in the response (RFC 9207) or distinct redirect URIs |

RFC 9700 §2.1.1 summarises the client rule: public clients "MUST use PKCE"; for confidential clients PKCE "is RECOMMENDED"; "confidential OpenID Connect … clients MAY use the nonce parameter and the respective Claim in the ID Token instead". And for all of them: "the PKCE challenge or OpenID Connect nonce MUST be transaction-specific and securely bound to the client and the user agent in which the transaction was started."

### The checklist

1. Generate `state`, `nonce` and a PKCE verifier (32 random bytes, base64url-encoded, 43 characters; RFC 7636 §4.1 requires 43 to 128) for every login attempt.
2. Store all three server-side in the session for this browser, or in an `HttpOnly`, `Secure`, short-lived cookie.
3. Send `state`, `nonce`, and `code_challenge` with `code_challenge_method=S256`; never `plain` (RFC 9700 §2.1.1: "Currently, S256 is the only such method").
4. At the callback, check `state` first; reject if it is missing or different.
5. Send the verifier with the code; treat `invalid_grant` as an attack or a stale tab, not a retry case.
6. Validate the ID token fully, including `nonce`, before using any token ([[02 - ID Tokens and Their Validation]]).
7. Delete all three values after one use, success or failure.

> [!tip] Tip
> `state` is also where applications put "where to go after login". Keep that in the server-side session keyed by the random `state`, not inside `state` itself; RFC 9700 §4.7.1 requires protection "against tampering and swapping" if `state` carries application data.

## What each party trusts

| Party | Trusts | Weak point |
|---|---|---|
| RP | That its session values were not readable by Mallory | Values stored in places scripts can read (XSS, [[07 - XSS, Clickjacking and CSP]]) |
| OP (Hydra) | That the verifier at the token endpoint comes from the instance that sent the challenge | Public clients without PKCE, unless enforced |
| User | That the app finishes only logins they started | Login CSRF when the app checks nothing |

RFC 9700 §4.5.4 names the residual risk: an attacker who can *modify* the victim's authorization request (for example to plant her own `code_challenge` or `nonce`) can still inject a code. That requires interfering with the victim's request, which is why protecting the request itself (PAR, [[02 - PAR, JAR and RAR]]) appears in high-security profiles.

## How it looks in Ory

| Hydra v26.2.0 behaviour | Source |
|---|---|
| `state` must be at least 8 characters | `fosite/authorize_request_handler.go`, using `MinParameterEntropy` = 8 from `fosite/fosite.go` |
| `nonce` required (8 characters minimum) for the implicit flow and for hybrid flows returning an ID token; optional in the code flow | `fosite/handler/openid/flow_implicit.go`, `flow_hybrid.go` |
| PKCE `S256` only; `plain` refused although discovery lists it | `fositex/config.go` (`GetEnablePKCEPlainChallengeMethod` returns `false`), captured in [[03 - Discovery, JWKS and Key Rotation]] |
| Verifier length 43 to 128 and character set enforced | `fosite/handler/pkce/handler.go` |
| PKCE downgrade rejected | Same file, captured above |
| PKCE optional unless configured; in that state an intercepted public-client code can be redeemed without its verifier (see [[03 - Authorization Code Flow with PKCE]]), so the "Stops it" entries for PKCE above hold on Hydra only with enforcement on | `oauth2.pkce.enforced`, `oauth2.pkce.enforced_for_public_clients` (no default in the schema, so off) |
| No RFC 9207 `iss` in authorization responses | No such parameter in the captured response; no `authorization_response_iss_parameter_supported` in the source |

Hydra itself also binds its login and consent steps to the browser with short-lived CSRF cookies (`ory_hydra_login_csrf_…`, `ory_hydra_consent_csrf_…`), so Mallory cannot finish *Asha's* login at Hydra from her own browser ([[06 - CSRF]]). That protects Hydra's part of the round trip; the three values in this chapter protect the client's part.

> [!danger] Production-critical
> Set `oauth2.pkce.enforced_for_public_clients: true` on every Hydra deployment that has public clients, and prefer `oauth2.pkce.enforced: true` if all your confidential clients can send PKCE too. The capture above shows a public client completing a login without PKCE under the defaults.

## In the homelab

Grafana's generic OAuth integration has a `use_pkce` option that defaults to `false`; when enabled, Grafana "uses the SHA256 based S256 challenge method and a 128 bytes (base64url encoded) code verifier" ([Grafana generic OAuth](https://grafana.com/docs/grafana/latest/setup-grafana/configure-access/configure-authentication/generic-oauth/), read 2026-11-29). In the capstone, turn it on and set `oauth2.pkce.enforced: true` in Hydra, so a Grafana upgrade that silently dropped PKCE would fail loudly instead.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Users occasionally land in someone else's account after login | No `state`, PKCE or `nonce` check: login CSRF |
| `invalid_grant: The PKCE code challenge did not match` for real users | Verifier stored per browser but the login was started in another tab, or a load balancer without sticky sessions lost the session |
| `Request parameter 'state' must be at least be 8 characters long` | Short or constant `state` |
| `nonce` mismatch after refresh | Comparing the original nonce against a refreshed ID token as if it were a new login |
| Public client tokens redeemed by malware on the device | Public client without PKCE, and the server does not enforce it |
| Logins fail with `plain is not allowed` | Client sends `code_challenge_method=plain` because discovery listed it |

## Debugging

- **Log the three values' presence, not the values**: "state ok, verifier sent, nonce ok" per login.
- **Reproduce in a private window** to rule out stale sessions holding an old `state`.
- **Read Hydra's error description**; it names the failed check (PKCE mismatch, missing PKCE data, short `state`).
- **Check sticky sessions or shared session storage** if failures correlate with scaling the RP.

## When to use which

| Client | `state` | PKCE (`S256`) | `nonce` |
|---|---|---|---|
| Server-side web app (confidential) | Yes | Yes (RECOMMENDED) | Yes, if it uses OIDC |
| Single-page app behind a BFF | Yes (in the BFF) | Yes | Yes |
| Mobile or desktop app (public) | Yes | **Required** | Yes |
| CLI with loopback redirect | Yes | **Required** ([[07 - OAuth for Native Apps and CLIs]]) | Yes |
| Anything receiving ID tokens through the browser | Yes | Not applicable | **Required** |

Use all three. They cost nothing and each closes a gap the others leave.

## Key takeaways

- `state` binds the *response* to the browser that started the login; PKCE binds the *code* to the client instance; `nonce` binds the *ID token* to the login.
- Login CSRF is stopped by any of the three.
- Code injection is not stopped by `state`. PKCE stops it before tokens exist; `nonce` stops it only if the client discards tokens until the check passes.
- ID tokens that travel through the browser are protected only by `nonce`.
- Hydra enforces `S256` and blocks PKCE downgrade, but does not require PKCE from public clients unless configured.
- Generate all three per login, store them server-side, check them, and throw them away.

## Common misconceptions

- **"PKCE is only for mobile apps."** RFC 9700 recommends it for all clients; it is the only one of the three that stops code injection before tokens are issued.
- **"`state` protects the code."** It protects the response's origin. A swapped code with a valid `state` passes.
- **"With PKCE I can drop `nonce`."** Not for ID tokens that reach you through the browser, and not for defence in depth.
- **"The server enforces PKCE."** Hydra's defaults do not, even for public clients.
- **"A constant `state` is fine if it is long."** It must be per login and bound to the browser session; a constant value binds nothing.

## Self-check questions

1. Where is each of `state`, `nonce` and the PKCE verifier checked, and by whom?
2. Why did "state only" fail against code injection in the demo?
3. Both PKCE and `nonce` stopped code injection. What is the practical difference between them?
4. Why is `nonce` the only defence in attack 3?
5. What did Hydra's default configuration allow for a public client, and which setting changes that?
6. What does a PKCE downgrade attack try to do, and how did Hydra respond?

> [!success]- Answers
> 1. `state`: by the client at the callback, against its session. `nonce`: by the client after validating the ID token, against its session. PKCE verifier: by the authorization server at the token endpoint, against the challenge stored with the code.
> 2. Mallory used her own valid `state` from her own login; only the code was Asha's. The `state` check matched Mallory's session and passed.
> 3. PKCE fails at the token endpoint, so no tokens are ever issued. `nonce` fails after the RP has redeemed the code and received Asha's tokens; the RP must discard them, and the code is consumed.
> 4. No code is exchanged (so PKCE has nothing to bind), Mallory's `state` is valid, and the ID token is genuine and correctly addressed. Only the `nonce` inside it ties it to Asha's login rather than Mallory's.
> 5. It issued tokens to a public client that sent no PKCE at all. `oauth2.pkce.enforced_for_public_clients: true` (or `oauth2.pkce.enforced: true`) makes Hydra refuse such requests at the authorization endpoint.
> 6. It removes the `code_challenge` from the victim's authorization request so the code is not bound, while the client still sends a `code_verifier`. Hydra rejected the token request because no PKCE data was stored for that code.

## Exercises

1. Add a fourth defence switch, "state, but constant", to the demo and rerun attack 1. Explain the result.
2. Implement the "store return URL under the `state` key" pattern in the toy RP and show that tampering with `state` cannot redirect Asha elsewhere.
3. Run attack 2 with "nonce only" and log what the RP received from the token endpoint before rejecting. What could a careless RP have done with it?
4. In [[Lab 04 - OAuth Code Flow with PKCE by Hand]], perform the code flow with curl and deliberately send the wrong verifier, no verifier, and a 42-character verifier.

## What changed in your mental model?

Before: `state`, `nonce` and PKCE are three spellings of "random anti-replay value", and one is enough. After: each binds a different pair. `state` ties the response to the browser, PKCE ties the code to the client instance, `nonce` ties the ID token to the login. Each attack swaps one specific piece, and only the value bound to that piece notices.

## Can you explain this to a teammate?

A teammate removed PKCE from a confidential web client "because we check `state`". Using attack 2 from the demo, explain in two minutes what Mallory can now do with one leaked code.

## Red-team this design

> A mobile app (public client) uses the authorization code flow against Hydra with a custom-scheme redirect `com.example.app:/cb`. It sends a fixed `state=mobile` and no PKCE "because the app has no session to bind to". After login it sends the ID token to the backend, which validates signature, `iss`, `aud` and `exp` and creates a session. Hydra runs with default PKCE settings.

What can go wrong?

> [!success]- Discussion
> - **No PKCE on a public client:** any other app on the device that registers the same custom scheme can receive the code and redeem it directly, since there is no secret ([RFC 8252 §8.1](https://www.rfc-editor.org/rfc/rfc8252#section-8.1)). Hydra's defaults do not stop it.
> - **Constant `state`:** binds nothing; login CSRF and response injection are open.
> - **Backend skips `nonce`:** any ID token for this client that leaks can be replayed to the backend.
> - **"No session to bind to"** is wrong: the app process holds the verifier, `state` and `nonce` in memory for the duration of the login.
> - **Better design:** per-login `state`, `nonce` and `S256` PKCE kept in app memory; claimed `https` redirect (App Links or Universal Links) instead of a custom scheme where possible; the backend receives the code and verifier (or the ID token plus nonce) and checks `nonce`; Hydra with `oauth2.pkce.enforced_for_public_clients: true`.

## Common interview and system-design question

*"What are `state`, `nonce` and PKCE for? Can I use only one?"* A strong answer explains what each binds and who checks it, then walks the three attacks: login CSRF (any of them stops it), code injection (`state` does not; PKCE stops it before tokens are issued; `nonce` only after redemption, with tokens discarded), and ID token injection in front-channel flows (only `nonce`). It cites RFC 9700: PKCE required for public clients and recommended for all, `S256` only, downgrade protection at the server. Strong candidates mention mix-up attacks needing `iss` or distinct redirect URIs, and check whether their authorization server actually enforces PKCE.

## What to build next

Do exercise 1 to see why per-login binding matters. Then read [[06 - SSO Across Two Applications]], where the same flow runs a second time and the user does not see a login page at all.

**Next:** [[06 - SSO Across Two Applications]]
