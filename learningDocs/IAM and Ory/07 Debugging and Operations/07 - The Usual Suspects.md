#iam-ory #ops #kratos

# The usual suspects

> [!abstract] What you will learn
> - The seven causes behind most identity failures in a new deployment: cookie domain and path, CORS (cross-origin resource sharing), CSRF (cross-site request forgery), redirect URI mismatch, issuer and audience mismatch, clock skew, and JWKS caching.
> - For each one, the exact symptom it produces in the browser, in Kratos or Hydra, and in your API, so you can recognise it from one line of evidence.
> - Why "the server returned 200 but the app says it failed" is almost always CORS, and why "logged in at the IdP but not in the app" is almost always cookie scope.
> - The rules that decide each outcome, taken from the standards (RFC 6265 cookies, the Fetch standard's CORS check, RFC 9700 redirect matching, RFC 7519 time claims, OpenID Connect key rotation) and from the Ory v26.2.0 source.
> - A real reproduction of all seven against Kratos and Hydra, with headless Chrome for the browser cases and a small Go API for the token cases.
> - A triage order that finds the right suspect in minutes instead of hours.

## The problem

Identity bugs have a small number of causes and a large number of disguises. A cookie scoped to the wrong host shows up as "login works but the app says I am logged out", as a CSRF error on a custom UI, or as an endless redirect loop. A key rotation shows up as a burst of 401s from one API and nothing anywhere else. Each disguise sends people to the wrong component, and the hours go into reading the code of the component that is working correctly.

The way out is to know the suspects by their fingerprints. This chapter takes the seven that cause most failures, reproduces each one against real Kratos and Hydra, and records exactly what it looks like from the browser, from Ory's logs and from the API. [[06 - Reading Ory Logs and Errors]] taught you to read the evidence. [[08 - Session Loss After Deployment and Other Production Surprises]] covers the failures that appear only after a deploy.

## The suspects at a glance

| Suspect | Fingerprint | Decided by |
|---|---|---|
| Cookie domain | Logged in at `auth.example.com`, logged out at `app.example.com`; custom UI gets CSRF errors on every flow | The `Domain` attribute and the host that set the cookie (RFC 6265 §5.3) |
| Cookie path | The cookie exists in DevTools but is never sent to the endpoint that needs it | The `Path` attribute (RFC 6265 §5.1.4) |
| CORS | The server logged 200, the browser's JavaScript got `TypeError: Failed to fetch` | The browser's CORS check (Fetch standard §4.10) |
| CSRF | Kratos returns 403 `security_csrf_violation` | Kratos's anti-CSRF cookie and token (`x/nosurfx`) |
| Redirect URI mismatch | Hydra's error page instead of your callback; `invalid_request` with "does not match any of the OAuth 2.0 Client's pre-registered redirect urls" | Exact string matching (RFC 9700 §2.1, §4.1.3) |
| Issuer or audience mismatch | Every token is rejected by one API, accepted by another | Your validator's `iss` and `aud` checks |
| Clock skew | Tokens rejected as "not yet valid" or "expired" on one host only | `exp`, `nbf`, `iat` and the verifier's clock (RFC 7519 §4.1.4, §4.1.5) |
| JWKS caching | After a key rotation, new tokens fail with "unknown kid" while old ones work | The verifier's key cache (OpenID Connect Core §10.1.1) |

## Cookies: domain and path

A cookie set without a `Domain` attribute is **host-only**: RFC 6265 says that when the domain attribute is empty the user agent must "Set the cookie's host-only-flag to true" and "Set the cookie's domain to the canonicalized request-host" ([§5.3](https://www.rfc-editor.org/rfc/rfc6265#section-5.3), step 6). A host-only cookie from `auth.example.com` is sent back only to `auth.example.com`, never to `app.example.com`. With `Domain=example.com` it is sent to every host under `example.com`. And if the server names a domain that the request host does not belong to, for example `Domain=example.com` on a response from `127.0.0.1`, the browser must "Ignore the cookie entirely" (same step). [[03 - Cookies in Depth]] explains these rules in full; here they are suspects.

The `Path` attribute narrows which requests carry the cookie. A request path matches the cookie path only if they are identical or the cookie path is a prefix ending at a `/` boundary ([§5.1.4](https://www.rfc-editor.org/rfc/rfc6265#section-5.1.4)). A cookie with `Path=/app` is not sent to `/sessions/whoami`.

Kratos (v26.2.0) has two layers of cookie settings, both in `driver/config/config.go`:

- `cookies.domain`, `cookies.path`, `cookies.same_site`: the defaults for every cookie Kratos sets, including the anti-CSRF cookie. `cookies.domain` is empty by default, so Kratos's cookies are host-only.
- `session.cookie.domain`, `session.cookie.path`, and the other `session.cookie.*` keys: the session cookie only. Each falls back to the matching `cookies.*` value when it is not set (`SessionDomain` and `SessionPath`).

That layering matters for custom UIs. A server-rendered UI fetches each flow from Kratos and must forward the browser's cookies when it does ([[06 - CSRF]]). If the UI runs on `app.example.com` and Kratos's cookies are host-only on `auth.example.com`, the browser never sends Kratos's anti-CSRF cookie to the UI server, so the UI has nothing to forward.

## CORS

When JavaScript on `app.example.com` calls `fetch("https://auth.example.com/sessions/whoami", {credentials: "include"})`, the browser sends the request (with cookies, if `SameSite` allows) and then decides whether the script may read the response. The Fetch standard's CORS check fails unless `Access-Control-Allow-Origin` is present, and: "If the result of byte-serializing a request origin with request is not origin, then return failure." For credentialed requests it also requires `Access-Control-Allow-Credentials: true` ([Fetch §4.10 CORS check](https://fetch.spec.whatwg.org/#concept-cors-check)). A serialized origin has no path and no trailing slash, so `http://app.example.com:22612/` can never equal it.

The fingerprint follows: the server processed the request and logged a 200, and the browser reported a network error to the script. In Kratos, CORS for the public API is off by default and configured under `serve.public.cors`. Kratos uses `github.com/rs/cors` v1.11.1 (`cmd/daemon/serve.go`), whose `isOriginAllowed` lowercases the request's origin and compares it with each configured origin as a plain string. [[05 - CORS]] covers preflights and the full header set.

## CSRF

Kratos protects browser flows with an anti-CSRF cookie plus a matching token in the form ([[06 - CSRF]]). The token is easy to get right because Kratos puts it in the flow. The cookie is the usual suspect: whenever the cookie does not reach Kratos, or does not reach the UI server that fetches the flow, the flow fails with 403 `security_csrf_violation`. Kratos's `error.details.reject_reason` tells you which case you are in ([[06 - Reading Ory Logs and Errors]]). In practice, almost every CSRF error in a new deployment is a cookie-scope problem in disguise.

## Seeing it, part 1: the browser suspects

The first script, `browser.sh`, runs Kratos on `auth.example.com` and a small Go web app on `app.example.com`, both mapped to `127.0.0.1` with Chrome's `--host-resolver-rules`. The app plays a custom Kratos UI and a page that uses the session:

- `GET /registration?flow=...` fetches the registration flow from Kratos's public API, forwarding the browser's cookies, and renders an auto-submitting form that posts to Kratos.
- `GET /home` (Kratos's `default_browser_return_url`) logs which cookies arrived, calls `/sessions/whoami` server-side with them, and returns a page whose script calls `whoami` directly from the browser with `credentials: "include"` and reports the result back to the app.
- `GET /error` is Kratos's error UI.

Each scenario starts Kratos with the base configuration plus one or two overlay files, opens a fresh Chrome profile at Kratos's registration endpoint, and prints the app's log and Kratos's log line for the browser's `whoami` call.

The base `kratos.yml` (condensed excerpt: the admin listener, identity schema, login flow, password method, hasher, secrets and log settings are left out, and nested lists are written in YAML flow style; full file in `demos/07-ops/07-usual-suspects/`):

```yaml
dsn: memory
serve:
  public:
    base_url: http://auth.example.com:22610/
    host: 127.0.0.1
    port: 22610
selfservice:
  default_browser_return_url: http://app.example.com:22612/home
  allowed_return_urls: [http://app.example.com:22612/]
  flows:
    registration:
      ui_url: http://app.example.com:22612/registration
      after: {password: {hooks: [{hook: session}]}}
    error:
      ui_url: http://app.example.com:22612/error
cookies:
  domain: example.com
```

The overlays:

```yaml
# no-cookie-domain.yml: Kratos's default, host-only cookies
cookies:
  domain: ""
# cookie-domain.yml
session:
  cookie:
    domain: auth.example.com
# cookie-path.yml
session:
  cookie:
    path: /app
# cors.yml
serve:
  public:
    cors:
      enabled: true
      allowed_origins: ["http://app.example.com:22612"]
      allow_credentials: true
# cors-slash.yml: the same with "http://app.example.com:22612/"
```

The heart of the app's `/registration` handler (Go 1.27.4, standard library; full source in `app/main.go`):

```go
logger.Printf("GET /registration: cookies received by app.example.com: %s", cookieNames(r))
status, err := getJSON(*kratosBack+"/self-service/registration/flows?id="+r.URL.Query().Get("flow"),
	http.Header{"Cookie": r.Header.Values("Cookie")}, &flow)
if err != nil || status != 200 {
	logger.Printf("GET /registration: fetching the flow from Kratos: HTTP %d %s %q", status, flow.Error.ID, flow.Error.Details["reject_reason"])
	http.Error(w, "could not load flow", 500)
	return
}
```

and of the script `/home` returns:

```js
fetch("http://auth.example.com:22610/sessions/whoami", {credentials: "include"})
  .then(r => r.json().then(j => report("browser fetch to Kratos whoami: HTTP " + r.status + " " + ((j.identity || {}).traits || {}).email)))
  .catch(e => report("browser fetch to Kratos whoami: " + e.name + ": " + e.message));
```

The Chrome invocation in `browser.sh`:

```bash
timeout 15 google-chrome --headless=new --disable-gpu --no-first-run --user-data-dir="$profile" \
  --disable-features=HttpsUpgrades --host-resolver-rules="MAP *.example.com 127.0.0.1" \
  --virtual-time-budget=6000 --dump-dom "$url" >/dev/null 2>&1
```

Output (Kratos built from the v26.2.0 tag, Google Chrome 148.0.7778.178 headless, Go 1.27.4, captured 2026-11-29; two consecutive runs produced identical output):

```text
== B1. Kratos default: no cookies.domain, so its cookies are host-only on auth.example.com
   overlays: no-cookie-domain.yml; browser starts at http://auth.example.com:22610/self-service/registration/browser
   [app] GET /registration: cookies received by app.example.com: (none)
   [app] GET /registration: fetching the flow from Kratos: HTTP 403 security_csrf_violation "The HTTP Cookie Header is empty or not set."

== B2. cookies.domain: example.com, but session.cookie.domain: auth.example.com
   overlays: cookie-domain.yml; browser starts at http://auth.example.com:22610/self-service/registration/browser
   [app] GET /registration: cookies received by app.example.com: csrf_token_<hash>
   [app] GET /registration: flow loaded, form posts to http://auth.example.com:22610/self-service/registration
   [app] GET /home: cookies received by app.example.com: csrf_token_<hash>
   [app] GET /home: server-side whoami with those cookies: HTTP 401 
   [app] JS: browser fetch to Kratos whoami: TypeError: Failed to fetch
   [kratos] GET /sessions/whoami from Origin http://app.example.com:22612: HTTP 200, Access-Control-Allow-Origin: (none)

== B3. cookies.domain: example.com for all cookies, CORS off
   overlays: none; browser starts at http://auth.example.com:22610/self-service/registration/browser
   [app] GET /registration: cookies received by app.example.com: csrf_token_<hash>
   [app] GET /registration: flow loaded, form posts to http://auth.example.com:22610/self-service/registration
   [app] GET /home: cookies received by app.example.com: csrf_token_<hash>, ory_kratos_session
   [app] GET /home: server-side whoami with those cookies: HTTP 200 asha@example.com
   [app] JS: browser fetch to Kratos whoami: TypeError: Failed to fetch
   [kratos] GET /sessions/whoami from Origin http://app.example.com:22612: HTTP 200, Access-Control-Allow-Origin: (none)

== B4. Same, CORS on with the exact origin and credentials
   overlays: cors.yml; browser starts at http://auth.example.com:22610/self-service/registration/browser
   [app] GET /registration: cookies received by app.example.com: csrf_token_<hash>
   [app] GET /registration: flow loaded, form posts to http://auth.example.com:22610/self-service/registration
   [app] GET /home: cookies received by app.example.com: csrf_token_<hash>, ory_kratos_session
   [app] GET /home: server-side whoami with those cookies: HTTP 200 asha@example.com
   [app] JS: browser fetch to Kratos whoami: HTTP 200 asha@example.com
   [kratos] GET /sessions/whoami from Origin http://app.example.com:22612: HTTP 200, Access-Control-Allow-Origin: http://app.example.com:22612

== B5. CORS origin written with a trailing slash
   overlays: cors-slash.yml; browser starts at http://auth.example.com:22610/self-service/registration/browser
   [app] GET /registration: cookies received by app.example.com: csrf_token_<hash>
   [app] GET /registration: flow loaded, form posts to http://auth.example.com:22610/self-service/registration
   [app] GET /home: cookies received by app.example.com: csrf_token_<hash>, ory_kratos_session
   [app] GET /home: server-side whoami with those cookies: HTTP 200 asha@example.com
   [app] JS: browser fetch to Kratos whoami: TypeError: Failed to fetch
   [kratos] GET /sessions/whoami from Origin http://app.example.com:22612: HTTP 200, Access-Control-Allow-Origin: (none)

== B6. session.cookie.path: /app
   overlays: cookie-path.yml cors.yml; browser starts at http://auth.example.com:22610/self-service/registration/browser
   [app] GET /registration: cookies received by app.example.com: csrf_token_<hash>
   [app] GET /registration: flow loaded, form posts to http://auth.example.com:22610/self-service/registration
   [app] GET /home: cookies received by app.example.com: csrf_token_<hash>
   [app] GET /home: server-side whoami with those cookies: HTTP 401 
   [app] JS: browser fetch to Kratos whoami: HTTP 401 undefined
   [kratos] GET /sessions/whoami from Origin http://app.example.com:22612: HTTP 401, Access-Control-Allow-Origin: http://app.example.com:22612

== B7. Browser starts the flow on http://127.0.0.1:22610 instead of auth.example.com
   overlays: cors.yml; browser starts at http://127.0.0.1:22610/self-service/registration/browser
   [app] GET /registration: cookies received by app.example.com: (none)
   [app] GET /registration: fetching the flow from Kratos: HTTP 403 security_csrf_violation "The HTTP Cookie Header is empty or not set."
```

### Reading the output

**B1, host-only cookies with a UI on another host.** Kratos set its anti-CSRF cookie host-only on `auth.example.com`. The browser then followed Kratos's redirect to the UI on `app.example.com` and sent no cookies at all, so the UI forwarded nothing and Kratos refused to hand out the browser flow: 403 `security_csrf_violation`, "The HTTP Cookie Header is empty or not set." No user action can fix this. It is the most common first-day failure of a custom Kratos UI on a separate subdomain, and the fix is `cookies.domain` set to the shared parent domain, or the UI and Kratos on one host.

**B2, the session cookie scoped narrower than the app.** The anti-CSRF cookie now reaches the UI, so registration succeeds. But the session cookie is scoped to `auth.example.com`, so the app's `/home` received only `csrf_token_<hash>` and its server-side `whoami` got 401. Meanwhile the browser's own call to Kratos did carry the session (Kratos logged 200) and failed in JavaScript for an unrelated reason, CORS. Two suspects at once, each hiding the other: this is why you check cookies first and CORS second.

**B3, cookies fixed, CORS still off.** The app now receives `ory_kratos_session` and its server-side `whoami` returns Asha. The browser's direct call reached Kratos, carried the cookie, and was answered with 200, but without `Access-Control-Allow-Origin`, so the script saw only `TypeError: Failed to fetch`. That pair, "server 200, script network error", is the CORS fingerprint. curl would have shown a perfect 200 and taught you nothing.

**B4, CORS configured correctly.** Kratos echoed the exact origin in `Access-Control-Allow-Origin`, and the script read Asha's email.

**B5, one trailing slash.** Same as B4 except `allowed_origins` ends in `/`. rs/cors compares strings, the browser's `Origin` header never has a trailing slash, so no `Access-Control-Allow-Origin` was sent and the script failed again. Kratos's log shows a perfectly successful request. Nothing warns you at startup.

**B6, cookie path.** With `session.cookie.path: /app` the browser stored the session cookie but sent it neither to `/home` nor to Kratos's `/sessions/whoami`: both got 401. CORS was configured, so this time the script could read the 401. In DevTools the cookie is visible under Application, which makes this one confusing: always check the cookie's `Path` column next to its `Domain`.

**B7, mixed hostnames.** The browser started at `127.0.0.1` while Kratos's `base_url` and `cookies.domain` say `auth.example.com` and `example.com`. Kratos answered with `Set-Cookie: ...; Domain=example.com`, which the browser must ignore on a response from `127.0.0.1` (RFC 6265 §5.3 step 6). The result is identical to B1. The same happens with `localhost` versus `127.0.0.1` in local setups: pick one hostname and use it in every URL in the configuration and in the browser.

## Redirect URIs

Hydra compares the `redirect_uri` in an authorization request with the client's registered list as exact strings. RFC 9700 makes that a requirement: "authorization servers MUST utilize exact string matching except for port numbers in localhost redirection URIs of native apps" ([§2.1](https://www.rfc-editor.org/rfc/rfc9700#section-2.1)), and "the authorization server MUST ensure that the two URIs are equal; see Section 6.2.1 of [RFC3986], Simple String Comparison" ([§4.1.3](https://www.rfc-editor.org/rfc/rfc9700#section-4.1.3)). The exception comes from RFC 8252 §7.3: "The authorization server MUST allow any port to be specified at the time of the request for loopback IP redirect URIs" ([RFC 8252 §7.3](https://www.rfc-editor.org/rfc/rfc8252#section-7.3)). In Hydra the logic is `isMatchingRedirectURI` and `isMatchingAsLoopback` in `fosite/authorize_helper.go`. [[02 - Clients, Redirect URIs, Scopes and Lifetimes]] and [[08 - Open Redirects, Fixation, Hijacking and Replay]] explain why exact matching is a security control and not pedantry.

## Tokens: issuer, audience, clock and keys

An API that validates JWT (JSON Web Token) access tokens itself ([[13 - JWT Validation and Attacks]]) has four places to go wrong after the signature check:

- **Issuer.** `iss` must equal the expected issuer exactly. Hydra writes `urls.self.issuer` as configured, trailing slash included.
- **Audience.** `aud` must contain the API's identifier. Hydra only puts an audience into a token when the client asks for one with the `audience` parameter and the client is allowed it ([[03 - Resource Indicators and Audience]]).
- **Time.** `exp` and `nbf` are compared with the verifier's clock. RFC 7519 allows a margin: "Implementers MAY provide for some small leeway, usually no more than a few minutes, to account for clock skew" ([§4.1.4](https://www.rfc-editor.org/rfc/rfc7519#section-4.1.4), same wording in [§4.1.5](https://www.rfc-editor.org/rfc/rfc7519#section-4.1.5) for `nbf`).
- **Keys.** The verifier looks up the token's `kid` in the issuer's JSON Web Key Set (JWKS) and usually caches the set. OpenID Connect Core describes rotation: "The signer can begin using a new key at its discretion and signals the change to the verifier using the kid value. The verifier knows to go back to the jwks_uri location to re-retrieve the keys when it sees an unfamiliar kid value." ([OpenID Connect Core 1.0 §10.1.1](https://openid.net/specs/openid-connect-core-1_0.html#RotateSigKeys)). Hydra signs with a newly created key immediately ([[07 - Hydra JWKS and Key Rotation]]), so a verifier that never refetches breaks on the first rotation.

## Seeing it, part 2: the token suspects

The second script, `tokens.sh`, runs Hydra with JWT access tokens (`strategies.access_token: jwt`, issuer `http://127.0.0.1:22613/`) and a small Go API that validates them. The API fetches Hydra's JWKS on first use and caches it, and has flags for the expected issuer and audience, a leeway, a pretend clock offset, and whether to refetch the JWKS once when it meets an unknown `kid`.

The API's key lookup and claim checks (`api/main.go`, Go 1.27.4 standard library only):

```go
func key(kid string) (*rsa.PublicKey, error) {
	mu.Lock()
	defer mu.Unlock()
	if keys == nil {
		if err := fetchJWKS(); err != nil {
			return nil, err
		}
	}
	if k, ok := keys[kid]; ok {
		return k, nil
	}
	if *refetchOnMiss {
		if err := fetchJWKS(); err != nil {
			return nil, err
		}
		if k, ok := keys[kid]; ok {
			return k, nil
		}
	}
	return nil, fmt.Errorf("unknown kid %.8s... (not in the cached JWKS)", kid)
}
```

```go
	if c.Iss != *issuer {
		return nil, fmt.Errorf("iss %q, expected %q", c.Iss, *issuer)
	}
	// ... (aud is parsed into a []string, because it may be a string or an array)
	if !slices.Contains(aud, *audience) {
		return nil, fmt.Errorf("aud %v does not contain %q", aud, *audience)
	}
	now := time.Now().Add(*clockOffset)
	if now.After(time.Unix(c.Exp, 0).Add(*leeway)) {
		return nil, fmt.Errorf("expired %s ago (leeway %s)", now.Sub(time.Unix(c.Exp, 0)).Round(time.Second), *leeway)
	}
	if c.Nbf != 0 && now.Add(*leeway).Before(time.Unix(c.Nbf, 0)) {
		return nil, fmt.Errorf("nbf is %s in the future (leeway %s)", time.Unix(c.Nbf, 0).Sub(now).Round(time.Second), *leeway)
	}
```

> [!warning] Toy code
> The API accepts only RS256, ignores `typ`, and keeps its key cache in memory with no rate limit on refetches. It exists to make the suspects visible. Use a maintained JOSE library and the checklist in [[02 - JWT Claims and Validation Checklist]] for real services.

The clock-skew scenarios shift the API's clock with `-clock-offset` instead of changing the system clock; both processes run on one machine.

Output (Hydra v26.2.0, Go 1.27.4, captured 2026-11-29). Across two consecutive runs only the key IDs (random) and the "expired 1m3s/1m4s ago" figure (depends on how many seconds the script took) differed:

```text
Hydra v26.2.0, access tokens as JWTs, issuer http://127.0.0.1:22613/

== T1. Redirect URI matching (client registered with https://app.example.com/callback and http://127.0.0.1/callback)
   https://app.example.com/callback           accepted (sent to login UI)
   https://app.example.com/callback/          rejected (Hydra error page)
   http://app.example.com/callback            rejected (Hydra error page)
   https://app.example.com:443/callback       rejected (Hydra error page)
   https://APP.example.com/callback           rejected (Hydra error page)
   https://app.example.com/callback?x=1       rejected (Hydra error page)
   https://app.example.com/Callback           rejected (Hydra error page)
   http://127.0.0.1:53111/callback            accepted (sent to login UI)
   http://localhost:53111/callback            rejected (Hydra error page)

== T2. A machine client gets JWT access tokens, with and without an audience
   header: {'alg': 'RS256', 'kid': 'd4850132...', 'typ': 'JWT'}
   claims: {'iss': 'http://127.0.0.1:22613/', 'aud': ['https://api.example.com'], 'client_id': 'worker'} exp-iat = 3600 s, nbf-iat = 0 s

== T3. Issuer and audience checks at the API
   API expects iss without trailing slash           -> iss "http://127.0.0.1:22613/", expected "http://127.0.0.1:22613"
   API expects iss exactly as configured in Hydra   -> ok sub=worker
   token requested without audience                 -> aud [] does not contain "https://api.example.com"

== T4. Clock skew between Hydra and the API (API clock shifted with -clock-offset, leeway 60s)
   API clock off by -30s                            -> ok sub=worker
   API clock off by -5m                             -> nbf is 4m57s in the future (leeway 1m0s)
   API clock off by 59m                             -> ok sub=worker
   API clock off by 61m                             -> expired 1m3s ago (leeway 1m0s)

== T5. JWKS caching across a signing key rotation
   token signed with key 1 (first call fetches JWKS) -> ok sub=worker
   rotated: created key 403d13b9... in hydra.jwt.access-token
   new token, API with cached JWKS                  -> unknown kid 403d13b9... (not in the cached JWKS)
   old token, API with refetch-on-miss              -> ok sub=worker
   new token, same API                              -> ok sub=worker
   deleted old key d4850132...: HTTP 204
   old token, same API (key still cached)           -> ok sub=worker
   old token, freshly started API                   -> unknown kid d4850132... (not in the cached JWKS)

== API log
   [api] fetched JWKS (fetch #1): 2 keys, Cache-Control: "private, no-cache, no-store, must-revalidate"
   [api] 401 iss "http://127.0.0.1:22613/", expected "http://127.0.0.1:22613"
   [api] fetched JWKS (fetch #1): 2 keys, Cache-Control: "private, no-cache, no-store, must-revalidate"
   [api] 200 sub=worker...
   [api] 401 aud [] does not contain "https://api.example.com"
   [api] fetched JWKS (fetch #1): 2 keys, Cache-Control: "private, no-cache, no-store, must-revalidate"
   [api] 200 sub=worker...
   [api] fetched JWKS (fetch #1): 2 keys, Cache-Control: "private, no-cache, no-store, must-revalidate"
   [api] 401 nbf is 4m57s in the future (leeway 1m0s)
   [api] fetched JWKS (fetch #1): 2 keys, Cache-Control: "private, no-cache, no-store, must-revalidate"
   [api] 200 sub=worker...
   [api] fetched JWKS (fetch #1): 2 keys, Cache-Control: "private, no-cache, no-store, must-revalidate"
   [api] 401 expired 1m3s ago (leeway 1m0s)
   [api] fetched JWKS (fetch #1): 2 keys, Cache-Control: "private, no-cache, no-store, must-revalidate"
   [api] 200 sub=worker...
   [api] 401 unknown kid 403d13b9... (not in the cached JWKS)
   [api] fetched JWKS (fetch #1): 3 keys, Cache-Control: "private, no-cache, no-store, must-revalidate"
   [api] 200 sub=worker...
   [api] 200 sub=worker...
   [api] 200 sub=worker...
   [api] fetched JWKS (fetch #1): 2 keys, Cache-Control: "private, no-cache, no-store, must-revalidate"
   [api] fetched JWKS (fetch #2): 2 keys, Cache-Control: "private, no-cache, no-store, must-revalidate"
   [api] 401 unknown kid d4850132... (not in the cached JWKS)
```

### Reading the output

**T1, redirect URIs.** Exactly one spelling of the web callback was accepted. A trailing slash, `http` instead of `https`, an explicit default port `:443`, an upper-case host, an added query string and a different path case were all rejected, although several of them are the "same URL" by URL normalisation rules. That is simple string comparison, as RFC 9700 requires. For the loopback registration `http://127.0.0.1/callback`, any port was accepted, as RFC 8252 requires, but `localhost` with the same port was rejected: Hydra treats `127.0.0.1` and `localhost` as different strings, and RFC 8252 §8.3 calls `localhost` redirect URIs "NOT RECOMMENDED" anyway. Every rejection sent the browser to Hydra's error page, not to the client ([[06 - Reading Ory Logs and Errors]], scenario H1). Fix redirect URI errors by copying the exact string from the failing request into the client registration, or better, by fixing the client to send the registered string.

**T2, what Hydra's token says.** `iss` is `http://127.0.0.1:22613/` with the trailing slash from `urls.self.issuer`. `aud` is present because the client asked for it. Lifetime is one hour, and `nbf` equals `iat`, so any verifier whose clock runs behind Hydra's by more than its leeway rejects every freshly issued token. The JWKS held two keys: Hydra publishes its ID token key set and its access token key set together.

**T3, issuer and audience.** The API that expected the issuer without a trailing slash rejected a perfectly valid token. The same token passed an API configured with the exact string. A token requested without `audience` had `aud: []` and was rejected. Both errors look like "Hydra's tokens are broken" from the outside. Copy the issuer from Hydra's discovery document (`/.well-known/openid-configuration`), never type it.

**T4, clock skew.** With a 60-second leeway, an API clock 30 seconds behind was fine; 5 minutes behind and every new token was "not yet valid" (`nbf` 4m57s in the future). An API clock 59 minutes ahead still accepted the one-hour token; 61 minutes ahead and it was expired. The asymmetry is the lesson: a slow clock breaks new tokens immediately, a fast clock shortens every token's useful life. In production the cause is a host or VM whose time synchronisation stopped. Check with `timedatectl` (look for "System clock synchronized: yes") on the host that rejects, and compare its `date -u` with the issuer's.

**T5, JWKS caching.**
- After Hydra created a new access token key, the next token was signed with it, and the API with a cached JWKS rejected it ("unknown kid"), while old tokens kept working. That split, new tokens fail and old ones pass, is the rotation fingerprint.
- The API with refetch-on-miss refetched once, found three keys, and accepted both tokens. This is the behaviour OpenID Connect Core §10.1.1 describes.
- After the old key was deleted from Hydra, the long-running API still accepted the old token, because the key was in its cache. A freshly started API rejected it. Deleting a key at the issuer does not revoke anything at verifiers until their caches turn over. If you remove a key because it leaked, you must also restart or flush every verifier ([[12 - Incident Response for Identity]]).
- Hydra serves its JWKS with `Cache-Control: private, no-cache, no-store, must-revalidate`, so HTTP caches will not hold it, but your verifier's in-process cache is your own decision. Refetch on unknown `kid` (with a rate limit so that tokens with random `kid` values cannot make you hammer the issuer), and refresh the whole set on a schedule.

## How it looks in Ory

| Suspect | Where it is configured in Ory v26.2.0 | Default | What to set |
|---|---|---|---|
| Cookie domain | Kratos `cookies.domain`, `session.cookie.domain` | Empty (host-only) | The parent domain shared by Kratos and every app that reads the session, and nothing wider |
| Cookie path | Kratos `cookies.path`, `session.cookie.path` | `/` in the schema | Leave it at `/` |
| CORS | Kratos `serve.public.cors`; Hydra `serve.public.cors` | Off | Exact origins, no trailing slash, `allow_credentials: true` for cookie calls. Hydra with CORS enabled and an empty origin list reflects any origin ([[05 - CORS]]) |
| CSRF | Kratos anti-CSRF cookie follows `cookies.*` | Host-only, `SameSite=Lax` | Fix cookie scope; never switch browser UIs to API flows to "fix" CSRF errors |
| Redirect URIs | Hydra client `redirect_uris` | None | The exact strings clients send; loopback IP for native apps |
| Issuer | Hydra `urls.self.issuer` | Required outside dev mode; derived from the public listener only in dev mode | The public HTTPS URL; verifiers copy it from discovery |
| Audience | Hydra client `audience` plus the `audience` request parameter | None | One identifier per API, requested explicitly |
| Leeway | Your verifier; Oathkeeper's `jwt` authenticator has no `iss` or `aud` check unless configured ([[13 - JWT Validation and Attacks]]) | Varies | 30 to 60 seconds, plus working time sync |
| Key cache | Your verifier | Varies | Refetch on unknown `kid`, rate-limited; scheduled refresh |

> [!info] Standard versus implementation
> Cookie scoping, the CORS check, exact redirect matching, the loopback port exception, time-claim leeway and refetch-on-unknown-`kid` all come from standards (RFC 6265, Fetch, RFC 9700, RFC 8252, RFC 7519, OpenID Connect Core). Kratos's two-level cookie configuration, rs/cors's string comparison, Hydra's trailing slash in `iss` and the JWKS `Cache-Control` header are implementation details of Ory v26.2.0.

## In the homelab

The capstone will put Kratos at a hostname under `sanskararora.in` and apps such as Grafana and Airflow at others ([[02 - Capstone Architecture Options and Trust Boundaries]]). The cookie-domain suspect turns into a design choice there, and it belongs to you:

| Option | Pros | Cons |
|---|---|---|
| `cookies.domain: lab.sanskararora.in` (LAN apps share the session) | Server-rendered UI and apps under `*.lab` see the session; one login for LAN tools | Public hosts such as `airflow.sanskararora.in` do not see it; every `*.lab` host receives the session cookie, so a compromised LAN tool can read it |
| `cookies.domain: sanskararora.in` | Public and LAN apps share one session | The cookie goes to every subdomain, including the public main site and anything you add later; widest exposure |
| Host-only cookies on the auth host, apps use OIDC through Hydra | Each app gets its own token or session; the Kratos cookie never leaves the auth host | Every app needs an OIDC integration or a gateway in front ([[12 - Self-Hosted Platform SSO]]) |

Whatever you choose, test B1 to B7 from this chapter against it, from a LAN machine and through the tunnel.

## Failure modes

| Symptom | Suspect | Confirm with |
|---|---|---|
| Custom UI shows a CSRF error before the user types anything | Cookie domain: anti-CSRF cookie host-only on Kratos's host | `reject_reason` "The HTTP Cookie Header is empty or not set." and the UI server's received cookies |
| Login succeeds, app still says "not logged in" | Session cookie domain or path narrower than the app | DevTools Application tab: `Domain` and `Path` of `ory_kratos_session`; the app's received `Cookie` header |
| Server logs 200, JavaScript gets `TypeError: Failed to fetch` | CORS | Response has no `Access-Control-Allow-Origin`, or a different value, or no `Access-Control-Allow-Credentials: true` |
| CORS "configured" but still failing | Trailing slash, scheme, port or case in the configured origin | Compare the request's `Origin` header with the configuration byte for byte |
| Works on `127.0.0.1`, fails on `localhost` (or the reverse) | Mixed hostnames | Every URL in the configuration and the browser address bar must use the same host |
| Hydra's error page with "does not match any of the OAuth 2.0 Client's pre-registered redirect urls" | Redirect URI mismatch | The `redirect_uri` parameter of the failing request versus `GET /admin/clients/<id>` |
| One API rejects all tokens, others accept them | Issuer or audience mismatch at that API | Decode the token locally ([[02 - Inspecting and Validating Tokens Safely]]) and compare `iss` and `aud` with the API's configuration |
| One host rejects new tokens as "not yet valid" | Clock behind | `timedatectl` and `date -u` on that host |
| New tokens fail with unknown `kid` after a rotation, old tokens pass | JWKS cache without refetch | The token's `kid` versus the API's cached key IDs and the issuer's current JWKS |
| A deleted key still validates tokens at some APIs | Long-lived key caches | Restart or flush the verifiers |

## Debugging

A triage order that gets to the right suspect fast:

1. **Reproduce in a real browser with DevTools open** ([[01 - Browser DevTools for Identity]]). curl sends no `Origin`, applies no CORS check and treats cookies differently, so it hides four of the seven suspects.
2. **Cookies first.** For the failing request, look at Request Headers → `Cookie`. Is the cookie you need there? If not, Application → Cookies: does it exist, and do `Domain`, `Path`, `Secure` and `SameSite` allow this request? DevTools also marks blocked cookies with a reason in the Network panel's Cookies tab.
3. **CORS second.** If the request reached the server (it is in the server log) but the script failed, read the response headers for `Access-Control-Allow-Origin` and `Access-Control-Allow-Credentials`, and the console for the CORS message.
4. **Kratos errors by ID.** `security_csrf_violation` plus `reject_reason` tells you whether it is cookie scope (no cookie) or a stale page (mismatch).
5. **OAuth redirects by string.** Copy the `redirect_uri` from the failing request URL and compare it with the client's registration character by character ([[03 - Tracing OAuth and OIDC Redirect Chains]]).
6. **Tokens: decode locally, then compare.** `iss` with the API's expected issuer, `aud` with its identifier, `iat`/`nbf`/`exp` with `date -u` on the API host, `kid` with the issuer's JWKS and the API's cache.

## When to suspect which

| You see | Suspect first | Then |
|---|---|---|
| A 403 `security_csrf_violation` | Cookie domain or mixed hostnames | Stale tab or cached page |
| A 401 from `whoami` right after a successful login | Session cookie domain or path | `Secure` cookie over plain HTTP ([[08 - Session Loss After Deployment and Other Production Surprises]]) |
| `TypeError: Failed to fetch` | CORS | Mixed content or a real network error |
| Hydra's error page | Redirect URI string | Unknown client ID |
| `invalid_token` from one API | Issuer or audience | Clock, then keys |
| Errors only after a key rotation or a deploy | JWKS cache | Different secrets across replicas ([[08 - Session Loss After Deployment and Other Production Surprises]]) |
| Errors on one host only | Clock | That host's configuration |

## Key takeaways

- Seven suspects cause most identity failures: cookie domain and path, CORS, CSRF, redirect URI mismatch, issuer or audience mismatch, clock skew and JWKS caching. Learn their fingerprints.
- Kratos cookies are host-only unless `cookies.domain` is set; `session.cookie.*` overrides it for the session cookie only. A UI on another host needs the anti-CSRF cookie too.
- "Server 200, script `TypeError`" is CORS. Origins are compared as exact strings, and a trailing slash breaks them silently.
- Most Kratos CSRF errors in a new deployment are cookie-scope problems; `reject_reason` tells you which.
- Hydra matches redirect URIs as exact strings, with any port allowed only for loopback IP addresses, not `localhost`.
- Copy the issuer from discovery; Hydra's `iss` keeps the trailing slash of `urls.self.issuer`. Request an audience explicitly.
- A clock behind the issuer rejects new tokens immediately; keep leeway small and time sync working.
- Verifiers must refetch the JWKS on an unknown `kid`, and deleting a key at the issuer does not reach verifiers that cached it.

## Common misconceptions

- **"If curl works, the browser will work."** curl skips CORS and sends whatever cookies you give it.
- **"A 200 in the server log means the request succeeded."** For a cross-origin script, the browser can still refuse to hand over the response.
- **"`https://app.example.com:443/callback` and `https://app.example.com/callback` are the same redirect URI."** For Hydra, and for RFC 9700, they are different strings.
- **"`localhost` and `127.0.0.1` are interchangeable."** Not for cookies, not for CORS origins and not for Hydra's loopback redirect exception.
- **"Clock skew only matters for expiry."** A verifier whose clock is behind rejects tokens at their start, because of `nbf` and `iat`.
- **"Deleting a signing key immediately invalidates its tokens."** Only for verifiers that refetch; cached keys keep working.

## Self-check questions

1. In scenario B2, the browser's direct `whoami` call reached Kratos with the session cookie and got 200, yet the script failed. Why, and why did the app's server-side call fail for a different reason?
2. Why did B7, starting the flow at `127.0.0.1`, fail exactly like B1?
3. A colleague added `http://localhost:3000/` to Kratos's CORS `allowed_origins`, and the SPA on `http://localhost:3000` still gets `TypeError: Failed to fetch`. What is the most likely cause?
4. Two of the redirect URIs that Hydra rejected in T1 identify exactly the same resource as the registered one under RFC 3986's normalisation rules. Which two, and why does Hydra still reject them?
5. In T4, why did a clock 5 minutes behind break tokens immediately, while a clock 59 minutes ahead did not?
6. After a key rotation, half your APIs reject new tokens and accept old ones. What is wrong, and what should those APIs do?

> [!success]- Answers
> 1. CORS was off, so Kratos sent no `Access-Control-Allow-Origin` and the browser refused to give the 200 response to the script. Separately, the session cookie was scoped to `auth.example.com`, so the browser never sent it to `app.example.com`, and the app's server-side `whoami` had no session to forward.
> 2. Kratos answered the request to `127.0.0.1` with `Set-Cookie: ...; Domain=example.com`. RFC 6265 §5.3 step 6 tells the browser to ignore a cookie whose `Domain` the request host does not match, so no anti-CSRF cookie was stored, and the UI on `app.example.com` had nothing to forward.
> 3. The trailing slash. Browsers send `Origin: http://localhost:3000` with no slash, rs/cors compares strings, so no `Access-Control-Allow-Origin` header is sent. (Also check `allow_credentials` if the SPA sends cookies.)
> 4. `https://app.example.com:443/callback` (443 is the default port for `https`, so scheme-based normalisation drops it) and `https://APP.example.com/callback` (host names are case-insensitive, so case normalisation lowercases them). Hydra rejects both because RFC 9700 requires simple string comparison (RFC 3986 §6.2.1), not normalised comparison: normalisation rules differ between libraries, and any difference between the authorization server's and the client's parser is a place for an attacker to hide a redirect. The trailing slash, `http`, `?x=1` and `/Callback` are different URLs even after normalisation.
> 5. Hydra sets `nbf` equal to `iat`, so a verifier that thinks it is 5 minutes earlier sees every new token as not yet valid. A clock 59 minutes ahead is still within the token's one-hour lifetime plus leeway, so it only shortens the useful life.
> 6. Those APIs cache the JWKS and do not refetch when they see an unknown `kid`. They should refetch once on an unknown `kid` (rate-limited) and also refresh the set on a schedule, as OpenID Connect Core §10.1.1 describes.

## Exercises

1. Add a scenario to `browser.sh` with `cookies.same_site: Strict` and a login link from `partner.example.net`. Predict, then observe, which requests carry the session cookie.
2. Configure Kratos CORS with `allowed_origins: ["http://*.example.com:22612"]` and check whether rs/cors's wildcard matching accepts `http://app.example.com:22612`. Then explain why a wildcard here is riskier than a list.
3. Change the API so that it refetches the JWKS at most once every 10 seconds, send it 100 tokens with random `kid` values, and confirm that Hydra sees at most one JWKS request per 10 seconds.
4. Register `http://localhost/callback` as a redirect URI in Hydra and repeat T1's loopback rows. Does Hydra's port exception apply to `localhost`? Check your result against `isMatchingAsLoopback` in `fosite/authorize_helper.go`.
5. On a spare VM, stop time synchronisation and set the clock 3 minutes behind. Point the API at Hydra on another host and measure when tokens start failing with your configured leeway.

## What changed in your mental model?

Before: an identity failure is a bug somewhere in the identity system, to be found by reading its code. After: most failures are one of seven well-known mismatches between what one party sends and what another expects, each decided by a short rule in a standard. Each leaves a recognisable fingerprint: which cookies arrived, whether the script could read a 200, which `reject_reason` Kratos gave, which exact string Hydra compared, and which claim or `kid` the API disliked. You look for the fingerprint first and read code last.

## Can you explain this to a teammate?

A teammate says "Kratos is broken, the browser shows a network error but Kratos logged a 200". Using B3 and B4 from the demo, explain in two minutes what is happening, why curl will not reproduce it, and what to change.

## Red-team this design

> To stop the stream of "login broken" tickets, a team configures Kratos with `cookies.domain: example.com` and CORS `allowed_origins: ["*"]` with `allow_credentials: true`. Hydra clients are registered with `redirect_uris` covering every variant they have seen fail: with and without trailing slash, `http` and `https`, and `http://localhost` on any port. The APIs validate tokens with a leeway of 15 minutes and cache the JWKS for 24 hours "to reduce load on Hydra". `www.example.com` runs a marketing CMS.

What can go wrong?

> [!success]- Discussion
> - **`cookies.domain: example.com` with a CMS on `www`:** every host under `example.com`, including the CMS, receives the session cookie. A CMS compromise or stored XSS (cross-site scripting) there can steal or misuse sessions ([[06 - CSRF]], [[07 - XSS, Clickjacking and CSP]]). Scope the cookie to the narrowest domain that covers the apps, or keep cookies host-only and use OIDC.
> - **CORS `*` with credentials:** browsers refuse `*` for credentialed requests, so it does not even work as intended ([[05 - CORS]]); and if the team then switches to reflecting any origin, every site on the web can read Asha's session data. List exact origins.
> - **Registering every redirect variant, including `http`:** each extra URI is another place a code can be delivered. `http` variants leak codes to anyone on the network path. Fix clients to send one registered `https` URI.
> - **`http://localhost` redirects for a web client:** any local process on the user's machine that listens on that port receives authorization codes. Loopback redirects are for native apps using PKCE, Proof Key for Code Exchange ([[07 - OAuth for Native Apps and CLIs]]).
> - **15-minute leeway:** a token is accepted up to 15 minutes after it expired, which stretches the replay window of a stolen token. Fix time sync instead and keep leeway near a minute.
> - **24-hour JWKS cache without refetch-on-miss:** every key rotation breaks the APIs for up to a day, and a leaked key that Hydra removed keeps validating for up to a day. Refetch on unknown `kid`, refresh more often, and have a flush procedure for emergencies.

## Common interview and system-design question

*"A single sign-on rollout works for most apps, but one team reports that users are logged in at the identity provider and logged out in their app, and another reports intermittent 401s from their API. How do you approach it?"* A strong answer separates the two. For the first, it checks cookie scope (host-only versus a shared domain, path) and, if the app calls the identity service from JavaScript, CORS with exact origins and credentials, using DevTools rather than curl. For the second, it asks whether the 401s correlate with a key rotation (JWKS caching, refetch on unknown `kid`), with particular hosts (clock skew), or with particular clients (issuer or audience configuration). Strong candidates cite exact string matching for redirect URIs and its loopback exception, explain why deleting a key does not revoke cached copies, and say which of these they would monitor so the next occurrence is found from a dashboard.

## What to build next

Package `browser.sh` and `tokens.sh` as a smoke test you run after every configuration change to Kratos or Hydra, against a staging hostname layout identical to production. Then read [[08 - Session Loss After Deployment and Other Production Surprises]], which covers the failures that appear only when you deploy: secrets, replicas, proxies and TLS (Transport Layer Security) termination.

**Next:** [[08 - Session Loss After Deployment and Other Production Surprises]]
