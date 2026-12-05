#iam-ory #patterns #kratos

# Single web app with Kratos only

> [!abstract] What you will learn
> - When one server-rendered web application with Ory Kratos as its only identity component is the right design, and why adding OAuth 2.0 to it would make it worse.
> - The architecture, its actors and its four trust boundaries, and the exact requests that carry Asha from "not logged in" to an authenticated page and back out.
> - Where each decision lives: Kratos owns identity, credentials and the session; the app owns authorization, its own CSRF defence, the idle timeout and its own data.
> - What is stored where (Kratos tables, the app's tables keyed by identity ID, two browser cookies, an optional `whoami` cache) and what each store is worth to an attacker.
> - How the pattern fails (Kratos down, a cached session after revocation, an idle session, a planted cookie) and which fallback is safe for each, verified against Kratos v26.2.0.
> - An implementation checklist and a security review checklist you can run against a real deployment.

## The problem

Most applications start as one thing: a web app with its own pages and its own database, used by people who sign in to it. They need registration, login, password reset, perhaps a second factor, and a way to know on every request who is asking. They do not need to hand out access to third parties, and they do not have other clients yet.

For that shape, the best identity architecture is the plainest one: a cookie session, checked on every request ([[10 - Tokens vs Sessions]]). RFC 10017 (OAuth 2.0 for Browser-Based Applications, BCP 212, August 2026) says so in a section titled "Single-Domain Browser-Based Applications (Not Using OAuth)": "Too often, simple applications are made needlessly complex by using OAuth to replace the concept of session management. … Instead of using access tokens, the application can rely on server-side cookie-based session state to keep track of the user's authentication status" ([§7.1](https://www.rfc-editor.org/rfc/rfc10017#section-7.1)).

Ory Kratos supplies exactly that: identities, credentials, self-service flows and a server-side session in an `HttpOnly` cookie ([[01 - What Kratos Is]]). This pattern wires one web app to Kratos and nothing else. The interesting parts are the joints, because Kratos deliberately stops at authentication and leaves several decisions to the app.

## Architecture

```mermaid
flowchart LR
    subgraph Device["Asha's device (untrusted)"]
        B["Browser: cookies ory_kratos_session and csrf_token_*"]
    end
    subgraph Edge["Edge: TLS termination, client IP headers overwritten"]
        LB["Load balancer or gateway"]
    end
    subgraph AppZone["Application zone"]
        APP["Web app app.example.com: pages, login UI, authorization"]
        ADB[("App database: profiles and notes keyed by identity ID")]
    end
    subgraph IdZone["Identity zone"]
        KP["Kratos public API auth.example.com :4433"]
        KA["Kratos admin API :4434, internal only"]
        KDB[("Kratos database: identities, credentials, sessions, flows")]
    end
    B -->|"HTTPS"| LB
    LB --> APP
    LB --> KP
    APP -->|"GET /sessions/whoami with the browser's Cookie header"| KP
    APP -->|"GET flows by ID, logout URL"| KP
    APP -.->|"revoke session, read identity (admin)"| KA
    APP --> ADB
    KP --> KDB
    KA --> KDB
```

There is no OAuth 2.0 server, no access token and no ID token. The browser talks to two hosts: the app, which renders every page including the login form, and Kratos's public API, which receives the form posts, sets the session cookie and answers `whoami`. The app talks to Kratos's public API as the browser (forwarding its cookies) and, for a few operations, to the admin API as itself.

### Two ways to put Kratos next to the app

The browser must send Kratos's cookies to both hosts: the session cookie so the app can forward it, and the CSRF cookie so the app can fetch flows ([[13 - Building a Frontend for Kratos]]). Two topologies achieve that.

| Option | How | Pros | Cons |
|---|---|---|---|
| A. Sibling subdomains | Kratos on `auth.example.com`, app on `app.example.com`, Kratos `cookies.domain: example.com` (and `session.cookie.domain`) | Clear separation; Kratos can later serve several apps under the same parent domain | Every host under `example.com` receives the session cookie ([[03 - Cookies in Depth]]); keep untrusted content off the parent domain |
| B. Same origin, path prefix | A reverse proxy serves Kratos's public API under a path of the app's own origin, for example `https://app.example.com/.ory/kratos/public/`, with `serve.public.base_url` set to that URL. Ory's own quickstart does this with Oathkeeper (`contrib/quickstart/oathkeeper/access-rules.yml`, rule `ory:kratos:public`, `strip_path: /.ory/kratos/public`) | Host-only cookies that no sibling host receives; no CORS ever. A sibling can still toss a same-named cookie scoped to the parent domain, so untrusted siblings remain a risk | One more proxy route to maintain; every future app needs the same proxying, so it suits exactly one app |

Option B is the tighter choice for a single app. Option A is the usual choice once a second application is on the horizon. Either way the app and Kratos are the same site, so `SameSite=Lax` cookies flow on Kratos's form posts ([[02 - Origins, Sites and the Same-Origin Policy]]).

## Actors and trust boundaries

| Actor | Role | Trusted for | Not trusted for |
|---|---|---|---|
| Asha (user), Ravi (administrator) | People with Kratos identities | Nothing by default; Ravi's admin role comes from `metadata_public`, which only the admin API can write ([[02 - Identity Schemas and Traits]]) | Their own traits, which they can edit through the settings flow |
| Browser | Holds the cookies, submits forms | Enforcing cookie attributes, `Origin` and `Sec-Fetch-Site` headers | Anything the page's scripts or other sites make it send |
| Web app | Renders pages and forms, decides access, stores app data | Its own authorization decisions | Ever seeing a password: forms post straight to Kratos |
| Kratos public API | Self-service flows, session cookie, `whoami` | Authentication and session validity | Authorization: it does not know what a "note" is |
| Kratos admin API | Identity and session management | Whatever its caller asks: it has no authentication ([[10 - Admin APIs and Identity Management]]) | Being reachable from outside the identity and app zones |
| Mallory (attacker) | Any site on the web, a stolen cookie, a sibling subdomain | Nothing | |

Four trust boundaries matter ([[11 - Trust Boundaries and Threat Modeling Basics]]):

1. **Device to edge.** Everything from the browser is attacker-controllable: cookies, form fields, `return_to`, and client IP headers. The edge overwrites forwarded-for and location headers, because Kratos trusts them for its device records without checking a proxy list ([[05 - Sessions, Cookies and Tokens in Kratos]]).
2. **Edge to app and to Kratos public.** The app must treat Kratos's public API as a remote service that can be slow or down, and must forward exactly the browser's cookies, nothing more.
3. **App to Kratos admin.** The most powerful interface in the system crosses here. It can create identities, revoke sessions, and export password hashes. Network policy, not a password, is what protects it.
4. **App and Kratos to their databases.** A read-only copy of Kratos's `sessions` table is a set of working session tokens, because Kratos stores them verbatim ([[02 - Threat Model - Session Cookies]]).

## Request flow

### Login

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as App app.example.com
    participant K as Kratos auth.example.com
    B->>A: GET /notes (no session cookie)
    Note over A: no ory_kratos_session cookie, so no whoami call
    A-->>B: 303 to /login?return_to=/notes
    B->>A: GET /login?return_to=...
    A-->>B: 303 to auth.example.com/self-service/login/browser?return_to=...
    B->>K: GET /self-service/login/browser?return_to=...
    K-->>B: 303 to app.example.com/login?flow=ID plus Set-Cookie csrf_token_hash
    B->>A: GET /login?flow=ID (Cookie csrf_token_hash)
    A->>K: GET /self-service/login/flows?id=ID (same Cookie header)
    K-->>A: 200 flow JSON with ui.action, ui.nodes and the csrf_token value
    A-->>B: 200 HTML form whose action is Kratos
    B->>K: POST /self-service/login?flow=ID (csrf_token, identifier, password)
    K-->>B: 303 to return_to plus Set-Cookie ory_kratos_session (HttpOnly, Secure, SameSite=Lax)
    B->>A: GET /notes (Cookie ory_kratos_session)
    A->>K: GET /sessions/whoami (Cookie ory_kratos_session)
    K-->>A: 200 session with identity, X-Kratos-Authenticated-Identity-Id
    A-->>B: 200 page
```

Kratos validates `return_to` against `selfservice.allowed_return_urls`. Register exact origins with a trailing slash: Kratos compares paths as string prefixes, so `/notes` would also admit `/notes-evil`, and no entry stops dot segments such as `/notes/../admin`, which the browser resolves outside the path ([[08 - Open Redirects, Fixation, Hijacking and Replay]]).

### Every authenticated request

The app's middleware does five things, in this order:

1. If the request has no `ory_kratos_session` cookie, redirect to login without calling Kratos.
2. Call `GET /sessions/whoami` on Kratos's public API with the browser's `Cookie` header. `200` means a valid session; `401` means none; `403 session_aal2_required` means the identity has a second factor this session has not used (with the default `session.whoami.required_aal: highest_available`, [[08 - MFA, Passkeys and Step-Up in Kratos]]). Anything else, including a timeout, is an outage.
3. Apply the app's own idle timeout, keyed by the session ID, because Kratos has none.
4. Load or create the app's own profile row for `identity.id` (never for the email address, which the user can change).
5. Make the authorization decision for this resource, in the app.

Here is that middleware from the verification program (`demos/05-patterns/01-kratos-only/main.go`, Go 1.27.4, standard library only), condensed: the logging lines are removed and the idle-timeout and profile code is summarised in the two comments:

```go
func requireSession(next ctxHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		s, src, err := whoami(r)
		if err != nil { // Kratos unreachable or answering 5xx: fail closed
			http.Error(w, "identity service unavailable", http.StatusServiceUnavailable)
			return
		}
		if s == nil { // 401 or 403 from Kratos, or no cookie at all
			http.Redirect(w, r, "/login?return_to="+url.QueryEscape(appBase+r.URL.Path), http.StatusSeeOther)
			return
		}
		// idle timeout keyed by s.ID; on expiry: DELETE /admin/sessions/{id}, then redirect to login
		// first request by s.Identity.ID: create the app's profile row
		next(w, r, s)
	}
}
```

### Logout

The app asks Kratos for a logout URL with the browser's cookies (`GET /self-service/logout/browser`, `Accept: application/json`, response `{"logout_url": …}`), and redirects the browser there. Kratos revokes the session server-side, deletes the cookie and redirects to `selfservice.flows.logout.after.default_browser_return_url`. The app also drops any cached `whoami` answer for that cookie.

## Where each decision lives

| Decision | Lives in | Mechanism | Notes |
|---|---|---|---|
| Who is this person (identity) | Kratos | Identity row, `identity.id` (UUID) | The app's only foreign key to identity |
| Is this the person (authentication) | Kratos | Self-service login flow; password, passkey, TOTP (time-based one-time password), social sign-in | The app never sees a credential |
| Is the session valid | Kratos | `whoami`: `active`, `expires_at`, identity state, AAL (authentication assurance level) | 24h lifespan by default (`session.lifespan`) |
| Is the session idle | **App** | Last-seen time per session ID; on expiry, revoke at Kratos | Kratos has no idle timeout ([[05 - Sessions, Cookies and Tokens in Kratos]]) |
| May this person do this (authorization) | **App** | Ownership checks against app data; roles from `metadata_public` | Grows into Keto when relationships get complex ([[07 - Fine-Grained Permissions with Keto]]) |
| Is this request intended (CSRF) | Kratos for its forms; **app** for its own | Kratos: synchronizer token. App: `http.CrossOriginProtection` or tokens ([[06 - CSRF]]) | Kratos's CSRF tokens protect only Kratos's endpoints |
| Tokens | Nowhere | None | No access token, ID token or refresh token exists in this pattern |
| Account lifecycle (disable, delete) | Kratos admin API, triggered by the app's admin console | `PATCH /admin/identities/{id}` with `state: inactive`, `DELETE /admin/identities/{id}/sessions` | Disabling suspends sessions; revoke them too ([[05 - Sessions, Cookies and Tokens in Kratos]]) |

> [!info] Standard versus implementation
> Nothing here is a protocol. Cookie attributes follow the cookie specification and RFC 9110 governs the redirects; `whoami`, flows and `metadata_public` are Kratos's own design. This is why the pattern is simple: there is no protocol for two parties to disagree about.

## Storage

| Store | Contents | Value to an attacker | Protection |
|---|---|---|---|
| Kratos database | Identities, traits, `metadata_public`, `metadata_admin`, credentials (password hashes, TOTP secrets, WebAuthn keys), sessions with verbatim tokens, flows, courier messages | Everything: read access is session theft, write access is account takeover | Separate database user, encrypted backups, no direct access for the app ([[12 - Kratos Persistence and Database Model]]) |
| App database | Profiles and notes keyed by `identity.id`; no credentials, no session tokens | The app's data, but no way in | Normal application data controls |
| Browser: `ory_kratos_session` | Encrypted envelope around the session token; `HttpOnly`, `Secure`, `SameSite=Lax`, persistent for the session lifetime by default | A complete bearer credential until the session ends | Cookie attributes, short lifespan, logout that revokes server-side |
| Browser: `csrf_token_<hash>` | Kratos's CSRF cookie for its flows | Low on its own | Paired with the token in the form |
| App memory (optional) | Cached `whoami` answers | Stale authorizations | Short TTL; key by a hash of the cookie, never log it |

Kratos's secrets matter as much as its database: `secrets.cookie` encrypts the session cookie and `secrets.cipher` encrypts stored secrets such as OIDC tokens. Rotating `secrets.cookie` without keeping the old value first logs everyone out ([[08 - Session Loss After Deployment and Other Production Surprises]]).

### To cache `whoami` or not

Calling Kratos on every request adds one network round trip, usually on a private network. Caching removes it at a price: a revoked session keeps working until the cached answer expires. Kratos has a hint for this. With `feature_flags.cacheable_sessions: true`, `whoami` adds an `Ory-Session-Cache-For` header with the number of seconds the answer may be cached, capped by `feature_flags.cacheable_sessions_max_age` (`whoami` in `session/handler.go`). The configuration schema describes both flags as "Only effective in the Ory Network", where an edge cache honours the header. The open-source binary still sends the header, as the run below shows, but nothing caches unless your app or gateway does it.

## Verifying the pattern

The verification program runs Kratos v26.2.0 (in-memory SQLite, `--dev` so that cookies work over plain HTTP on 127.0.0.1) and a Go web app that implements this pattern: login UI, `whoami` middleware with a cache that obeys `Ory-Session-Cache-For` (capped at 3 seconds), app-side ownership and role checks, `http.CrossOriginProtection` on its own forms, an 8-second idle timeout and logout. The same process plays Asha's and Ravi's browsers with Go cookie jars, following every redirect and filling in the login form when it appears. Lines starting with `[app]` are the app's own log.

All hosts are `127.0.0.1` on different ports (Kratos public 23200, admin 23201, app 23202). Cookies do not isolate by port, so this matches topology A with a shared cookie domain. Run it with `demos/05-patterns/01-kratos-only/run.sh`.

> [!warning] Toy code
> The app keeps its data in memory, trusts simulated `Origin` and `Sec-Fetch-Site` headers from the scripted browser, and runs Kratos in `--dev` mode. It demonstrates the pattern's joints, not production code.

Captured on 2026-11-29 with Kratos v26.2.0 and Go 1.27.4:

```text
run on 2026-11-29 with kratos built from the v26.2.0 tag (its version command prints "master"), go1.27.4
== 0. Kratos identity asha@example.com created by the admin API: HTTP 201 id=c4e9c558-c7dc-4efb-9708-378430d35556 role=""
== 0. Kratos identity ravi@example.com created by the admin API: HTTP 201 id=201d1eab-feff-4b0f-92b3-ea46c8dc3b36 role="admin"

== 1. Asha opens a protected page without a session
      [app] GET /notes: no session (no cookie) -> login
    GET  app    /notes                                  -> 303
    GET  app    /login?return_to                        -> 303
    GET  kratos /self-service/login/browser?return_to   -> 303
    GET  app    /login?flow                             -> 200
    (login form rendered by the app, posting to Kratos; asha@example.com types the password)
    POST kratos /self-service/login?flow                -> 303
      [app] first request by identity c4e9c558-c7dc-4efb-9708-378430d35556: created app profile keyed by identity ID
      [app] GET /notes: session 75909b90… for asha@example.com (from kratos 200, Ory-Session-Cache-For=3)
    GET  app    /notes                                  -> 200
  final: 200 "notes of asha@example.com: 0"
  cookies in Asha's browser: csrf_token_<sha256>, ory_kratos_session

== 2. Authorization lives in the app: ownership and an admin role
      [app] POST /notes: session 75909b90… for asha@example.com (from cache)
    POST app    /notes                                  -> 201
  Asha: "created note 1"
      [app] GET /admin: no session (no cookie) -> login
    GET  app    /admin                                  -> 303
    GET  app    /login?return_to                        -> 303
    GET  kratos /self-service/login/browser?return_to   -> 303
    GET  app    /login?flow                             -> 200
    (login form rendered by the app, posting to Kratos; ravi@example.com types the password)
    POST kratos /self-service/login?flow                -> 303
      [app] first request by identity 201d1eab-feff-4b0f-92b3-ea46c8dc3b36: created app profile keyed by identity ID
      [app] GET /admin: session 37512af4… for ravi@example.com (from kratos 200, Ory-Session-Cache-For=3)
    GET  app    /admin                                  -> 200
      [app] POST /notes: session 37512af4… for ravi@example.com (from cache)
    POST app    /notes                                  -> 201
  Ravi: "created note 2"
      [app] GET /notes/1: session 75909b90… for asha@example.com (from cache)
    GET  app    /notes/1                                -> 200
  Asha reads note 1 (hers): 200
      [app] GET /notes/2: session 75909b90… for asha@example.com (from cache)
    GET  app    /notes/2                                -> 404
  Asha reads note 2 (Ravi's): 404
      [app] GET /admin: session 75909b90… for asha@example.com (from cache)
    GET  app    /admin                                  -> 403
  Asha opens /admin: 403
      [app] GET /admin: session 37512af4… for ravi@example.com (from cache)
    GET  app    /admin                                  -> 200
  Ravi opens /admin: 200 "admin console, 2 app profiles"

== 3. The app's own forms need their own CSRF defence
    POST app    /notes                                  -> 403
  cross-site POST /notes carrying Asha's cookie (browser headers simulated): 403

== 4. Revocation versus the whoami cache (Ory-Session-Cache-For)
      [app] GET /notes: session 75909b90… for asha@example.com (from kratos 200, Ory-Session-Cache-For=3)
    GET  app    /notes                                  -> 200
  Ravi revokes all of Asha's sessions with the Kratos admin API: HTTP 204
      [app] GET /notes: session 75909b90… for asha@example.com (from cache)
    GET  app    /notes                                  -> 200
  Asha, immediately after: 200
  Asha, 3.5 s later:
      [app] GET /notes: no session (kratos 401) -> login
    GET  app    /notes                                  -> 303
    GET  app    /login?return_to                        -> 303
    GET  kratos /self-service/login/browser?return_to   -> 303
    GET  app    /login?flow                             -> 200
    (login form rendered by the app, posting to Kratos; asha@example.com types the password)
    POST kratos /self-service/login?flow                -> 303
      [app] GET /notes: session bc05d67e… for asha@example.com (from kratos 200, Ory-Session-Cache-For=3)
    GET  app    /notes                                  -> 200
  final: 200 (logged in again)

== 5. Idle timeout enforced by the app (Kratos has none)
  Asha comes back after 9 s of inactivity (idle limit 8 s):
      [app] GET /notes: idle 9.0s > 8s, revoked session at Kratos (admin DELETE -> 204) -> login
    GET  app    /notes                                  -> 303
    GET  app    /login?return_to                        -> 303
    GET  kratos /self-service/login/browser?return_to   -> 303
    GET  app    /login?flow                             -> 200
    (login form rendered by the app, posting to Kratos; asha@example.com types the password)
    POST kratos /self-service/login?flow                -> 303
      [app] GET /notes: session f31422fd… for asha@example.com (from kratos 200, Ory-Session-Cache-For=3)
    GET  app    /notes                                  -> 200

== 6. Logout ends the session at Kratos, not just in the browser
    GET  app    /logout                                 -> 303
    GET  kratos /self-service/logout?token              -> 303
    GET  app    /                                       -> 200
  cookies in Asha's browser: csrf_token_<sha256>
      [app] GET /notes: no session (kratos 401) -> login
    GET  app    /notes                                  -> 303
    GET  app    /login?return_to                        -> 303
    GET  kratos /self-service/login/browser?return_to   -> 303
    GET  app    /login?flow                             -> 200
    (login form shown; mallory has no password)
  a copy of the old cookie replayed: final 200 "login form"

== 7. Kratos goes down: the app fails closed
      [app] GET /notes: no session (no cookie) -> login
    GET  app    /notes                                  -> 303
    GET  app    /login?return_to                        -> 303
    GET  kratos /self-service/login/browser?return_to   -> 303
    GET  app    /login?flow                             -> 200
    (login form rendered by the app, posting to Kratos; ravi@example.com types the password)
    POST kratos /self-service/login?flow                -> 303
      [app] GET /notes: session a2e5d582… for ravi@example.com (from kratos 200, Ory-Session-Cache-For=3)
    GET  app    /notes                                  -> 200
  Kratos stopped. Ravi, 1 s later (cached whoami still valid):
      [app] GET /notes: session a2e5d582… for ravi@example.com (from cache)
    GET  app    /notes                                  -> 200
  Ravi, 4 s later (cache expired):
      [app] GET /notes: whoami failed (kratos unreachable) -> 503
    GET  app    /notes                                  -> 503
  final: 503 "identity service unavailable"
    GET  app    /                                       -> 200
  public home page: 200
```

Version note: this output was captured with a Kratos build that did not stamp its version at link time, so it reports `master`. `demos/build-ory.sh` now stamps `v26.2.0`, so a rebuilt binary reports `v26.2.0`.

### Reading the output

- **Section 1, the login chain.** The exact hop sequence from the login diagram: app → app login → Kratos → app login with `flow` → form post to Kratos → back to `/notes`. The app rendered the form but never received the password; the `POST` went to Kratos. On the first authenticated request the app created its own profile keyed by the identity ID. Kratos answered `whoami` with `Ory-Session-Cache-For=3`, the open-source binary honouring the feature flag. The browser ends with exactly two cookies.
- **Section 2, authorization is the app's job.** Kratos said only "this is Asha" and "this is Ravi". The app returned `404` for Ravi's note (not `403`, so it does not confirm the note exists) and `403` for `/admin`, because Asha's `metadata_public` has no `role`. Ravi's role came from the same `whoami` answer; `whoami` never includes `metadata_admin` (`Identity.MarshalJSON` in `identity/identity.go` removes it).
- **Section 3, the app's own CSRF defence.** A cross-site `POST` that carried Asha's valid session cookie was refused with `403` by `http.CrossOriginProtection`. Without it, the request would have created a note: Kratos's CSRF tokens protect Kratos's forms, not the app's.
- **Section 4, revocation latency equals the cache lifetime.** Ravi revoked all of Asha's sessions (`204`), yet Asha's next request succeeded from the cache. 3.5 seconds later the app asked Kratos again, got `401`, and sent her to log in. Every cached second is a second in which a revoked or stolen session still works.
- **Section 5, the idle timeout is enforced by the app and executed by Kratos.** After 9 seconds of inactivity the app revoked the session through the admin API (`DELETE /admin/sessions/{id}` → `204`) instead of only forgetting it locally, so the cookie is dead everywhere, not just in this app.
- **Section 6, logout is server-side.** Kratos cleared the session cookie and, more importantly, a copy of the old cookie replayed afterwards got only the login form: `whoami` said `401`.
- **Section 7, the outage.** With Kratos stopped, a request 1 second later succeeded from the cache, and one 4 seconds later got `503` rather than a redirect to a login page that cannot work, or worse, a page served without a session. The public home page kept working.

The second run matched the first except for identity IDs and session IDs, which are random. The idle time printed in section 5 is measured and can differ by a few milliseconds on a slower machine.

## Failure modes and fallbacks

| Failure | What users see | Safe fallback | Unsafe fallback to avoid |
|---|---|---|---|
| Kratos public API down or slow | Protected pages fail | `503` with a retry page after a short timeout; optionally honour a short cache; public pages keep working (section 7) | Serving protected pages without a session, or redirecting to a login that loops |
| Kratos database down | Kratos answers `5xx` | Same as above; Kratos's readiness probe (`/health/ready`) fails, so the orchestrator stops routing to it | Treating `5xx` from `whoami` as `401` and sending everyone to login |
| Session revoked while cached | Revoked session works for up to the TTL (section 4) | TTL of seconds, not minutes; skip the cache for sensitive actions | Long caches, or caching by identity instead of by cookie |
| User idle for hours | Session stays valid for 24h by default | App-side idle timeout that revokes at Kratos (section 5); shorter `session.lifespan` | Relying on Kratos to expire idle sessions |
| `whoami` returns `403 session_aal2_required` | User with a second factor cannot reach the app | Redirect to a login flow with `aal=aal2` | Treating `403` as an outage |
| Kratos's CSRF check fails on every login | "The request was rejected to protect you from Cross-Site-Request-Forgery" | Fix cookie forwarding, `cookies.domain`, and mixed hostnames ([[13 - Building a Frontend for Kratos]]) | Switching the browser to API flows, which have no CSRF protection |
| Login flow expired (`410`) | Error on submit after a long pause | Start a new flow automatically | Showing a generic error page |
| Planted session cookie (Mallory's cookie in Asha's browser) | Asha works in Mallory's account | Always show who is signed in; host-only cookies (option B) | A UI that never shows the signed-in identity ([[02 - Threat Model - Session Cookies]]) |
| `secrets.cookie` rotated without the old value | Everyone logged out at once | Prepend the new secret and keep the old one for one lifespan | Replacing the list |

## Implementation checklist

- [ ] Kratos's public API is reachable by browsers over HTTPS; the admin API listens only on an internal interface and network policy limits it to the app.
- [ ] Topology chosen deliberately: same-origin path proxy (option B) for one app, or sibling subdomains with `cookies.domain` and `session.cookie.domain` (option A).
- [ ] `selfservice.allowed_return_urls` lists exact origins with a trailing slash; `default_browser_return_url` and logout's `after` URL point at the app.
- [ ] The login, registration, recovery, verification, settings and error UIs render Kratos flows from their nodes; form `action` is always the flow's `ui.action` ([[13 - Building a Frontend for Kratos]]).
- [ ] The UI forwards the browser's `Cookie` header when fetching flows, and nothing else.
- [ ] Middleware calls `whoami`, distinguishes `401`, `403` and outage, and fails closed on outage.
- [ ] Any `whoami` cache is keyed by a hash of the cookie, lives seconds, and is bypassed for sensitive actions.
- [ ] App-side idle timeout that revokes the session at Kratos.
- [ ] App data keyed by `identity.id`; roles and flags that users must not edit live in `metadata_public` (readable by the app through `whoami`) or in the app's own tables, never in traits.
- [ ] Every state-changing app endpoint has a CSRF defence (`http.CrossOriginProtection`, tokens, or both); no state changes on `GET`.
- [ ] Logout goes through Kratos's logout URL; "sign out on all other devices" calls the public `DELETE /sessions`, which revokes every session of the identity except the current one (`deleteMySessions` in `session/handler.go`).
- [ ] Account disable in the admin console also revokes all sessions.
- [ ] Session settings decided and written down: `session.lifespan`, `session.cookie.persistent`, `selfservice.flows.settings.privileged_session_max_age`, `session.whoami.required_aal`.
- [ ] `kratos cleanup sql` scheduled; database backups encrypted; secrets in a secret store with a rotation plan.

## Security review checklist

| Check | How to verify | Why |
|---|---|---|
| Admin API unreachable from outside | From a workstation: `curl https://auth.example.com/admin/identities` fails; from a random pod: blocked by network policy | It has no authentication and can export password hashes and decrypted OIDC tokens ([[10 - Admin APIs and Identity Management]]) |
| No password ever reaches the app | Grep the app's access and debug logs for `password=`; check that form actions point at Kratos | The app is not in the credential path |
| Session cookie attributes | DevTools → Application → Cookies: `HttpOnly`, `Secure`, `SameSite=Lax` or `Strict`, expected `Domain` | Theft and cross-site sending ([[03 - Cookies in Depth]]) |
| HTTP redirects to HTTPS everywhere, with HSTS | `curl -I http://app.example.com/` | Kratos's `return_to` checks and `Secure` cookies assume HTTPS ([[08 - Open Redirects, Fixation, Hijacking and Replay]]) |
| Client IP and location headers overwritten at the edge | Send `True-Client-IP: 203.0.113.7` and inspect the device record | Kratos trusts them without a proxy check |
| App endpoints reject cross-site unsafe requests | Cross-site form post in a test browser | Section 3 |
| Revocation takes effect within the cache TTL | Revoke through admin, retry immediately and after the TTL | Section 4 |
| Idle timeout enforced and revokes at Kratos | Wait out the timeout; `whoami` with the old cookie must answer `401` | Section 5 |
| Logout revokes server-side | Replay a copied cookie after logout | Section 6 |
| Outage fails closed | Stop Kratos in staging | Section 7 |
| Authorization covers every object route | Two-user test: Asha requests Ravi's object IDs | Insecure direct object references are the app's bug, not Kratos's |
| Roles not stored in traits | Read the identity schema | Users edit their own traits |
| CSRF failure logs not shipped to wide audiences | Search Kratos logs for `received_cookies` | Kratos logs full cookie values on some CSRF failures ([[06 - CSRF]]) |
| Login timing does not matter for the threat model, or is mitigated | [[04 - Registration and Login]] measures a timing difference for unknown identifiers | Account enumeration |

## In the homelab

This pattern covers your own applications that can call `whoami` themselves. None of the homelab's current apps fits it directly: Grafana and Airflow speak OpenID Connect and need Hydra in front of Kratos ([[02 - Web App and APIs with Hydra Tokens]], [[09 - Grafana and Airflow via OIDC]]), and vmui has no login at all, so it needs a gateway that calls `whoami` on its behalf ([[08 - Login Wall for vmui and VictoriaLogs]]). The gateway variant is the same pattern with the middleware moved into Envoy Gateway or Oathkeeper ([[03 - Edge Authentication Patterns]]). Nothing has been deployed; the choice belongs to [[02 - Capstone Architecture Options and Trust Boundaries]].

## When to use this pattern

| Situation | Use |
|---|---|
| One web app (server-rendered or a single-page app served from the same site) and its own API, used by people | This pattern |
| Several of your own apps under one parent domain, all able to call `whoami` | This pattern with topology A, or a gateway calling `whoami` ([[03 - Edge Authentication Patterns]]) |
| Off-the-shelf apps that only speak OpenID Connect, or third-party clients | Hydra with Kratos ([[02 - Web App and APIs with Hydra Tokens]]) |
| A mobile app or a partner calling your APIs | Tokens ([[03 - Web, Mobile and Backend APIs]]) |
| Enterprise customers who bring their own SAML (Security Assertion Markup Language) IdP | [[04 - Multi-Tenant B2B SaaS with Customer IdPs]] |
| Permissions based on sharing and hierarchies | This pattern plus Keto ([[07 - Fine-Grained Permissions with Keto]]) |

## Key takeaways

- A single web app needs a session, not OAuth. RFC 10017 §7.1 says so explicitly, and Kratos provides the session.
- Kratos owns identity, credentials and session validity. The app owns authorization, the idle timeout, the CSRF defence for its own forms, and its own data keyed by `identity.id`.
- The browser posts credentials straight to Kratos; the app only renders flows and forwards cookies.
- The middleware is small but must distinguish no session (`401`), missing second factor (`403`) and outage, and must fail closed on outage.
- Caching `whoami` trades latency for revocation delay; the verification run showed a revoked session working for exactly the cache lifetime.
- Kratos's admin API is the crown jewel of this design and has no authentication; network placement is its only protection.
- Choose the topology on purpose: a same-origin path proxy keeps cookies host-only; sibling subdomains share them with every host under the parent domain.

## Common misconceptions

- **"Using Kratos means we no longer need CSRF protection."** Kratos protects its own forms. The app's `POST /notes` was open to cross-site requests until `http.CrossOriginProtection` closed it.
- **"Kratos logs idle users out."** It has no idle timeout; sessions last `session.lifespan` regardless of activity.
- **"A Kratos session tells us what the user may do."** It tells you who they are and how they authenticated. Authorization is the app's code or Keto.
- **"We should issue JWTs to our own frontend to be modern."** For one app on one site, tokens add storage, refresh and revocation problems that a cookie session does not have ([[10 - Tokens vs Sessions]]).
- **"Kratos being down should send users to the login page."** The login page needs Kratos too. Fail closed with a clear error.
- **"Roles can live in traits."** Users can edit their traits through the settings flow; use `metadata_public` or app tables.

## Self-check questions

1. Why does RFC 10017 advise against OAuth for a single-domain application, and what does it list as reasons one might still choose it?
2. In section 4 of the run, Asha's request succeeded after her sessions were revoked. Why, and what are the two ways to shorten that window?
3. Which component made the `403` decision in section 2 and which made it in section 3, and why did Kratos make neither?
4. Why does the app revoke the session at Kratos when its idle timeout fires, instead of just redirecting to login?
5. Compare topology A and topology B for cookie exposure.
6. The app's middleware gets a `500` from `whoami`. What should it do, and why not redirect to login?

> [!success]- Answers
> 1. Because OAuth was created for third-party and federated access to APIs, and replacing session management with it makes simple apps needlessly complex; a server-side cookie session suffices. It lists future flexibility (adding another domain later), existing library support, centralizing login, MFA (multi-factor authentication), account management and recovery at the OAuth server, and splitting authentication from resource serving. With Kratos, the third reason is already met without OAuth.
> 2. The app had cached the `whoami` answer for the 3 seconds that `Ory-Session-Cache-For` allowed. Shorten the TTL (or remove the cache), and bypass the cache for sensitive actions; an app with an event channel could also drop cache entries on revocation.
> 3. Section 2: the app's ownership and role check. Section 3: `http.CrossOriginProtection` in the app. Kratos only answers "who is this and is the session valid"; it knows nothing about notes, admin pages or the app's forms.
> 4. Forgetting locally leaves the cookie valid at Kratos, so anyone holding a copy could still use it, and any other app sharing the session would still accept it. Revoking at Kratos makes the timeout real everywhere.
> 5. In A, `cookies.domain: example.com` sends the session cookie to every host under `example.com`, and any of them can toss cookies into Kratos's scope. In B, Kratos is served on the app's own origin, the cookies are host-only, and no other host receives them. Cookie tossing from a sibling is possible in both, which is why untrusted content belongs on another registrable domain.
> 6. Return `503` (fail closed), perhaps after one quick retry. Redirecting to login sends the user to a flow that also needs Kratos, and treating outages as "not logged in" hides incidents and can create redirect loops.

## Exercises

1. Change the demo's middleware to skip the cache for `POST` requests, then rerun section 4 with a revocation followed immediately by a `POST`. Confirm that the `POST` is refused at once.
2. Replace the `metadata_public` role check with a Keto check (`notes:<id>#owner@<identity id>`) using the Keto demo from [[08 - Keto APIs, Deployment and Testing]].
3. Put a reverse proxy in front of the demo that serves Kratos under `/.ory/kratos/public/` on the app's port (topology B), set `serve.public.base_url` accordingly, and confirm with the cookie jar that both cookies are now host-only.
4. Add `aal=aal2` handling: give Ravi a TOTP credential, set `session.whoami.required_aal: highest_available`, and make the middleware redirect `403 session_aal2_required` to a second-factor login flow.

## What changed in your mental model?

Before: "Add an identity provider" means OAuth, tokens and an authorization server. After: for one app, the identity provider is a session service. Kratos authenticates and keeps the session; the app asks it on every request and makes every other decision itself. The engineering is in the joints: cookie forwarding, failing closed, cache lifetime versus revocation, an idle timeout Kratos does not provide, and CSRF protection for the app's own forms.

## Can you explain this to a teammate?

A teammate proposes adding Hydra so the notes app can "use proper JWTs between the frontend and the backend". Using the "Where each decision lives" table and section 4 of the run, explain in two minutes what Hydra would add, what it would cost, and what would make you revisit the decision.

## Red-team this design

> The notes app runs on `app.example.com` and Kratos on `auth.example.com` with `cookies.domain: example.com`. The marketing site `www.example.com` is a WordPress install. The app caches `whoami` answers for 15 minutes, keyed by identity ID, to save load. It stores a user's role in a `role` trait so the admin console can show it. Kratos's admin port is exposed through the same ingress as the public API, under `/admin`, "because the ingress has rate limiting". When Kratos is unreachable, the middleware redirects to `/login`. The app's forms rely on `SameSite=Lax` for CSRF.

What can go wrong?

> [!success]- Discussion
> - **WordPress inside the cookie scope:** a compromised plugin on `www.example.com` receives the session cookie on every request Asha makes there and can toss cookies into Kratos's scope. Topology B stops the cookie being sent there; only moving marketing to another registrable domain also stops tossing.
> - **15-minute cache keyed by identity:** a revoked or stolen session works for 15 minutes, and keying by identity means one valid session authenticates any cookie for the same identity, including a revoked one. Key by a hash of the cookie and keep TTLs to seconds.
> - **Role in a trait:** every user can make themselves an admin through the settings flow. Use `metadata_public` or app tables.
> - **Admin API on the public ingress:** anyone can list identities, revoke sessions, create an identity with a known password, or export hashes. Rate limiting is not authentication. Keep the admin API internal.
> - **Redirect to login on outage:** users loop between a broken login and the app, and monitoring sees a login problem instead of an outage. Return `503`.
> - **`SameSite=Lax` only:** sibling subdomains (the WordPress site) are same-site and can post forms with the cookie attached ([[06 - CSRF]]). Add `http.CrossOriginProtection` or tokens.

## Common interview and system-design question

*"Design authentication for a new web application. Do you use OAuth?"* A strong answer starts from the clients: one first-party web app on one site needs a server-side session in an `HttpOnly` cookie, not tokens, and cites the RFC 10017 §7.1 reasoning. It then names the identity service (Kratos, or any session-based identity system) and draws the joints: credentials go straight to the identity service, the app checks the session on every request and fails closed, authorization stays in the app, CSRF protection covers the app's own forms, an idle timeout is added where the identity service lacks one, and the admin API is kept off the network. Strong candidates explain when they would move to Hydra (a second client type, third-party integrations, apps that only speak OpenID Connect) and how this design migrates to it without changing identities, because `identity.id` stays the subject.

## What to build next

Do [[Lab 07 - Kratos End to End]] to build this pattern with the reference UI, then read [[02 - Web App and APIs with Hydra Tokens]], which adds Hydra for the moment a second client or an off-the-shelf app arrives. The session-cookie threat model behind this pattern is [[02 - Threat Model - Session Cookies]].

**Next:** [[02 - Web App and APIs with Hydra Tokens]]
