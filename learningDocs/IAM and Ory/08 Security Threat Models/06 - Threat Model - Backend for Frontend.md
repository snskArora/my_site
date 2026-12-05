#iam-ory #threat-models #kratos

# Threat model: backend for frontend

> [!abstract] What you will learn
> - What a backend for frontend (BFF) protects, what it moves rather than removes, and which new assets it creates: the session store, the client secret and the proxy itself.
> - The trust boundaries of a BFF deployment, drawn as a data flow diagram with every boundary-crossing flow numbered.
> - Fourteen concrete attack vectors, from cross-site request forgery and login CSRF to a pass-through proxy that leaks the session cookie, a stolen session store and logout that revokes nothing.
> - The controls for each vector, on which side of which boundary they run, and the detection signal that tells you an attack happened anyway.
> - A captured run against Ory Hydra v26.2.0 that verifies seven of the vectors: login CSRF, CSRF, route allow-listing, cookie forwarding, session-store theft, refresh token reuse detection and logout revocation.
> - Which residual risks remain even in a well-built BFF, and how the Ory stack changes the picture (Hydra as the authorization server, Kratos sessions as the alternative for single-domain apps).

## The system under review

A backend for frontend is a small server that belongs to a browser application. [RFC 10017, OAuth 2.0 for Browser-Based Applications](https://www.rfc-editor.org/rfc/rfc10017) (a Best Current Practice, BCP 212, published August 2026) gives it three responsibilities: it "interacts with the authorization server as a confidential OAuth client", it "manages OAuth access and refresh tokens in the context of a cookie-based session, avoiding the direct exposure of any tokens to the browser-based application", and it "forwards all requests to a resource server, augmenting them with the correct access token" (§6.1). [[10 - Tokens vs Sessions]] introduced the pattern and showed what malicious JavaScript can and cannot take from it. This chapter threat-models a complete deployment.

The system: a single-page app (SPA) served from `app.example.com`. Its BFF runs on the same origin under `/bff/` and `/login`, `/callback`. The authorization server is Ory Hydra on `auth.example.com`, with Kratos as its login and consent app ([[09 - Hydra and Kratos Together]]). The SPA reads reports from `api.example.com`, a resource server that introspects Hydra's opaque access tokens. Asha uses the app. Ravi operates it. Mallory attacks it.

A confidential client is an OAuth client that can keep a credential secret, because it runs on a server rather than in the user's browser or device ([[02 - Roles, Clients and Client Authentication]]). That property is the whole point of a BFF, and it is also what makes the BFF's own secrets an asset.

> [!info] What this model is not
> Threats to the SPA as a public OAuth client (tokens in the browser) are in [[04 - Threat Model - Public Single-Page Apps]]. Threats to the session cookie as such are in [[02 - Threat Model - Session Cookies]], and generic OAuth client threats in [[03 - Threat Model - OAuth Clients]]. This model covers what is specific to putting a BFF in between, and refers to those models instead of repeating them.

The model uses the eight-part format from [[11 - Trust Boundaries and Threat Modeling Basics]], explained in [[00 - How These Threat Models Work]]. STRIDE tags: S spoofing, T tampering, R repudiation, I information disclosure, D denial of service, E elevation of privilege.

## 1. Assets

| ID | Asset | Why it matters |
|---|---|---|
| A1 | The BFF session cookie (`__Host-bff_session`) | It is Asha's login to the BFF. Anyone who presents it is Asha, from anywhere, until the session ends |
| A2 | Access and refresh tokens in the BFF's session store | The refresh token "represent[s] the full scope of access granted to a certain client" ([RFC 9700 §4.14.1](https://www.rfc-editor.org/rfc/rfc9700#section-4.14.1)); with the client credential it mints new access tokens for weeks |
| A3 | The BFF's client credential at Hydra (a client secret, or a private key with `private_key_jwt`) | Together with a refresh token or a stolen authorization code it turns into tokens |
| A4 | The proxy capability itself | The BFF attaches Asha's access token to whatever it forwards. Whoever steers the proxy borrows that authority |
| A5 | Hydra's admin API (port 4445) | Introspection, client management, consent and session revocation. It has no authentication of its own in v26.2.0 ([[01 - What Hydra Is]]) |
| A6 | Report data at `api.example.com` | What all of the above ultimately protects |
| A7 | The ability to sign in and stay signed in | Availability: a BFF that logs everyone out under load is an outage |

## 2. Actors

| Actor | Position | Capability |
|---|---|---|
| Asha | Her browser on the internet | Legitimate user |
| Mallory, cross-site | Her own site `evil.example` | Makes Asha's browser send requests (links, forms, scripts on her page); cannot read responses from `app.example.com` |
| Mallory, same-site | A forgotten or taken-over subdomain such as `old.example.com` | Same site as the BFF, different origin. Can set cookies for `example.com` and send same-site requests |
| Mallory, in the page | Script running in `app.example.com`'s origin through XSS (cross-site scripting) or a compromised third-party script | Everything the SPA can do while the page is open |
| Mallory, with a copy of server data | A leaked backup, a log pipeline, a memory dump | Reads what the BFF or API stored or logged |
| A curious or compromised API operator | Runs `api.example.com`, possibly another team or another company | Reads every request the BFF forwards |
| Ravi | Operator with deployment access | Configures secrets, routes and lifetimes; can make mistakes |
| Hydra | Authorization server | Trusted to authenticate clients, issue, rotate and revoke tokens |

## 3. Trust boundaries

```mermaid
flowchart LR
    subgraph EXT["Internet"]
        M["Mallory's site evil.example"]
        SUB["Sibling subdomain old.example.com"]
    end
    subgraph BR["Asha's browser"]
        SPA["SPA JavaScript (origin app.example.com)"]
        TP["Third-party scripts"]
    end
    subgraph BZ["BFF zone (app.example.com)"]
        BFF["BFF"]
        ST[("Session store: tokens per session")]
        SEC[("Client secret or private key")]
    end
    subgraph IDZ["Identity zone (auth.example.com)"]
        HP["Hydra public: authorize, token, revoke"]
        HA["Hydra admin: introspect"]
        LC["Kratos login and consent"]
    end
    subgraph APIZ["API zone (api.example.com)"]
        API["Reports API"]
    end
    SPA -->|"F1 navigate /login, F3 /callback?code&state"| BFF
    SPA -->|"F2 authorize redirects, login"| HP
    HP --- LC
    SPA -->|"F6 /bff/api/* with cookie and X-BFF"| BFF
    BFF -->|"F4 code, verifier, client auth / F8 refresh / F9 revoke"| HP
    BFF --> ST
    BFF --> SEC
    BFF -->|"F7 Bearer access token"| API
    API -->|"F10 introspect"| HA
    M -.->|"F11 cross-site requests"| BFF
    SUB -.->|"F12 cookies for example.com, same-site requests"| BFF
    TP -.->|"F13 same-origin code"| SPA
```

| Boundary | Between | What crosses it |
|---|---|---|
| B1 | Browser and BFF | F1, F3, F6, and the attacker flows F11 and F12. The only credential is the session cookie |
| B2 | Browser and Hydra | F2: the authorization request, the login, the redirect back with the code |
| B3 | BFF and Hydra | F4, F8, F9: confidential-client calls authenticated with A3 |
| B4 | BFF and its stores | Session store and secret store: tokens and the client credential at rest |
| B5 | BFF and resource servers | F7: the access token, and whatever else the BFF chooses to forward |
| B6 | Resource server and Hydra admin | F10: introspection on the unauthenticated admin port |
| B7 | Origin and site | `app.example.com` versus other hosts under `example.com`: F12 |
| B8 | First-party and third-party code inside the page | F13: anything loaded into the origin runs with the SPA's power |

## 4. Attack vectors

| ID | Boundary, STRIDE | Attack vector |
|---|---|---|
| T1 | B8, B1; S, E | **Client hijacking.** Mallory's script in the page calls `/bff/api/*` with Asha's cookie while the page is open. RFC 10017 names this "Proxying Requests via the User's Browser" (§5.1.4) and says that for a BFF "nothing will be able to prevent such attacks apart from stopping the execution of malicious code in the first place" (§6.1.4.1) |
| T2 | B1, F11; S, T | **Cross-site request forgery.** A form or image on `evil.example` makes Asha's browser call a BFF route that changes state ([[06 - CSRF]]) |
| T3 | B7, F12; S, T | **Same-site attacks.** A taken-over sibling subdomain sends same-site requests (which `SameSite=Strict` allows) or sets a cookie for `example.com` with the BFF's cookie name to fix Asha into Mallory's session ([[08 - Open Redirects, Fixation, Hijacking and Replay]]) |
| T4 | B1, B2; S | **Login CSRF and code injection.** Mallory completes a login as herself, stops before the callback, and makes Asha's browser deliver Mallory's `code` and `state` to `/callback`. Asha is now signed in as Mallory and may upload data into Mallory's account ([RFC 9700 §4.7](https://www.rfc-editor.org/rfc/rfc9700#section-4.7), §4.5) |
| T5 | B5; I, then S | **Cookie forwarding.** A pass-through proxy forwards the browser's `Cookie` header to the API. The API operator, or anyone reading the API's logs, replays the cookie at the BFF and becomes Asha |
| T6 | B5; I, E | **Proxy steering.** A route that builds the upstream URL from the request (a path segment, a query parameter, `Host` or `X-Forwarded-Host`) sends Asha's access token to a host Mallory controls, or to an API endpoint the SPA was never meant to reach (RFC 10017 §6.1.3.6) |
| T7 | B4; I | **Session-store theft.** A backup, a replica, a debug endpoint or a memory dump exposes every session's refresh token |
| T8 | B4, B3; S | **Client credential theft.** The client secret leaks from an environment variable, a CI (continuous integration) log or an image layer. Combined with T7, or with a code stolen from logs or a `Referer` header, it yields tokens. Hydra does not enforce PKCE (Proof Key for Code Exchange) by default (`oauth2.pkce.enforced` is `false`), so a stolen code plus the secret may be enough ([[03 - Authorization Code Flow with PKCE]]) |
| T9 | B1, B3; R, E | **Logout that revokes nothing.** The BFF deletes its session but leaves the refresh token valid at Hydra. A Hydra logout does not revoke tokens either ([[08 - Logout in Hydra]]). Any copy of the refresh token taken earlier keeps working |
| T10 | B3; D | **Self-inflicted reuse detection.** Two BFF replicas, or two parallel requests in one replica, refresh with the same refresh token. Hydra treats the second as reuse and revokes the whole grant, logging Asha out ([[05 - Refresh Tokens and Rotation]]) |
| T11 | B2, B3; S, I | **Authorization server mix-up.** A BFF that supports several authorization servers is tricked into sending a code from one to another ([RFC 9700 §4.4](https://www.rfc-editor.org/rfc/rfc9700#section-4.4)). Hydra v26.2.0 does not return the RFC 9207 `iss` parameter in authorization responses, so the BFF cannot use that defence with Hydra |
| T12 | B6; E, I | **Admin port reachable.** The API introspects on Hydra's admin port. Anything else that can reach that port can also create clients, accept login requests and revoke sessions |
| T13 | B5, B1; I | **Logging and privacy.** The BFF sees every request and response; logs with `Authorization` or `Cookie` headers, or full bodies, become a token and data store with weaker protection (RFC 10017 §6.1.3.4) |
| T14 | B5; D | **Rate limits keyed by IP.** Every user's request reaches the API from the BFF's few addresses, so a per-IP limit at the API throttles everyone because of one abusive client (RFC 10017 §6.1.3.5) |

## 5. Impact

| ID | If the attack succeeds |
|---|---|
| T1 | Mallory acts as Asha through every BFF route for as long as the page stays open: reads reports, triggers actions. She cannot carry tokens away |
| T2 | State-changing actions in Asha's name, without her knowledge |
| T3 | Same as T2 from a same-site origin; with fixation, Asha works inside Mallory's session and her data lands in Mallory's account |
| T4 | Asha is signed in as Mallory. Anything she saves is Mallory's to read |
| T5 | Full session hijack: the replayed cookie works from any machine until the BFF session ends (verified below) |
| T6 | Asha's access token in Mallory's hands, usable against every API in its audience until it expires; or access to API endpoints the BFF should never expose |
| T7 | Refresh tokens for every user. With the client credential (T8), access for weeks. Without it, nothing (verified below) |
| T8 | Combined with T7: tokens for every user. Combined with a stolen code and no PKCE: tokens for that user |
| T9 | Logout is cosmetic: the user believes the session is over, Mallory's copy of the refresh token still mints tokens (verified below) |
| T10 | Random logouts under load, support tickets, and alerts that cry wolf, which trains people to ignore the real reuse alert |
| T11 | Mallory obtains a code or token meant for an honest authorization server |
| T12 | Total compromise of the authorization server's decisions: arbitrary clients, accepted logins, revoked sessions |
| T13 | Tokens, cookies and personal data in log storage, readable by everyone with log access |
| T14 | Availability loss for all users |

## 6. Controls

Each control says where it runs. "BFF" means the BFF enforces it; "Hydra" means the authorization server does; "network" means it is a deployment rule.

| ID | Controls |
|---|---|
| T1 | Browser: a strict Content Security Policy with nonces, no third-party scripts in the app origin or Subresource Integrity on the ones you keep ([[07 - XSS, Clickjacking and CSP]]). BFF: expose only the routes the SPA needs, per method; require step-up authentication for sensitive actions ([[05 - Step-Up Authentication Challenge]]); per-session rate limits and anomaly detection, which RFC 10017 says the BFF is "the ideal place" for (§6.1.4.1) |
| T2 | BFF: cookie `SameSite=Strict`; every route requires a static custom header (`X-BFF: 1`), so any cross-origin call needs a CORS (cross-origin resource sharing) preflight that the BFF never approves (RFC 10017 §6.1.3.3.2: "the BFF MUST ensure that every incoming request carries this static header"); no CORS headers on BFF routes |
| T3 | BFF: the `__Host-` prefix (no `Domain`, `Path=/`, `Secure`), which a sibling subdomain cannot set or overwrite; a new session identifier at every login; the custom-header rule from T2 also stops same-site cross-origin requests because they need a preflight. Network: remove dangling DNS records for subdomains |
| T4 | BFF: `state` bound to the browser that started the login (a short-lived `__Host-` login cookie, compared at `/callback`), PKCE with S256 on every request; Hydra: `oauth2.pkce.enforced: true` |
| T5 | BFF: build a fresh outbound request with only the headers the API needs. RFC 10017 describes the expected behaviour: "The BFF removes the cookie from the request, attaches the user's access token to the request, and forwards it" (§6.1.1) |
| T6 | BFF: an explicit allow-list mapping method and path to one upstream URL. RFC 10017: "the BFF MUST enforce strict outbound request controls by validating destination hosts before forwarding requests" (§6.1.3.6). Hydra: audience-restricted access tokens, so a leaked token is useful only at its intended API ([RFC 9700 §2.3](https://www.rfc-editor.org/rfc/rfc9700#section-2.3)) |
| T7 | BFF: encrypt tokens at rest with a key that is not stored with the data; keep the session store on a private network with its own credentials; no debug endpoints in production. Hydra: refresh token rotation with reuse detection (on by default), so a stolen refresh token used by Mallory ends the grant when the BFF next refreshes |
| T8 | BFF: `private_key_jwt` client authentication with the key in a secret manager or hardware module (RFC 10017 §6.1.3.7, [RFC 9700 §2.5](https://www.rfc-editor.org/rfc/rfc9700#section-2.5)); never a hand-chosen secret ([[15 - API Keys and Service Credentials]]). Hydra: `oauth2.pkce.enforced: true` so a stolen code alone is useless |
| T9 | BFF: logout revokes the refresh token at Hydra with RFC 7009 revocation, which also ends access tokens of the same grant (verified below); then ends the Hydra login session with RP-initiated logout (the relying party sends the browser to Hydra's logout endpoint); session lifetime no longer than the refresh token's (RFC 10017 §6.1.2.2) |
| T10 | BFF: one refresh at a time per session (a lock or single-flight per session ID, shared across replicas through the session store); Hydra: `oauth2.grant.refresh_token.rotation_grace_period` only if you cannot serialise refreshes, accepting a short replay window ([[05 - Refresh Tokens and Rotation]]) |
| T11 | BFF: one authorization server, or a distinct redirect URI per authorization server ([RFC 9700 §4.4.2.2](https://www.rfc-editor.org/rfc/rfc9700#section-4.4.2.2)) |
| T12 | Network: Hydra's admin port reachable only from the login and consent app and the resource servers that introspect, through a NetworkPolicy or equivalent; never routed from outside ([[11 - Trust Boundaries and Threat Modeling Basics]]) |
| T13 | BFF and API: log session and key identifiers, never cookie or `Authorization` values; no body logging on routes that carry personal data |
| T14 | BFF: its own per-user rate limits; API: limits keyed by token subject or client, not by source address |

## 7. Detection signals

| ID | What you would see |
|---|---|
| T1 | A burst of BFF calls from one session outside the SPA's normal sequence; CSP violation reports; calls to routes the SPA rarely uses |
| T2, T3 | BFF `403` responses for missing `X-BFF` headers; a login cookie or session cookie arriving without a matching server-side record |
| T4 | `/callback` failures with "state mismatch" (the run below logs them); one account receiving sign-ins from many unrelated browsers |
| T5 | Session cookie names found in API or proxy logs (search for `__Host-bff_session=`); one BFF session used from two networks |
| T6 | Outbound connections from the BFF to hosts outside the allow-list (egress logs); `404` from the BFF's allow-list on unusual paths |
| T7, T8 | **Refresh failures with `invalid_grant` at the BFF**: with rotation, a stolen refresh token used by Mallory makes the legitimate refresh fail. Treat that log line as a security event, not a routine error. Also token requests for the BFF's client from addresses other than the BFF's |
| T9 | Refresh grants used after the user's logout time; active refresh tokens for users with no BFF session |
| T10 | Reuse-detection logouts clustered at deploy time or under load, from many users at once (a real theft is usually one user) |
| T11 | Token endpoint errors for codes the BFF believed came from another authorization server |
| T12 | Admin API requests from sources other than the known callers |
| T13 | Secret scanners or log searches finding `ory_at_`, `ory_rt_` or cookie values |
| T14 | `429` responses from the API to the BFF affecting many users at once |

## 8. Residual risks

- **Client hijacking (T1) remains.** It is "inherent to the nature of browser-based applications" (RFC 10017 §6.1.4.1). The BFF limits it to the open page and to its route list; CSP reduces the chance; nothing removes it.
- **A compromised BFF host has everything.** Tokens, the client credential and the proxy live in one process. Encryption at rest helps against copies of the store, not against code running in the BFF. Reuse detection limits refresh-token theft to one race; access tokens already issued stay valid until they expire (Hydra's default is one hour) or someone notices and revokes them.
- **Opaque access tokens depend on introspection.** The resource server sees revocation immediately, but only because it calls Hydra on every request (or caches briefly). If you switch Hydra to JWT access tokens, revoked tokens keep working at the API until `exp` ([[10 - Tokens vs Sessions]]).
- **No sender-constrained tokens with Hydra.** Hydra v26.2.0 implements neither DPoP (Demonstrating Proof of Possession) nor mutual-TLS-bound tokens ([[04 - Sender-Constrained Tokens - DPoP and mTLS]]), so a leaked access token is a bearer token wherever its audience allows.
- **Same-site siblings.** `SameSite=Strict` does not separate `app.example.com` from `old.example.com`. The custom header and `__Host-` prefix close the known paths; an XSS on a sibling origin is still a powerful starting point.
- **Accepted by:** the application owner, recorded with the date and the review that accepted it.

## Verifying the model: a BFF in front of Hydra

The script runs Ory Hydra v26.2.0 with the toy login and consent app shared by the OAuth chapters, a BFF and a reports API, all on `127.0.0.1` (the browser side uses `localhost`, which curl and browsers treat as a secure context, so `__Host-` cookies work over plain HTTP). curl plays Asha's browser and Mallory. The BFF is a confidential Hydra client using the authorization code flow with PKCE, keeps tokens in an in-memory session store and has:

- `/bff/api/reports`: an allow-listed route that requires `X-BFF: 1` and builds a fresh request to the API;
- `/naive/*`: a pass-through route built on Go's `httputil.ReverseProxy`, the kind of shortcut that appears in real code;
- `/bff/logout`, which deletes the session and, with `?revoke=1`, also revokes the refresh token at Hydra;
- `/debug/store`, which stands for a leaked copy of the session store.

The BFF's access tokens live 8 seconds (a per-client lifespan) so that refresh happens during the run. The code is in `demos/08-threat-models/06-bff/` (`main.go`, `run.sh`, `hydra.yml`); the key parts of `main.go`, abridged (locking and error handling left out; Go 1.27.4, standard library only):

```go
// Allow-list of browser-facing routes: method and path map to exactly one upstream URL (RFC 10017 §6.1.3.6).
var routes = map[string]string{"GET /bff/api/reports": "/reports"}

// in the /bff/api/ handler, after the allow-list, X-BFF and session checks:
out, _ := http.NewRequest(r.Method, apiURL+target, nil) // a fresh request: no browser cookies or headers cross over
out.Header.Set("Authorization", "Bearer "+at)

// the naive pass-through route:
naive := httputil.NewSingleHostReverseProxy(upstream)
mux.HandleFunc("/naive/", func(w http.ResponseWriter, r *http.Request) {
	// ... session and X-BFF checks ...
	r.URL.Path = strings.TrimPrefix(r.URL.Path, "/naive")
	r.Header.Set("Authorization", "Bearer "+at) // everything else, including Cookie, is passed through
	naive.ServeHTTP(w, r)
})

// accessToken refreshes inline when the access token has expired (RFC 10017 §6.1.2.2):
t, code := tokenRequest(url.Values{"grant_type": {"refresh_token"}, "refresh_token": {s.RT}})
if t.AccessToken == "" {
	delete(b.sessions, sid)
	logger.Printf("[bff] refresh for %s failed: HTTP %d %s -> session ended (ALERT: possible refresh token theft)", s.User, code, t.Error)
	return "", false
}
```

> [!warning] Toy code
> The session store is a map, `/debug/store` exists only to simulate a leak, the BFF serves plain HTTP on `localhost`, and the ID token is decoded without verification because it arrives directly from Hydra's token endpoint in this local setup. Use a maintained OAuth library, TLS and an encrypted store in a real BFF.

The steps of `run.sh` (abridged; `browse` is the shared helper that follows Hydra's redirects through the login and consent app):

```bash
signin() { # curl plays Asha's browser: BFF /login -> Hydra -> login and consent -> BFF /callback
  loc=$(curl -s -o /dev/null -w '%{redirect_url}' -c "$JAR" -b "$JAR" $BFF/login)
  fin=$(browse "$loc"); curl -s -c "$JAR" -b "$JAR" "$fin"
}
# 1. Asha signs in; Mallory's callback URL is opened in Asha's browser (login CSRF)
# 2. allowed route, missing X-BFF header, route not on the allow-list
# 3. /naive/reports; read the Cookie header from the API's log; replay it at the BFF without Asha's jar
# 4. read the refresh token from /debug/store; refresh without and with the client secret; call the API
# 5. sleep 8; Asha's next call makes the BFF refresh with the token Mallory already used
# 6. sign in again; POST /bff/logout; introspect the old tokens; try the refresh token
# 7. sign in again; POST /bff/logout?revoke=1; introspect; try the refresh token
```

Output (Ory Hydra v26.2.0, Go 1.27.4, curl 8.14.1, captured 2026-11-29; a second run produced identical output apart from the random cookie, token and secret values):

```text
Hydra v26.2.0, go1.27.4, curl 8.14.1

== 1. Asha signs in through the BFF (authorization code + PKCE, BFF is a confidential client)
  callback -> HTTP 303, Location: http://localhost:22303/
  cookies the browser holds for localhost:
    __Host-bff_session  secure=TRUE  value=DHsU3lcJjv...
  check session: {"active":true,"user":"asha"}
  login CSRF: Mallory signs in as herself in her own browser but stops before the callback,
  then makes Asha's browser open her callback URL (her code and state):
  GET /callback?code=<Mallory's>&state=<Mallory's>  HTTP 400  state mismatch

== 2. Calls through the BFF: allowed route, missing custom header, route not on the allow-list
  GET /bff/api/reports   X-BFF: 1   HTTP 200  {"report":"daily","for":"asha"}
  GET /bff/api/reports   no header  HTTP 403  missing X-BFF header
  GET /bff/api/admin     X-BFF: 1   HTTP 404  404 page not found

== 3. A pass-through route built on httputil.ReverseProxy forwards the browser's cookie to the API
  GET /naive/reports     X-BFF: 1   HTTP 200  {"report":"daily","for":"asha"}
  what the API received (api.log): __Host-bff_session=DHsU3lcJjv9...
  anyone who reads the API's logs replays that cookie at the BFF, from another machine:
  GET /bff/api/reports   (leaked cookie only)  HTTP 200  {"report":"daily","for":"asha"}
  the allow-listed route sent the API no cookie: 2 of 3 successful API calls arrived without one

== 4. Mallory obtains a copy of the BFF's session store (backup, memory dump, debug endpoint)
  refresh token in the store: ory_rt_3rF7DhC...  (stored in plaintext by this BFF)
  refresh with it, no client secret:      invalid_client
  refresh with it plus the leaked secret: tokens issued (access ory_at_X4BVGlC..., refresh ory_rt_hUGIbdA...)
  Mallory calls the API directly:         HTTP 200  {"report":"daily","for":"asha"}

== 5. Asha's access token expires (8 s); her next call makes the BFF refresh with the refresh token Mallory already used
  GET /bff/api/reports   X-BFF: 1   HTTP 401  session ended, sign in again
  Mallory's tokens afterwards: access inactive, refresh inactive

== 6. Logout that only deletes the BFF session
  POST /bff/logout           HTTP 200  local session deleted only
  Asha's cookie afterwards:  HTTP 401  no session
  at Hydra: refresh token active, access token active
  a copy of the refresh token (plus secret) still mints tokens: yes

== 7. Logout that also revokes the refresh token at Hydra (RFC 7009)
  POST /bff/logout?revoke=1  HTTP 200  local session deleted, refresh token revoked at Hydra (HTTP 200)
  at Hydra: refresh token inactive, access token inactive
  a copy of the refresh token (plus secret): invalid_grant

== BFF log
[bff] GET /callback -> session for asha, tokens kept server-side (access ory_at_Owp0sYM..., refresh ory_rt_3rF7DhC...)
[bff] GET /callback -> 400 (state does not match this browser's login cookie)
[bff] GET /bff/api/reports -> 403 (missing X-BFF header)
[bff] GET /bff/api/admin -> 404 (not on the route allow-list)
[bff] refresh for asha failed: HTTP 400 invalid_grant -> session ended (ALERT: possible refresh token theft)
[bff] GET /callback -> session for asha, tokens kept server-side (access ory_at_r3x6bPu..., refresh ory_rt_b7dUEpg...)
[bff] POST /bff/logout user=asha -> local session deleted only
[bff] GET /callback -> session for asha, tokens kept server-side (access ory_at_Ljv0b6_..., refresh ory_rt_4QEURbd...)
[bff] POST /bff/logout user=asha -> local session deleted, refresh token revoked at Hydra (HTTP 200)

== API log (cookie values shortened)
[api] GET /reports -> 200 sub=asha  Cookie header received: none
[api] GET /reports -> 200 sub=asha  Cookie header received: __Host-bff_session=DHsU3lcJjv...
[api] GET /reports -> 200 sub=asha  Cookie header received: none
[api] GET /reports -> 200 sub=asha  Cookie header received: none
```

### Reading the output

- **Step 1 (T4).** Asha's browser holds one cookie, `__Host-bff_session`, `HttpOnly` and `Secure`; no token reached it. Mallory's callback URL carried a valid code from Hydra, but its `state` did not match a login started in Asha's browser, so the BFF refused it with `400` and never redeemed the code. Without the login cookie comparison, Asha would have been signed in as Mallory.
- **Step 2 (T2, T6).** The allow-listed route worked with the custom header, failed with `403` without it (a cross-site form cannot add the header, and a cross-origin script would need a preflight), and a path outside the list returned `404` instead of being forwarded with Asha's token.
- **Step 3 (T5), the central finding.** The pass-through route worked, so a functional test would pass. But the API's log shows that `httputil.ReverseProxy` forwarded the browser's `Cookie` header, including the BFF session cookie. Replaying that value at the BFF from a clean client returned Asha's report: a full session hijack by whoever runs or reads the API. The allow-listed route, which builds a fresh request, sent no cookie (two of the three successful calls at that point; the third was the naive one).
- **Step 4 (T7, T8).** The refresh token from the stolen store was useless on its own: Hydra answered `invalid_client` because the BFF is a confidential client and the refresh needs its credential ([RFC 9700 §2.2.2](https://www.rfc-editor.org/rfc/rfc9700#section-2.2.2): RFC 6749 "already mandates that refresh tokens for confidential clients can only be used by the client for which they were issued"). With the leaked secret as well, Mallory got fresh tokens and read the report directly from the API.
- **Step 5 (detection).** When Asha's access token expired, the BFF refreshed with the refresh token Mallory had already used. Hydra rejected it with `invalid_grant` and revoked the whole grant: Mallory's new access and refresh tokens became inactive. This is the rotation behaviour RFC 9700 §4.14.2 describes, and it is the detection signal for T7: the BFF's log line is the alert. The cost is that Asha must sign in again.
- **Step 6 (T9).** Deleting the BFF session ended Asha's cookie, but at Hydra both tokens were still active and a copy of the refresh token still minted new tokens. Logout was cosmetic for anyone holding a copy.
- **Step 7 (T9, fixed).** Revoking the refresh token at Hydra made both the refresh token and the access token of the same grant inactive, and the copy failed with `invalid_grant`.

Random values: cookie and token values, the client secret and the session identifiers. Everything else was identical across two runs.

## How it looks in Ory

| Concern | Ory v26.2.0 behaviour | Consequence for the BFF |
|---|---|---|
| Confidential client | Hydra supports `client_secret_basic`, `client_secret_post` and `private_key_jwt`; not `client_secret_jwt` or mutual TLS ([[15 - API Keys and Service Credentials]]) | Prefer `private_key_jwt` for the BFF (T8) |
| PKCE | Accepted with S256 only, but not enforced unless `oauth2.pkce.enforced: true` ([[04 - Authorization Code with PKCE in Hydra]]) | Turn enforcement on; the BFF always sends PKCE (T4, T8) |
| Refresh tokens | Rotated on every use; reuse revokes the grant; lifetime restarts at each rotation (sliding), default `ttl.refresh_token` 720h ([[05 - Refresh Tokens and Rotation]]) | Reuse detection gives you T7's detection signal; set the BFF session lifetime to match; serialise refreshes (T10) |
| Revocation | `POST /oauth2/revoke` with client authentication; revoking the refresh token also ended the access token of the same grant in the run above | The BFF's logout must call it (T9) |
| Logout | RP-initiated logout ends Hydra's login session; it revokes no tokens ([[08 - Logout in Hydra]]) | Revoke tokens yourself, then log out at Hydra |
| Access tokens | Opaque by default, introspected on the admin port; JWT optional with `typ` `JWT` and the `scp` claim ([[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]]) | Opaque keeps revocation immediate; isolate the admin port (T12) |
| Mix-up defence | No RFC 9207 `iss` in authorization responses | Single authorization server, or distinct redirect URIs (T11) |
| Sender constraint | No DPoP, no mTLS-bound tokens | Residual risk |

**Kratos as the alternative.** RFC 10017 itself warns that "Too often, simple applications are made needlessly complex by using OAuth to replace the concept of session management" (§7.1). When the SPA and its APIs live on one site, the Ory answer is no BFF at all: the browser holds the Kratos session cookie, and the gateway checks it with Kratos (through Oathkeeper or Envoy's external authorization) before forwarding to the APIs ([[03 - Edge Authentication Patterns]], [[01 - Single Web App with Kratos Only]]). The threats then become those of [[02 - Threat Model - Session Cookies]]. Two Kratos specifics carry over: its session cookie defaults to `SameSite=Lax`, not `Strict`, so CSRF defences stay necessary; and Kratos has no idle timeout, so the gateway or app must implement one if needed ([[05 - Sessions, Cookies and Tokens in Kratos]]).

**Kratos as a token store.** If the BFF needs a social provider's tokens (for example to call GitHub's API for the user), Kratos stores the provider's initial tokens and its admin API returns them decrypted with `include_credential=oidc` ([[07 - Social Sign-In and Account Linking]]). That makes the Kratos admin API part of A2: protect it exactly like the BFF's session store.

## In the homelab

Every homelab tool sits under `sanskararora.in`, so the capstone's gateway options fit RFC 10017 §7.1: the browser carries a session and the gateway checks it ([[10 - Tokens vs Sessions]], [[02 - Capstone Architecture Options and Trust Boundaries]]). None of those options puts a BFF in front of a browser app; which option to build is your decision. If you later build a browser app that must call an API on another site with OAuth tokens, this model applies; the decisions it would raise (where the session store lives, how the client key is stored, which routes are allowed) are yours to make at that point.

## Security review checklist

- [ ] The BFF is a confidential client, preferably with `private_key_jwt`; the credential lives in a secret manager, not in the image or the repository.
- [ ] Every login uses the authorization code flow with PKCE S256, and `state` is bound to the browser that started it; Hydra has `oauth2.pkce.enforced: true`.
- [ ] The session cookie is `__Host-`, `Secure`, `HttpOnly`, `SameSite=Strict`, with a new identifier at each login.
- [ ] Every BFF route requires the static custom header; no route sends CORS headers.
- [ ] Routes are an explicit allow-list by method and path; outbound requests are built fresh, with no browser cookies or headers copied across.
- [ ] Tokens at rest are encrypted with a key held outside the store; there are no debug endpoints in production.
- [ ] Logout revokes the refresh token at Hydra, then ends the Hydra session.
- [ ] Refreshes are serialised per session across replicas.
- [ ] `invalid_grant` on refresh raises a security event; cookie and token values never appear in logs.
- [ ] Hydra's admin port is reachable only from the components that need it.
- [ ] Access tokens are audience-restricted to the APIs the BFF calls.
- [ ] A CSP with nonces is deployed on the SPA's origin, with reports collected.

## Key takeaways

- A BFF removes tokens from the browser, but it concentrates them, plus the client credential and a proxy, in one server. That server is now the asset.
- Client hijacking through malicious script remains in every browser architecture; the BFF only limits it to the open page and to its routes.
- A pass-through proxy that forwards the browser's `Cookie` header hands full session hijacking to whoever runs or reads the API. Build every outbound request fresh, from an allow-list.
- A stolen refresh token is useless to Mallory without the BFF's client credential, and with Hydra's rotation its use is detectable: the BFF's next refresh fails with `invalid_grant`. Treat that as an alert.
- Logout must revoke the refresh token at Hydra. Deleting the BFF session, or logging out at Hydra, leaves the tokens valid.
- With Hydra specifically: enforce PKCE, isolate the admin port, prefer `private_key_jwt`, serialise refreshes, and accept that there is no DPoP or mTLS binding.
- For a single-site app, the simpler and stronger design is no OAuth in the browser path at all: a Kratos session checked at the gateway.

## Common misconceptions

- **"With a BFF, XSS no longer matters."** Malicious script still acts as the user through the BFF while the page is open. The BFF prevents token theft, not misuse.
- **"`SameSite=Strict` is enough CSRF protection."** It does not separate same-site origins such as a taken-over subdomain. The custom header, which forces a preflight for any cross-origin call, closes that gap.
- **"A reverse proxy library is a BFF."** A generic proxy forwards what it receives, including the session cookie, to whatever upstream it is told. A BFF translates a cookie into a token for a fixed set of destinations.
- **"Deleting the session is logging out."** The tokens behind the session live at the authorization server, and copies keep working until they are revoked there.
- **"A leaked refresh token is game over."** For a confidential client it also needs the client credential, and with rotation its use by two parties is detected and stops the grant.
- **"Refresh failures are routine errors."** Some are; an `invalid_grant` on a refresh token that the BFF has never used before is the clearest theft signal the system produces.

## Self-check questions

1. Which three attack scenarios from RFC 10017 does a BFF mitigate, and which one does it not?
2. In step 3 of the run, why did the replayed cookie work from a client that had never logged in?
3. In step 4, why did the refresh token alone fail, and what did Mallory need in addition?
4. What did Hydra do in step 5, and why is that both a defence and a detection signal?
5. Why does `SameSite=Strict` not stop an attacker on `old.example.com`, and which control does?
6. What must a BFF's logout do at Hydra, and what does Hydra's own logout leave untouched?
7. Two BFF replicas refresh the same session at the same moment. What happens with Hydra's defaults, and what are the two ways to fix it?

> [!success]- Answers
> 1. It mitigates single-execution token theft, persistent token theft, and acquisition and extraction of new tokens (§6.1.4.2): there are no tokens in the browser, and a confidential client means a stolen code cannot be exchanged. It does not mitigate proxying requests via the user's browser, which leads to client hijacking (§6.1.4.1).
> 2. The BFF session cookie is a bearer credential. `httputil.ReverseProxy` copied it into the request to the API, the API logged it, and presenting it at the BFF is indistinguishable from Asha's browser presenting it. `HttpOnly` and `Secure` protect the cookie inside the browser, not after the BFF forwards it.
> 3. The BFF is a confidential client, and RFC 6749 binds refresh tokens of confidential clients to that client, so the refresh request must carry client authentication. Hydra answered `invalid_client`. Mallory needed the BFF's client secret too.
> 4. Hydra saw a refresh token that had already been used, refused it with `invalid_grant`, and revoked the grant, so Mallory's new tokens stopped working. It is a defence because the attack ends, and a detection signal because the BFF's refresh failure is logged and can raise an alert.
> 5. `old.example.com` and `app.example.com` are the same site, so `SameSite=Strict` cookies are sent on its requests. The required custom header (`X-BFF: 1`) means any request from another origin needs a CORS preflight, which the BFF does not approve; the `__Host-` prefix stops it from overwriting the cookie.
> 6. Revoke the refresh token with `POST /oauth2/revoke` (which also ended the access token of the same grant in the run), then perform RP-initiated logout. Hydra's logout ends its login session but revokes no access tokens, refresh tokens or consent.
> 7. The second refresh presents a token that the first already rotated, Hydra treats it as reuse and revokes the grant, and the user is logged out. Fix it by serialising refreshes per session across replicas, or by setting `oauth2.grant.refresh_token.rotation_grace_period` and accepting a short replay window.

## Exercises

1. Add a `?url=` parameter to the naive route that picks the upstream host, start a listener on another port playing `evil.example`, and show that Asha's access token arrives there (T6). Then add the allow-list check and rerun.
2. Encrypt the `RT` field in the demo's session store with AES-GCM under a key passed in an environment variable. Rerun step 4: what does Mallory now need, and is the key in the same place as the client secret?
3. Switch the BFF to `private_key_jwt` using the `assert` tool from [[15 - API Keys and Service Credentials]], and rerun step 4. What replaces "the leaked secret"?
4. Fire two `/bff/api/reports` calls at the same moment just after the access token expires, and observe T10. Add a per-session mutex around the refresh and confirm it fixes the problem in one process. What extra is needed for two replicas?
5. Write a detection rule for your log system that alerts on the BFF's `refresh ... failed: HTTP 400 invalid_grant` line, and decide what the on-call engineer should do when it fires ([[12 - Incident Response for Identity]]).

## What changed in your mental model?

Before: a BFF is the secure answer for SPAs, so once you have one, token security is done. After: a BFF moves the risk from the browser to a server, where it is easier to defend but also more concentrated. Its new assets (the session store, the client credential, the proxy) need their own controls, and the most damaging bugs are ordinary proxy bugs, such as forwarding the cookie, rather than OAuth bugs. The authorization server is part of the design: rotation gives you a theft signal, revocation must be called explicitly, and Hydra's admin port is part of the attack surface.

## Can you explain this to a teammate?

Your teammate built the BFF with a generic reverse proxy "because it is only a few lines". In two minutes, using step 3 of the run, explain what the API team can now do with any user's session, and what the BFF should do instead. A good explanation names the `Cookie` header, bearer semantics, the RFC 10017 rule that the BFF removes the cookie and forwards only to allow-listed destinations, and the log search that would reveal the problem.

## Red-team this design

> The BFF for `app.example.com` uses a popular reverse-proxy middleware with the route `/api/{service}/*` forwarding to `https://{service}.internal.example.com/*`, adding the user's access token. Sessions are stored in Redis in plaintext, with the Redis password in the same Kubernetes Secret as the Hydra client secret, which the team chose as `app-bff-prod`. The session cookie is `bff_session` with `Domain=example.com` so that `admin.example.com` can share it, and `SameSite=Lax`. Logout deletes the Redis key. Refresh failures are logged at debug level. Hydra runs with default PKCE settings, and its admin port is exposed on the same Service as the public port so the API can introspect.

What can go wrong?

> [!success]- Discussion
> - **`/api/{service}/*` to `{service}.internal.example.com`:** proxy steering (T6). Any service name, including internal admin services, receives the user's access token; a crafted name may reach unintended hosts. Use a fixed allow-list of method, path and upstream.
> - **Generic middleware:** check whether it forwards `Cookie` and other browser headers (T5). Many do by default.
> - **Plaintext tokens in Redis, password next to the client secret:** one Secret read gives the store and the credential, which together mint tokens for every user (T7 plus T8). Encrypt tokens with a key held elsewhere, use `private_key_jwt`, and separate the secrets.
> - **Hand-chosen client secret:** guessable; Hydra accepts operator secrets as short as 6 characters. Generate it, or better, use a private key.
> - **`Domain=example.com`, no `__Host-` prefix, `SameSite=Lax`:** every subdomain receives and can overwrite the session cookie (T3), and top-level cross-site `GET` navigations carry it. Use `__Host-`, `Strict`, and give `admin.example.com` its own session.
> - **Logout deletes the Redis key only:** refresh tokens stay valid at Hydra (T9). Revoke them.
> - **Refresh failures at debug level:** the one signal of refresh token theft is invisible (T7 detection).
> - **Default PKCE settings:** not enforced; enable `oauth2.pkce.enforced`.
> - **Admin port on the public Service:** anything that reaches the Service reaches the unauthenticated admin API (T12). Separate Services and a NetworkPolicy.

## Common interview and system-design question

*"Design the authentication architecture for a single-page app that calls third-party APIs, and threat-model it."* A strong answer chooses a BFF per RFC 10017 and justifies it by what malicious JavaScript can take in each architecture. It draws the boundaries (browser, BFF, authorization server, stores, APIs, sibling subdomains) and walks the main vectors: client hijacking (inherent, limited with CSP and a narrow route list), CSRF (`SameSite=Strict` plus a custom header), login CSRF (`state` bound to the browser, PKCE), proxy abuse (allow-list, fresh outbound requests, no cookie forwarding), store and credential theft (encryption, `private_key_jwt`, rotation with reuse detection as the alarm), and logout (revoke at the authorization server). It names detection signals and residual risks, and it notes that for a single-site app a plain session cookie checked at a gateway is simpler and at least as safe.

## What to build next

Do exercises 1 and 4: proxy steering and concurrent refresh are the two BFF bugs most often found in real reviews. Then read [[07 - Threat Model - Machine-to-Machine Services]], which follows the access token past the BFF into service-to-service calls.

**Next:** [[07 - Threat Model - Machine-to-Machine Services]]
