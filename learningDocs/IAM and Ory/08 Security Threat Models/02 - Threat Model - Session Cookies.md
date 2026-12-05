#iam-ory #threat-models #kratos

# Threat model: session cookies

> [!abstract] What you will learn
> - The complete threat model for a browser session carried in a cookie, from the moment Kratos sets `ory_kratos_session` to logout: twelve attack vectors across seven trust boundaries.
> - Why a session cookie is a bearer credential, and what that means for theft from the device, the network, the logs and the database.
> - Which protections Kratos v26.2.0 gives you by default (`HttpOnly`, `Secure`, `SameSite=Lax`, a fresh session at every login, server-side logout) and which are yours to add (idle timeout, log hygiene, header overwriting, HTTPS enforcement, propagation of logout).
> - A verification run against Kratos in production mode that replays a stolen cookie, reads a working session out of the database, finds a cookie in the log and proves that logout and revocation are real.
> - A real finding in the homelab: Airflow's public login sets its session cookie without `Secure` on a site that also answers over plain HTTP.
> - Which detection signals are worth building, and which residual risks no cookie setting can remove.

## The system under review

This model covers the browser session that follows a successful login: the Kratos session cookie on `auth.example.com` that `app.example.com` relies on, the session row behind it, the ways a session ends, and the application sessions that apps create from it, including Hydra's own login cookie when Kratos is Hydra's login provider ([[09 - Hydra and Kratos Together]]). How the session is obtained in the first place is [[01 - Threat Model - Password Authentication]]. Tokens kept in browser storage or mobile apps are [[14 - Threat Model - Token Storage in Browsers and Mobile]], and the backend-for-frontend pattern, whose own cookie carries the same risks, is [[06 - Threat Model - Backend for Frontend]].

Assumptions: Kratos v26.2.0 with its default session and cookie settings, running in production mode (not `--dev`). The application checks sessions by forwarding the cookie to `GET /sessions/whoami`, directly or through a gateway ([[05 - Sessions, Cookies and Tokens in Kratos]]). Mallory has the capabilities from the book's conventions: her own sites, links and emails, the same Wi-Fi as Asha, but not TLS-breaking or server memory.

```mermaid
flowchart LR
    subgraph Z1["Asha's device"]
        BR(["Browser cookie jar"])
    end
    subgraph Z2["Other sites and siblings"]
        EV(["evil.example"])
        SIB(["blog.example.com: same site, different origin"])
    end
    subgraph Z3["Edge: terminates TLS"]
        GW["Gateway or CDN"]
    end
    subgraph Z4["Identity zone"]
        KP["Kratos public API"]
        KA["Kratos admin API"]
        DB[("Kratos database: session rows with tokens")]
    end
    subgraph Z5["Apps zone"]
        APP["app.example.com and tools with their own sessions"]
    end
    subgraph Z6["Operations"]
        LOG[("Log store")]
        OP(["Ravi, CI, other pods"])
    end
    BR -->|"F1 every request carries the cookie"| GW
    EV -.->|"F8 cross-site requests, links"| BR
    SIB -.->|"F8 can set cookies for example.com"| BR
    GW -->|"F2 cookie forwarded to whoami"| KP
    KP -->|"F3 Set-Cookie at login and logout"| GW
    GW -->|"F7 identity to the app"| APP
    KP -->|"F5 session lookup by token"| DB
    KP -->|"F4 request logs"| LOG
    GW -->|"F4 access logs"| LOG
    OP -->|"F6 list, revoke, extend sessions"| KA
    KA --> DB
```

## 1. Assets

| ID | Asset | Why it matters |
|---|---|---|
| A1 | The `ory_kratos_session` cookie in Asha's browser | Whoever presents it is Asha, at every app behind Kratos, until it expires or is revoked |
| A2 | The session tokens in the Kratos database and its backups | Kratos stores the `ory_st_…` token verbatim; each active row is a working session |
| A3 | `secrets.cookie` | Encrypts and authenticates the cookie envelope; losing it, or rotating it carelessly, affects every session |
| A4 | Application sessions created from the Kratos session: Grafana's and Airflow's own cookies, Hydra's `ory_hydra_session` | They outlive the Kratos session unless something ends them |
| A5 | The ability to end a session: logout, "sign out everywhere", admin revocation | The only response to theft for a bearer credential |
| A6 | Session metadata: device IP, user agent, authentication time, assurance level | Feeds detection and decisions such as step-up |

## 2. Actors

| ID | Actor | Position | Capability |
|---|---|---|---|
| P1 | Asha | Her browser, sometimes a shared or borrowed computer | Logs in, forgets to log out, clicks links |
| P2 | Ravi | Operator, `kubectl` | Revokes sessions through the admin API during incidents |
| M1 | Mallory with malware on Asha's device | Inside the device boundary | Copies the browser's cookie store (an "infostealer") and replays cookies from her own machine |
| M2 | Mallory with script execution in a page | An XSS (cross-site scripting) bug on `app.example.com` or on any sibling host that receives the cookie | Runs JavaScript in Asha's browser while the page is open |
| M3 | Mallory on the network | The same Wi-Fi, a hostile hotspot | Reads any request sent over plain HTTP |
| M4 | Mallory's websites | `evil.example`, or a sibling she controls such as an abandoned `promo.example.com` | Makes Asha's browser send requests, follow links, or receive cookies scoped to `example.com` |
| M5 | A log reader | Anyone with access to the gateway, Kratos or APM (application performance monitoring) logs, or a HAR file (a browser's recorded network traffic) in a support ticket | Reads whatever was logged |
| M6 | A database or backup reader | A leaked backup, an analytics replica | Reads the `sessions` table |
| M7 | Anything that reaches the admin API | A compromised pod, a misrouted ingress | Lists, extends and revokes any session, with no credentials |

## 3. Trust boundaries

| ID | Boundary | Flows | What the receiving side must not assume |
|---|---|---|---|
| B1 | Asha's device to the network | F1 | That the request comes from Asha's device, over HTTPS |
| B2 | One origin to other origins and sites in the browser | F8 | That a request carrying the cookie was intended by Asha, or that a cookie was set by `auth.example.com` |
| B3 | Edge to identity and apps zones | F2, F3, F7 | That client IP headers are genuine, and that nothing at the edge stores the cookie |
| B4 | Services to the log store | F4 | That logs contain no credentials |
| B5 | Kratos to its database | F5 | That only Kratos reads the `sessions` table and its backups |
| B6 | Operators and cluster to the admin API | F6 | That whoever calls it is Ravi |
| B7 | The Kratos session to downstream sessions | F7 | That ending the Kratos session ends the app's and Hydra's sessions too |

B2 is the boundary people forget. Two hosts under `example.com` are different origins but the *same site*, so `SameSite` does not separate them, and either can set cookies for the whole of `example.com` ([[02 - Origins, Sites and the Same-Origin Policy]], [[03 - Cookies in Depth]]).

## 4. Attack vectors

| ID | Boundary, STRIDE | Attack vector | Assets |
|---|---|---|---|
| T1 | B1; S | **Theft from the device and replay.** Malware (M1) copies the cookie store, or someone uses a shared computer after Asha. Mallory sends the cookie from her own machine with her own user agent and address. Nothing binds the cookie to Asha's browser. | A1 |
| T2 | B2; S, E | **Script in the page.** An XSS bug (M2) runs in Asha's session. `HttpOnly` stops it reading the cookie, but the script can send any request the page can, with the cookie attached, for as long as the page is open. A sibling host that receives a `Domain=example.com` cookie extends the bug surface to every subdomain. | A1, A5 |
| T3 | B4; I | **Credentials in logs.** A gateway logs `Cookie` headers, an APM agent captures them, a HAR file is attached to a ticket, or Kratos itself writes the cookie into a warning when a request fails its global CSRF (cross-site request forgery) check. The log reader (M5) replays it. | A1 |
| T4 | B5; I, then S | **Database or backup read.** M6 reads the `sessions` table; every active row's `token` works as `X-Session-Token`. A leaked `secrets.cookie` adds little on its own, because a forged envelope still needs a valid token inside, but together with a database read it lets Mallory mint browser cookies for every session. | A2, A3 |
| T5 | B1; I | **Plain-HTTP exposure.** A cookie without `Secure` (or a Kratos accidentally run with `--dev`) is sent on any `http://` request, and a site that answers HTTP without redirecting and without HSTS (HTTP Strict Transport Security) gives M3 a reason for the browser to make one. | A1, A4 |
| T6 | B1; S | **Long-lived sessions.** Kratos sessions last 24 hours, the cookie is persistent, and activity does not move the expiry; there is no idle timeout at all. A walked-away laptop or a stolen cookie stays valid for the whole lifespan. | A1 |
| T7 | B7; S, R | **Logout that ends only one session.** Asha logs out of Kratos, but Grafana keeps its own session cookie, Hydra's login cookie remembers her, and tokens issued through Hydra stay valid. Mallory, holding any of those, keeps access. | A4, A5 |
| T8 | B2; S, T | **Fixation, planted sessions and login CSRF.** Mallory plants a session in Asha's browser: her own valid Kratos cookie, set from a sibling host that can write `example.com` cookies. Kratos sees a valid session at the login page and does not show the form, so Asha works inside Mallory's account and types her data into it. | A1, A5 |
| T9 | B2; T, E | **Cross-site request forgery.** `evil.example` makes Asha's browser send a state-changing request to an app that trusts the cookie alone. `SameSite=Lax` blocks cross-site `POST`s but not top-level `GET`s, and Hydra's cookies default to `SameSite=None` ([[06 - CSRF]]). | A1, A4 |
| T10 | B2, B3; I, E | **Over-broad cookie scope.** `session.cookie.domain: example.com` sends the session to every host under the domain, including ones run by third parties (a hosted status page, a marketing site). A proxy that forwards the original `Cookie` header gives every upstream the full Kratos session, enough to call Kratos's settings flow as Asha. | A1 |
| T11 | B3; R, S | **Forged device data hides the hijack.** Kratos records the session's IP from client-supplied headers (`True-Client-IP`, `X-Forwarded-For`, Cloudflare headers) without a trusted-proxy check, so Mallory's replay can look as if it came from Asha's city, and any alert built on Kratos's device data is blind. | A6 |
| T12 | B6; E, D | **Admin control of sessions.** M7 calls the admin API: `PATCH /admin/sessions/{id}/extend` keeps a stolen session alive indefinitely, `DELETE /admin/identities/{id}/sessions` logs out anyone, `GET /admin/sessions` lists everyone's. No credentials are needed. | A5, A1 |

## 5. Impact

| ID | If it succeeds | Likelihood | Impact |
|---|---|---|---|
| T1 | Mallory is Asha at every app until expiry (24 hours by default) or revocation, with MFA (multi-factor authentication) already satisfied | High: infostealer malware routinely targets browser cookie stores | High |
| T2 | Any action Asha can take, while the page is open; with a shared-domain cookie, a bug on any sibling is enough | Medium | High |
| T3 | Every session that passed through the logs, for whoever can read them | Medium | High |
| T4 | Every active session at once | Low to medium | Critical |
| T5 | Session theft on hostile networks | Low with `Secure` and HSTS; medium without (see the homelab section) | High |
| T6 | Extends T1 and the unattended-computer case to the full lifespan | High (default behaviour) | Medium |
| T7 | Mallory keeps app access after Asha's logout or a revocation | High (default behaviour for tokens and app sessions) | High |
| T8 | Asha's data ends up in Mallory's account; with login CSRF, Mallory can later read it | Low: needs a sibling host or a CSRF gap | Medium |
| T9 | Unwanted state changes as Asha | Low for Kratos's own flows, which have CSRF tokens; depends on each app | Medium to high |
| T10 | Third parties receive working sessions | Medium where subdomains are many | High |
| T11 | Hijacks go unnoticed; forensics are misleading | High wherever the edge does not overwrite headers | Medium |
| T12 | Indefinite persistence for stolen sessions, or mass logout | Low if the admin API is isolated | High |

## 6. Controls

| ID | Control | Against | Enforced at | How to test |
|---|---|---|---|---|
| C1 | Keep Kratos's cookie attributes: `HttpOnly` (hard-coded), `Secure` (automatic outside `--dev`, so never run production with `--dev`), `SameSite=Lax` or `Strict` for admin tools. Leave `session.cookie.domain` unset unless a shared session is required, and then use the narrowest parent. NIST SP 800-63B-4 asks that session cookies "SHALL be tagged to be accessible only on secure (i.e., HTTPS) sessions" and "SHALL be accessible to the minimum practical hostnames and paths" ([§5.1.1](https://pages.nist.gov/800-63-4/sp800-63b.html#sesscookies)) | T2, T5, T9, T10 | Browser, by Kratos's `Set-Cookie` | The login response's `Set-Cookie` has `HttpOnly; Secure; SameSite=Lax` and no `Domain` (section 1 below) |
| C2 | HTTPS only: redirect every `http://` request to HTTPS at the edge and send `Strict-Transport-Security`. Also closes the Kratos `return_to` open redirect that works only over plain HTTP ([[08 - Open Redirects, Fixation, Hijacking and Replay]]) | T5 | Edge | `curl -I http://…` returns `301` or `308` to `https://`; HTTPS responses carry HSTS |
| C3 | Lifetimes to match risk: a `session.lifespan` per application class, `persistent: false` for admin tools, an idle timeout enforced in the app or proxy (Kratos has none), and step-up (`refresh=true`, `aal2`) before sensitive actions | T1, T6 | App or proxy, and Kratos | An idle session is refused after the chosen timeout; a sensitive action triggers re-authentication |
| C4 | Revocation that works and reaches everything: Kratos logout and admin revocation are server-side (verified below); add `revoke_active_sessions` after password change and recovery; on logout, also end app sessions (back-channel logout or short app sessions) and Hydra consent and tokens, because Hydra's logout revokes no tokens ([[08 - Logout in Hydra]]) | T1, T7 | Kratos, Hydra, each app | After logout or revocation, the old Kratos cookie, the app's own cookie and the access token are all refused |
| C5 | No credentials in logs: gateways and APM never record `Cookie`, `Set-Cookie` or `Authorization`; the log pipeline drops Kratos's `received_cookies` field; logs live in a restricted store; HAR files are redacted before sharing. OWASP: "Do not log raw session IDs" ([Session Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html#logging-sessions-life-cycle-monitoring-creation-usage-and-destruction-of-session-ids)) | T3 | Edge, Kratos log pipeline | A scheduled search for `ory_kratos_session` and `received_cookies` in every log store finds nothing |
| C6 | Protect the session store as you would a password vault: Kratos stores tokens verbatim, unlike OWASP's identifier-and-verifier split, so encrypt backups, give database read access only to Kratos, and never feed a replica to analytics | T4 | Database side of B5 | A restore test proves backups are encrypted; database grants list only Kratos |
| C7 | CSRF defences in every app that trusts the cookie: Kratos's own flows carry CSRF tokens; your apps add a token, a custom header or Fetch Metadata checks; `SameSite` stays defence in depth ([[06 - CSRF]]) | T8, T9 | Each app | A cross-site form post to a state-changing endpoint is refused |
| C8 | XSS hardening on every host that receives the cookie: a strict nonce-based CSP (Content Security Policy) and `frame-ancestors 'none'` added at the proxy, because Kratos and Hydra set none ([[07 - XSS, Clickjacking and CSP]]) | T2 | Edge and apps | Injected inline script is blocked and reported |
| C9 | The edge overwrites `True-Client-IP`, `X-Real-IP`, `X-Forwarded-For`, `Cf-Connecting-IP`, `Cf-Ipcity` and `Cf-Ipcountry` on every request to Kratos | T11 | Edge, at B3 | A request with a forged `True-Client-IP` shows the real address in the session's device record |
| C10 | The admin API is never routed, admitted by NetworkPolicy only from the callers that need it, and reached by operators through `kubectl port-forward` under RBAC (role-based access control) | T12 | Cluster network, at B6 | Port 4434 does not answer from another namespace |
| C11 | The login and settings UIs show who is logged in and offer "not you? log out"; users can list and end their sessions (`GET /sessions`, `DELETE /sessions`) | T8, T1 | UI | With a planted session, the login page shows Mallory's address instead of silently redirecting |
| C12 | Forward identity, not the cookie: the gateway or Oathkeeper passes an identity header or a short-lived signed token to upstreams and strips the Kratos cookie from upstream requests | T10 | Edge, at B3 | Upstream request logs contain no `ory_kratos_session` |
| C13 | `secrets.cookie` in a secret store, rotated by putting the new secret first and keeping the old one after it until sessions roll over ([[08 - Session Loss After Deployment and Other Production Surprises]]) | T4, availability of A1 | Deployment | A rotation does not log anyone out |

## 7. Detection signals

| ID | Signal | Vectors | Where it comes from | Starting threshold |
|---|---|---|---|---|
| D1 | One session used from two networks or user agents at the same time | T1, T3, T4 | The gateway, logging the edge-observed client address with a salted hash of the session identifier, joined with Kratos's `session_id` in its success log | Any concurrent use from two autonomous systems |
| D2 | Session cookie values in log stores | T3 | Scheduled search for `ory_kratos_session=`, `received_cookies`, `Cookie:` | Any |
| D3 | `security_csrf_violation` errors and `A request failed due to a missing or invalid csrf_token value` warnings | T9, T3 | Kratos log | A spike above baseline, or any from a new origin |
| D4 | Admin session calls (`/admin/sessions`, `/admin/identities/*/sessions`, `extend`) from anything except known operators | T12 | Kratos admin log, NetworkPolicy logs | Any |
| D5 | Requests on plain HTTP that carry a `Cookie` header | T5 | Edge access log (scheme plus a boolean "cookie present", never the value) | Any, once C2 is in place |
| D6 | Bursts of `No valid session` (`401` at `whoami`) | T1 replay after revocation, session guessing, a broken secret rotation | Kratos log, gateway | A spike above baseline |
| D7 | Sessions whose `expires_at` moves later than login time plus `session.lifespan` | T12 | Periodic admin listing compared with `authenticated_at` | Any not explained by your own extend calls |
| D8 | Content Security Policy violation reports, and request sequences per session that the UI never produces | T2 | CSP report endpoint, gateway | Any report naming an inline or foreign script |
| D9 | A session used again after a long idle gap, or close to the end of its lifespan from a new network | T6, T1 | Gateway, keyed by a hashed session ID | Idle gap longer than your idle-timeout target |
| D10 | App sessions, refresh grants or access tokens used after the user's logout or revocation time | T7 | App logs, Hydra token and introspection logs joined with Kratos logout events | Any |
| D11 | The login UI is opened in a browser that already holds a session for a different identity than the one the user then types | T8 | Login UI server (it calls `whoami` before rendering) | Any; show it to the user too (C11) |
| D12 | A `Set-Cookie` for the session with an unexpected `Domain`, or the session cookie name in upstream request logs | T10 | Synthetic check of the login response; upstream logs | Any |
| D13 | The device IP Kratos recorded at login differs from the address the edge saw for the same request | T11 | Kratos session device list compared with gateway logs | Any, until C9 is in place; afterwards it means C9 failed |

> [!warning] Trap: Kratos's device records are not a detection source on their own
> The verification below logged Asha in with `True-Client-IP: 203.0.113.7`, and the session's device record says `ip=203.0.113.7`; Mallory's replay with a different user agent and address left that record untouched. D1 must use the address the edge saw, after C9.

## 8. Residual risks

| ID | What remains | Why | Who accepts it |
|---|---|---|---|
| R1 | A cookie stolen from a compromised device works until expiry or revocation | Cookies are bearer credentials; NIST names "device bound session credentials" as an emerging remedy, which Kratos v26.2.0 does not implement | Product owner, by choosing lifespans; users, by keeping devices clean |
| R2 | Script running in the page can act through the session while the page is open | `HttpOnly` prevents reading the cookie, not using it | Every app owner; CSP reduces likelihood |
| R3 | A database or backup read yields working sessions | Kratos stores tokens verbatim; this is not configurable in v26.2.0 | Platform owner |
| R4 | Revocation does not reach app sessions, Hydra-issued access tokens or JWTs already issued | Each holds its own state or none; logout propagation is best-effort | Each app owner, by keeping their sessions and tokens short |
| R5 | The CDN (content delivery network) or tunnel provider sees every cookie | It terminates TLS by design | Whoever chose the provider, in writing |
| R6 | The idle timeout is custom code | Kratos has no setting for it; a bug there silently removes the control | App owner; test it |
| R7 | Concurrent-use detection is noisy and evadable | OWASP notes an attacker can share the victim's address behind NAT (network address translation) or a proxy, and mobile users change networks | Security owner |

## Verifying the model against Kratos v26.2.0

`demos/08-threat-models/02-session-cookies/` runs Kratos v26.2.0 in production mode (no `--dev`, so cookies get their production attributes) on a throwaway SQLite database, creates Asha and Mallory through the admin API, and plays several browsers by handling every cookie by hand in Python, so each `Set-Cookie` header is visible.

`kratos.yml` keeps all session and cookie defaults; the database comes from the `DSN` environment variable:

```yaml
serve:
  public: { base_url: "http://127.0.0.1:22110/", host: 127.0.0.1, port: 22110 }
  admin: { host: 127.0.0.1, port: 22111 }
identity:
  default_schema_id: person
  schemas: [{ id: person, url: "file://./identity.schema.json" }]
selfservice:
  default_browser_return_url: http://127.0.0.1:22112/
  flows:
    login: { ui_url: "http://127.0.0.1:22112/login" }
    settings: { ui_url: "http://127.0.0.1:22112/settings" }
    error: { ui_url: "http://127.0.0.1:22112/error" }
    logout: { after: { default_browser_return_url: "http://127.0.0.1:22112/goodbye" } }
  methods:
    password: { enabled: true, config: { haveibeenpwned_enabled: false } }
secrets:
  cookie: ["demo-cookie-secret-not-for-production"]
  cipher: ["32-long-secret-not-secure-AT-ALL"]
log: { format: json }
```

`probe.py` (standard library only) does a full browser login (start the flow with `Accept: text/html`, read the CSRF token from the flow, post the form), then tests each vector. The database test is a handful of lines, because nothing more is needed:

```python
con = sqlite3.connect("file:%s?mode=ro" % DB, uri=True)
rows = con.execute("SELECT s.token FROM sessions s JOIN identity_credential_identifiers i "
                   "ON i.identity_credential_id IN (SELECT id FROM identity_credentials WHERE identity_id = s.identity_id) "
                   "WHERE i.identifier = 'asha@example.com' AND s.active = 1").fetchall()
con.close()
print("  active session tokens for Asha in table sessions: %d, e.g. %s..." % (len(rows), rows[0][0][:10]))
print("  using one as X-Session-Token: %s" % whoami(headers={"X-Session-Token": rows[0][0]}))
```

Run it with `./run.sh`, which creates and deletes the database directory.

Output (captured 2026-11-29, Kratos v26.2.0 built from the tag with SQLite support, Python 3.13):

```text
run on 2026-11-29 with kratos (production mode, no --dev)
== 1. What a browser holds before and after login (T5, T8)
  before login, cookies: ['csrf_token_']; whoami: 401 No valid session credentials found in the request.
  login -> 303, Set-Cookie: ory_kratos_session=<428 chars> Path=/; Expires=Mon, 30 Nov 2026 10:19:51 GMT; Max-Age=86399; HttpOnly; Secure; SameSite=Lax
  whoami with the cookie: 200 session=7678236c... expires_at=2026-11-30T10:19:52
== 2. Logging in again issues a new cookie and a new session (T8)
  second browser: 200 session=88605f9e... expires_at=2026-11-30T10:19:53; same cookie value as the first: False
== 3. A planted session: Asha's browser already holds Mallory's cookie (T8)
  GET /self-service/login/browser -> 303 Location=http://127.0.0.1:22112/
  whoami afterwards is still: mallory@evil.example
== 4. A stolen cookie replayed from Mallory's machine (T1, T11)
  other User-Agent and X-Forwarded-For: 200 session=7678236c... expires_at=2026-11-30T10:19:52
  device record of Asha's session: ip=203.0.113.7 user_agent=AshaBrowser/1.0
== 5. No idle timeout, persistent cookie (T6)
  expires_at before and after 5 more requests: 2026-11-30T10:19:52 | 2026-11-30T10:19:52
== 6. Read access to the database is session theft (T4)
  active session tokens for Asha in table sessions: 2, e.g. ory_st_Kd8...
  using one as X-Session-Token: 200 session=88605f9e... expires_at=2026-11-30T10:19:53
== 7. CSRF failures and the log (T3)
  settings flow POST with a wrong csrf_token -> 403; log lines with Asha's cookie value: 0
  POST /no-such-path (guarded by nosurf, no token) -> 403; log lines with the cookie value: 1
    level=warning msg='A request failed due to a missing or invalid csrf_token value' received_cookies[ory_kratos_session].Value is the full cookie: True
  'cookie' header in ordinary request lines: ['Value is sensitive and has bee']
== 8. Logout and revocation are server-side (T7, T12)
  logout -> 303 Location=http://127.0.0.1:22112/goodbye
  Set-Cookie: ['ory_kratos_session=<428 chars> Path=/; Expires=Thu, 01 Jan 1970 00:00:01 GMT; Max-Age=0; HttpOnly; Secure; SameSite=Lax']
  Mallory replays the copied cookie after logout: 401 No valid session credentials found in the request.
  Asha's second browser (section 2) before admin revoke: 200 session=88605f9e... expires_at=2026-11-30T10:19:53
  DELETE /admin/identities/<asha>/sessions (no credentials sent) -> 204; second browser now: 401 No valid session credentials found in the request.
```

### Reading the output

- **Section 1, C1 holds.** Before login the browser held only Kratos's CSRF cookie and `whoami` said `401`: Kratos never issues a session before authentication, so there is nothing to fix in advance. The session cookie came with `HttpOnly; Secure; SameSite=Lax; Path=/`, no `Domain` (host-only), and `Max-Age=86399`: a persistent cookie for the 24-hour default lifespan. The 428-character value is Kratos's encrypted envelope, not the token itself ([[05 - Sessions, Cookies and Tokens in Kratos]]).
- **Section 2, fixation is not possible.** A second login produced a different cookie and a different session ID.
- **Section 3, but planting is.** With Mallory's valid cookie in the jar, starting a login did not show a form: Kratos answered `303` to the default return URL, and `whoami` still said `mallory@evil.example`. A UI that does not show who is signed in lets Asha work inside Mallory's account (T8). The planting itself needs a way to write the cookie, which is why C1's host-only scope and C7's CSRF defences matter.
- **Section 4, the cookie is a bearer credential.** The same cookie, sent with a different user agent and address, returned the same session. The device record still shows the address Asha's login *claimed* (`203.0.113.7` from `True-Client-IP`), which is T11.
- **Section 5, no idle timeout.** Seven authenticated requests over two seconds left `expires_at` exactly where it was. Activity neither extends nor shortens a Kratos session; only the lifespan or a revocation ends it.
- **Section 6, T4 confirmed.** A read-only connection to the database found both active sessions for Asha, and the raw `token` value worked as `X-Session-Token`. Database read access is session theft.
- **Section 7, T3 is real but narrow.** A wrong CSRF token on a settings flow was refused (`403`) without logging the cookie. A `POST` to a path guarded by Kratos's global `nosurf` middleware, with no token, logged a warning whose `received_cookies` field contained the complete cookie value. Kratos's ordinary request lines redact the `Cookie` header, so this one field is the leak ([[06 - CSRF]] found the same with a placeholder cookie; this run confirms it with a real session).
- **Section 8, revocation works server-side.** Logout answered `303` and cleared the cookie in the browser, and more importantly the copied value Mallory kept was refused afterwards: Kratos revoked the session, not just the cookie. The second browser stayed logged in until the admin call `DELETE /admin/identities/<asha>/sessions`, which needed no credentials (T12, and also the incident-response tool in C4).

The second run matched the first except for session IDs, timestamps and the token prefix, which are random or time-dependent.

## How it looks in Ory

| Setting or behaviour (v26.2.0) | Default | Vectors | Recommendation |
|---|---|---|---|
| `session.cookie.name` | `ory_kratos_session` | T10 | A `__Host-` name works only while no cookie domain is set ([[03 - Cookies in Depth]]) |
| `session.cookie.domain`, `cookies.domain` | unset: host-only | T2, T8, T10 | Leave unset, or set the narrowest parent; the schema says "Use with care!" |
| `session.cookie.same_site` | `Lax` | T9 | `Strict` for admin tools that tolerate arriving logged out from links |
| `Secure` | On unless `--dev` | T5 | Never run production with `--dev` |
| `HttpOnly` | Always (hard-coded) | T2 | Nothing to do |
| `session.cookie.persistent` | `true` | T6 | `false` for admin tools and shared computers |
| `session.lifespan` | `24h` | T1, T6 | Per application class |
| Idle timeout | None | T6 | In the app or proxy |
| Session token storage | Verbatim (`WHERE token = ?`) | T4 | Protect the database (C6) |
| Device IP source | Client headers, no trusted-proxy check | T11 | Overwrite at the edge (C9) |
| `CSRFFailureHandler` logging | Logs `received_cookies` unredacted | T3 | Filter in the log pipeline (C5) |
| Admin session endpoints | Unauthenticated, port 4434 | T12 | Never routed (C10) |
| Hydra `serve.cookies.same_site_mode` | `None` (downgraded to `Lax` without an `https` issuer) | T9 | Keep unless no cross-site flows exist ([[03 - Cookies in Depth]]) |
| Hydra `remember_for: 0` | A browser-session login, but the `ory_hydra_session` cookie lives 720 hours | T7 | Decide remember behaviour deliberately ([[08 - Logout in Hydra]]) |
| Hydra logout | Deletes Hydra's session; revokes no tokens or consent | T7 | Revoke explicitly (C4) |

> [!info] Standard versus implementation
> NIST SP 800-63B-4 says session cookies "SHOULD have the `__Host-` prefix and set `Path=/`", "SHOULD set `SameSite=Lax` or `SameSite=Strict`", and that their expiry "SHALL NOT be relied upon to enforce session timeouts" ([§5.1.1](https://pages.nist.gov/800-63-4/sp800-63b.html#sesscookies)). It also says session secrets used as bearer tokens "SHOULD NOT be persistent" ([§5.1](https://pages.nist.gov/800-63-4/sp800-63b.html#bindings)), which Kratos's default `persistent: true` does not follow. The defaults are Kratos's product choices; the standard is what you measure them against.

## In the homelab

Kratos is not deployed yet, but the apps it will protect already set session cookies, and one finding applies today. A read-only check on 2026-11-29 (`curl -I` and a `GET` of the login page, no login attempted) showed:

```text
https://airflow.sanskararora.in/auth/login/  -> 200, set-cookie: session=<value>; Expires=Tue, 29 Dec 2026 …; HttpOnly; Path=/; SameSite=Lax
http://airflow.sanskararora.in/auth/login/   -> 200 OK, Server: cloudflare, the same cookie set over plain HTTP
https://sanskararora.in/                     -> 200, no Strict-Transport-Security header
```

Airflow's `session` cookie has no `Secure` attribute, its public hostname answers plain HTTP without redirecting, and no HSTS header tells browsers to stop trying HTTP. That is T5: any `http://airflow.sanskararora.in/` request (a typed address, an old link, a hostile hotspot that rewrites one) carries the cookie in cleartext between the browser and Cloudflare. The cookie seen here was issued to an anonymous visitor; whether the cookie after login has the same attributes was not checked, because that would need a login. Grafana's configuration sets `cookie_secure: true` (`apps/homelab/monitoring/grafana/grafana.yaml`), so it is not affected in the same way.

> [!question] Verify against current documentation
> Airflow 3.2.2's login UI comes from its auth manager (the homelab sets a `defaultUser` for FAB, the Flask AppBuilder auth manager). For Flask-based sessions the setting is usually `SESSION_COOKIE_SECURE = True` in the webserver configuration, but where Airflow 3 reads it depends on the auth manager and chart version. Check the Airflow documentation for 3.2.2 before changing it. C2 (an HTTP-to-HTTPS redirect and HSTS at Envoy Gateway or Cloudflare) fixes the exposure regardless of the cookie flag.

For the capstone, three decisions from this model are yours, and [[03 - Capstone Identity Schema and Data Model]] and [[11 - Capstone Security Review and Threat Model]] take them up: the cookie domain (host-only behind one gateway, or `lab.sanskararora.in` rather than `sanskararora.in` so public names never receive it), the lifespan and persistence, and where the idle timeout lives.

## Security review checklist

- [ ] Kratos never runs with `--dev` in production; the login response's `Set-Cookie` shows `HttpOnly; Secure; SameSite=Lax` (or `Strict`).
- [ ] `session.cookie.domain` is unset, or set to the narrowest parent that only your own trusted hosts share; no third-party-hosted name sits under it.
- [ ] Every hostname redirects HTTP to HTTPS and sends `Strict-Transport-Security`.
- [ ] `session.lifespan` and `session.cookie.persistent` are chosen per application class; an idle timeout is implemented and tested outside Kratos.
- [ ] Sensitive actions require recent authentication (`refresh=true`, `aal2`, `privileged_session_max_age`).
- [ ] Logout and revocation reach app sessions and Hydra consent and tokens, not only the Kratos session.
- [ ] No component logs `Cookie`, `Set-Cookie` or `Authorization`; the log pipeline drops `received_cookies`; a scheduled search proves it.
- [ ] The Kratos database and its backups are restricted and encrypted, because tokens are stored verbatim.
- [ ] Every app that trusts the session has its own CSRF defence; Hydra's `SameSite=None` cookies are accounted for.
- [ ] A strict CSP and `frame-ancestors 'none'` are set on every host that receives the cookie.
- [ ] The edge overwrites client IP and location headers; concurrent-use detection uses the edge's view and a hashed session ID.
- [ ] Upstreams receive an identity header or a short-lived token, never the Kratos cookie.
- [ ] The admin API is unreachable from outside the identity zone; admin session calls are alerted on.
- [ ] `secrets.cookie` lives in a secret store and has a tested rotation procedure.

## Key takeaways

- A session cookie is a bearer credential: the verification replayed one from another client and it worked. Most of this model is about where copies of it can end up: devices, networks, logs, databases, sibling hosts and upstreams.
- Kratos v26.2.0's defaults are good where the cookie itself is concerned (`HttpOnly`, `Secure` outside dev mode, `SameSite=Lax`, host-only, a fresh session per login, real server-side logout and revocation).
- The gaps are around it: no idle timeout, tokens stored verbatim, device data taken from client headers, cookies logged on global CSRF failures, an unauthenticated admin API, and logout that does not reach app sessions or Hydra tokens.
- HTTPS enforcement with HSTS is part of session security; the homelab's Airflow login shows what happens without it.
- Detection must use what the edge sees, and must never log the cookie itself.
- Some risk remains whatever you configure: device theft, script in the page, a database read, the CDN's view.

## Common misconceptions

- **"`HttpOnly` protects the session from XSS."** It keeps the value from being read. The script can still use the session while it runs.
- **"Logout deletes the cookie, so the session is over."** Deleting the cookie only affects the honest browser. Kratos also revokes the session server-side, which is what stopped Mallory's copy; many apps do only the first.
- **"Kratos's session list shows where each device is."** It shows what each client claimed, unless the edge overwrites the headers.
- **"`SameSite=Lax` means we do not need CSRF tokens."** It does not cover top-level `GET`s, same-site siblings or Hydra's `SameSite=None` cookies.
- **"Sessions are revocable, so our users are logged out everywhere."** Only the Kratos session is. App sessions, Hydra's remember cookie and issued tokens follow their own rules.
- **"The cookie is encrypted, so a database leak is harmless."** The envelope is encrypted; the token inside it is stored verbatim in the database and works on its own.

## Self-check questions

1. Which three things in section 1 of the output show that Kratos follows C1 by default, and which attribute would you change for an admin tool?
2. Why did section 2 show fixation is impossible while section 3 showed a planted session works? What is the difference?
3. Which control makes section 4's device record trustworthy, and where is it enforced?
4. In section 7, why did one CSRF failure log the cookie and the other did not?
5. Mallory copied Asha's cookie, then Asha logged out. Which line of the output shows the copy stopped working, and what would have happened if logout only deleted the browser cookie?
6. Name two things that survive a Kratos logout in a system where Grafana logs in through Hydra.
7. Why does a NIST-style idle timeout need code outside Kratos?

> [!success]- Answers
> 1. `HttpOnly`, `Secure` and `SameSite=Lax` on the `Set-Cookie` line, with no `Domain` attribute (host-only). For an admin tool, set `persistent: false` (no `Max-Age`) and consider `SameSite=Strict`, plus a shorter `session.lifespan`.
> 2. Fixation needs a session identifier that exists before login and is kept after it; Kratos creates a new session at every login, so a pre-set identifier never becomes Asha's session. A planted session is a complete, valid session for Mallory's own account: Kratos sees a logged-in browser and skips the login form, so Asha ends up acting as Mallory. The defence is not to let anyone write the cookie (host-only scope, CSRF defences) and to show who is logged in.
> 3. C9: the edge overwrites `True-Client-IP`, `X-Forwarded-For`, `X-Real-IP` and the Cloudflare headers on every request to Kratos, so the address Kratos records is the one the edge saw.
> 4. The settings-flow failure was raised by the flow's own CSRF check, which returns an error without the cookie field. The `POST /no-such-path` failure was raised by the global `nosurf` middleware, whose `CSRFFailureHandler` logs `received_cookies` with the full values.
> 5. "Mallory replays the copied cookie after logout: 401". If logout only deleted the browser's cookie, the server-side session would still be active and Mallory's copy would keep returning 200 until expiry.
> 6. Grafana's own session cookie (unless Grafana handles front- or back-channel logout), Hydra's access and refresh tokens and consent, and possibly Hydra's `ory_hydra_session` cookie if only Kratos's logout ran.
> 7. Kratos has no inactivity setting: `whoami` does not slide the expiry (section 5), and the only ways to change it are a new login or the admin extend endpoint. The app or proxy has to record last activity and force re-authentication itself.

## Exercises

1. Add a section 9 to `probe.py` that sets `session.cookie.domain: example.com` in an overlay file and prints the new `Set-Cookie`. Then list every host under your own domain that would receive it.
2. Write a 40-line Go reverse proxy in front of the demo's Kratos that overwrites `True-Client-IP` and `X-Forwarded-For` with the TCP peer address (C9), and rerun section 4 through it. Confirm that the device record now shows `127.0.0.1`.
3. Implement an idle timeout in the same proxy: record the last request time per session ID from `whoami`, and after five idle minutes redirect to a login flow with `refresh=true`. Which residual risk in part 8 is now yours to test?
4. Write the log-pipeline filter for C5 (a Vector, Fluent Bit or plain Python filter) that drops `received_cookies` and any `cookie` header value, and test it on the demo's `kratos.log`.
5. Extend this model with a vector for browser extensions that request access to all sites, and decide which boundary they sit on.

## What changed in your mental model?

Before: session security is choosing the right cookie flags. After: the flags are the easy part, and Kratos already sets them well. The cookie is a bearer credential whose copies leak through devices, plain HTTP, logs, databases, sibling hosts and proxies, and the session it represents has a lifetime, a revocation path and downstream sessions that each need their own control. Detection needs the edge's view, never the cookie value. Some risk is permanent until sessions are bound to devices.

## Can you explain this to a teammate?

A teammate says "our cookies are `HttpOnly`, `Secure` and `SameSite`, so sessions are safe". In two minutes, using sections 4, 6 and 7 of the output, explain three ways a session is stolen despite those flags, and for each, the control and where it runs. Then use the Airflow finding to show why HTTPS enforcement belongs in the same conversation.

## Red-team this design

> Several internal tools live under `example.com`, behind one gateway that forwards all request headers, including `Cookie`, to every tool. Kratos sets its session cookie with `session.cookie.domain: example.com` so that one login works everywhere, `lifespan: 720h` and the default persistent cookie. The gateway's access log records all headers for debugging. A fraud rule alerts when a session's device IP changes country. Logout is a link to Kratos's logout URL. The marketing site `www.example.com` is hosted by an agency.

What can go wrong?

> [!success]- Discussion
> - **`Domain=example.com` with an agency-hosted `www`:** the agency's servers receive every user's session cookie (T10), and any XSS or takeover there can use or plant sessions (T2, T8). Use host-only cookies behind one gateway, or a narrower parent that only your tools share.
> - **Forwarding `Cookie` to every tool:** every tool, and every compromised tool, holds the full Kratos session and can call Kratos as the user. Forward an identity header or a short-lived signed token and strip the cookie (C12).
> - **30-day persistent sessions with no idle timeout:** a stolen cookie or an unattended laptop is good for a month (T1, T6).
> - **Logging all headers:** every session cookie lands in the log store (T3).
> - **Fraud rule on Kratos's device IP:** that IP comes from client headers unless the gateway overwrites them, so Mallory chooses the country (T11).
> - **Logout as a link to Kratos only:** each tool's own session and any tokens survive (T7). Propagate logout, and keep tool sessions short.

## Common interview and system-design question

*"How do you protect user sessions in a web application?"* A strong answer starts from "a session cookie is a bearer credential" and walks the copies: on the device (lifetimes, idle timeout, step-up, user-visible session lists), in transit (`Secure`, HTTPS redirect, HSTS), in the page (`HttpOnly`, CSP, and the admission that script can still use the session), across sites (`SameSite`, CSRF tokens, host-only scope and the same-site sibling problem), in logs (never log cookies; hash session IDs for correlation), and in the store (restricted access, verifier hashes if the product supports them). It covers revocation and how far it reaches (app sessions, tokens), detection from the edge's view, and fixation (a new session at login). It names residual risk honestly: device malware and in-page script, with device-bound session credentials as the direction of travel.

## What to build next

Do exercise 2 and keep the proxy: header overwriting, cookie stripping and the idle timeout from exercise 3 are all capstone requirements. Then apply this model to the homelab's apps today: for each, record the cookie attributes, whether HTTP redirects to HTTPS, and how logout behaves, and add the results to [[01 - Capstone Requirements and Inventory]]. The next threat model, [[03 - Threat Model - OAuth Clients]], moves from sessions to the applications that receive tokens.

**Next:** [[03 - Threat Model - OAuth Clients]]
