#iam-ory #reference #kratos

# Cookie and session settings cheatsheet

> [!abstract] What you will learn
> - Every `Set-Cookie` attribute and prefix, what it protects against, what it does not, and the specification section behind it.
> - The browser limits that silently drop cookies: size, count, lifetime and the `SameSite=None` rules.
> - Recommended attribute sets for session, CSRF and OAuth transaction cookies, and why each differs.
> - Session timeout and secret requirements from NIST SP 800-63B-4 and the OWASP Session Management Cheat Sheet.
> - Every cookie and session setting in Ory Kratos and Hydra v26.2.0, with its default and where that default departs from the guidance.

A cookie is a name-value pair the server asks the browser to store and send back on later requests ([[03 - Cookies in Depth]]). A session is the server-side record that a cookie, or a token, points to ([[04 - Sessions in Depth]]). The cookie specification in force is RFC 6265 (2011); its revision, draft-ietf-httpbis-rfc6265bis-22 (December 2025, here "6265bis"), describes what current browsers actually do, including `SameSite` and the name prefixes, and is the version cited below.

> [!question] Verify against current documentation
> 6265bis was still an Internet-Draft when this page was written (2026-11-29). Section numbers refer to draft 22. Browser-specific numbers below come from the Chromium source and Chrome 148 behaviour captured in [[03 - Cookies in Depth]]; other browsers may differ.

## Attributes

| Attribute | Effect | Protects against | Does not protect against | Defined in | Chapter |
|---|---|---|---|---|---|
| `Secure` | Sent only over `https`; a non-secure origin cannot set or overwrite it | Passive network theft | Anything once TLS is broken; JavaScript reading it | [6265bis §4.1.2.5](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-4.1.2.5), [§5.6.5](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-5.6.5) | [[03 - Cookies in Depth]] |
| `HttpOnly` | Hidden from `document.cookie` and other non-HTTP APIs | XSS (cross-site scripting) reading the value | XSS **using** the cookie by making requests from the page | [6265bis §4.1.2.6](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-4.1.2.6) | [[07 - XSS, Clickjacking and CSP]] |
| `Domain` | Absent: host-only cookie. Present: sent to that domain and all subdomains | Nothing; it **widens** scope | Sibling subdomains reading or tossing cookies | [6265bis §4.1.2.3](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-4.1.2.3), [§5.6.3](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-5.6.3) | [[02 - Origins, Sites and the Same-Origin Policy]] |
| `Path` | Sent only for matching request paths | Accidental sending | Any security boundary: pages on other paths of the same origin can still read it | [6265bis §4.1.2.4](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-4.1.2.4), [§8.5](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-8.5) | [[03 - Cookies in Depth]] |
| `Expires` / `Max-Age` | Absent: session cookie (gone when the browser session ends). `Max-Age` wins over `Expires`; `Max-Age=0` deletes | Long-lived theft value | Server-side session lifetime: NIST says expiry "SHALL NOT be relied upon to enforce session timeouts" | [6265bis §4.1.2.1](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-4.1.2.1), [§4.1.2.2](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-4.1.2.2) | [[04 - Sessions in Depth]] |
| `SameSite=Strict` | Never sent on cross-site requests, not even top-level links | CSRF, cross-site leaks | Same-site attackers (sibling subdomains) | [6265bis §4.1.2.7](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-4.1.2.7), [§8.8](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-8.8) | [[06 - CSRF]] |
| `SameSite=Lax` | Sent cross-site only on top-level navigations with safe methods (`GET`) | Cross-site `POST`, iframe and subresource CSRF | `GET` with side effects; same-site attackers | [6265bis §5.8.3](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-5.8.3) | [[06 - CSRF]] |
| `SameSite=None` | Sent on all requests; Chrome rejects it without `Secure` (captured) | Nothing | | [6265bis §4.1.2.7](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-4.1.2.7) | [[03 - Cookies in Depth]] |
| `SameSite` absent | "Default", treated like `Lax`; browsers MAY use **Lax-allowing-unsafe** (also sent on cross-site top-level `POST`). Chrome does so for cookies younger than 2 minutes (`kLaxAllowUnsafeMaxAge`) | | CSRF tests that pass or fail by timing | [6265bis §5.6.7.2](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-5.6.7.2) | [[03 - Cookies in Depth]] |
| `Partitioned` | Separate cookie jar per top-level site for embedded (third-party) contexts; requires `Secure` | Cross-site tracking via embeds | | CHIPS proposal (Cookies Having Independent Partitioned State), not in 6265bis | [[09 - Third-Party Cookies and Browser Privacy Changes]] |

## Name prefixes

Browsers match the prefix case-insensitively ([6265bis §5.4](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-5.4)).

| Prefix | Browser accepts the cookie only if | Guarantees to the server | Defined in |
|---|---|---|---|
| `__Secure-` | It has `Secure` and comes from a secure origin | Was set over HTTPS, cannot come from a plain-HTTP attacker | [6265bis §4.1.3.1](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-4.1.3.1) |
| `__Host-` | It has `Secure`, `Path=/`, and **no** `Domain` | Host-only: a sibling subdomain cannot set or overwrite it ("hews as closely as a cookie can to treating the origin as a security boundary") | [6265bis §4.1.3.2](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-4.1.3.2) |

## Limits that silently drop cookies

| Limit | Value | Source |
|---|---|---|
| Name + value | Over 4096 octets: whole cookie ignored | [6265bis §5.6](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-5.6); Chromium `kMaxCookieNamePlusValueSize = 4096` (`net/cookies/parsed_cookie.h`) |
| One attribute value | Over 1024 octets: that attribute ignored | 6265bis §5.6; Chromium `kMaxCookieAttributeValueSize = 1024` |
| Lifetime | `Expires`/`Max-Age` capped; limit "SHOULD NOT be greater than 400 days" | [6265bis §5.5](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-5.5) |
| Cookies per domain | Spec minimum 50 ([6265bis §6.1](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-6.1)); Chrome keeps 180 and then evicts a batch | Chromium `kDomainMaxCookies = 180` (`net/cookies/cookie_monster.cc`); captured in [[03 - Cookies in Depth]] |
| `Domain` | Rejected if it is a public suffix or does not domain-match the setting host | [6265bis §5.7](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-5.7) |
| `Secure` from HTTP | A non-secure connection cannot set a `Secure` cookie, nor overlay an existing one | [6265bis §5.7](https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis-22#section-5.7), steps 13 and 16 |

## Recommended attribute sets

| Cookie | Recommended `Set-Cookie` | Why this way | Chapter |
|---|---|---|---|
| App session (single host) | `__Host-sid=<opaque>; Secure; HttpOnly; Path=/; SameSite=Lax` (or `Strict`) | Matches NIST SP 800-63B-4 §5.1.1 and OWASP: host-only, HTTPS-only, script-inaccessible, opaque value | [[04 - Sessions in Depth]] |
| Session shared across subdomains | `sid=<opaque>; Domain=example.com; Secure; HttpOnly; Path=/; SameSite=Lax` | `__Host-` is impossible with `Domain`; every host under `example.com` now receives it, so every one of them is in the trust boundary | [[02 - Logged In Here but Not There]] |
| BFF session (backend for frontend holds the tokens) | Same as app session; tokens stay server-side | Browser never sees access or refresh tokens | [[06 - Threat Model - Backend for Frontend]] |
| CSRF token cookie (double submit) | `__Host-csrf=<random or HMAC>; Secure; Path=/; SameSite=Lax`; `HttpOnly` if the token also reaches the page another way | Token must be bound to the session to resist cookie tossing | [[06 - CSRF]] |
| OAuth transaction cookie (`state`, PKCE verifier, `nonce`) with the default query response mode | `__Host-oauth_tx=<id>; Secure; HttpOnly; Path=/; SameSite=Lax; Max-Age=600` | The callback is a cross-site top-level `GET`, which `Lax` allows; short lifetime | [[05 - state, nonce and PKCE - Who Protects Against What]] |
| Same, with `response_mode=form_post` | `SameSite=None; Secure; HttpOnly` | The callback is a cross-site `POST`, which `Lax` blocks (6265bis §5.8.3) | [[03 - Authorization Code Flow with PKCE]] |
| "Remember this device" | Separate cookie, separate lifetime, never a substitute for authentication | NIST: cookies "SHALL NOT be used instead of authentication" except AAL2 reauthentication after inactivity (§5.1) | [[05 - Session Lifetimes, Reauthentication and Step-Up]] |

## Session requirements

| Requirement | NIST SP 800-63B-4 | OWASP Session Management Cheat Sheet |
|---|---|---|
| Secret strength | At least 64 bits from an approved random bit generator ([§5.1](https://pages.nist.gov/800-63-4/sp800-63b.html#bindings)) | At least 64 bits of entropy from a CSPRNG (cryptographically secure pseudorandom number generator); for a stored token or split verifier, at least 128 bits, prefer 160 |
| New secret at login | "SHALL be generated by the session host in direct response to an authentication event" (§5.1) | Renew the session ID after any privilege level change, mandatory at login (prevents fixation) |
| Storage | | Verbatim tokens are acceptable only in a tightly controlled store; if read-only disclosure is a threat, store a hash of the verifier |
| Transport | Never fall back from HTTPS to HTTP (§5.1) | `Secure`, HSTS (HTTP Strict Transport Security) |
| CSRF | `POST`/`PUT` content SHALL carry a session identifier the RP verifies (§5.1) | [[06 - CSRF]] |
| Cookie attributes | HTTPS-only (SHALL), minimum hostnames and paths (SHALL), `HttpOnly` (SHOULD), expire near session end (SHOULD), `__Host-` and `Path=/` (SHOULD), `SameSite=Lax` or `Strict` (SHOULD), opaque value, no cleartext personal data (SHALL NOT) ([§5.1.1](https://pages.nist.gov/800-63-4/sp800-63b.html#sesscookies)) | `__Host-` recommended for session IDs; generic cookie name to avoid fingerprinting |
| Persistence | Session secrets used as bearer tokens SHOULD NOT be persistent across restarts (§5.1) | Non-persistent cookies when login need not survive browser sessions, but do not rely on browser closure: session restore can keep session cookies |
| Overall (absolute) timeout | AAL1: SHOULD be at most 30 days ([§2.1.3](https://pages.nist.gov/800-63-4/sp800-63b.html#aal1reauth)); AAL2: SHOULD be at most 24 hours ([§2.2.3](https://pages.nist.gov/800-63-4/sp800-63b.html#aal2reauth)); AAL3: SHALL be at most 12 hours ([§2.3.3](https://pages.nist.gov/800-63-4/sp800-63b.html#aal3reauth)) | Depends on the application |
| Inactivity (idle) timeout | AAL1: MAY; AAL2: SHOULD be at most 1 hour; AAL3: SHOULD be at most 15 minutes | Common: 2 to 5 minutes for high-value apps, 15 to 30 minutes for low-risk ones |
| Timeouts enforced where | Session activity SHALL reset the idle timer; reauthentication resets both ([§5.2](https://pages.nist.gov/800-63-4/sp800-63b.html#sessionreauthn)) | Server side, never only by cookie expiry |
| Logout | SHOULD be readily accessible (§5.1) | Invalidate server-side, then clear the cookie |

AAL means authentication assurance level, NIST's 1-to-3 scale of login strength ([[04 - Authentication Factors]]).

## Ory Kratos v26.2.0

Defaults from `embedx/config.schema.json` and `driver/config/config.go` unless noted.

| Setting | Default | Guidance | Ory v26.2.0 reality | Chapter |
|---|---|---|---|---|
| `session.cookie.name` | `ory_kratos_session` | `__Host-` prefix | No prefix by default; `__Host-` works only while no cookie domain is set | [[03 - Cookies in Depth]] |
| `cookies.domain` / `session.cookie.domain` | unset (host-only) | Minimum practical hostnames | Setting it shares the session with every subdomain | [[05 - Sessions, Cookies and Tokens in Kratos]] |
| `cookies.path` / `session.cookie.path` | `/` | | | |
| `cookies.same_site` / `session.cookie.same_site` | `Lax` | `Lax` or `Strict` | Matches | [[06 - CSRF]] |
| `cookies.secure` / `session.cookie.secure` | unset = `true` unless `--dev` | HTTPS-only | Never run `--dev` in production | [[14 - Running and Debugging Kratos]] |
| HttpOnly | always on, not configurable (`driver/registry_default.go`) | | Matches | |
| Cookie value | Session token inside a `gorilla/sessions` cookie authenticated and encrypted with `secrets.cookie` (falls back to `secrets.default`) | Opaque | Rotating `secrets.cookie` without keeping the old one signs everyone out; list the new secret first | [[03 - Cookies in Depth]] |
| `session.cookie.persistent` | `true` (`Max-Age` = remaining lifespan) | NIST: SHOULD NOT be persistent | **Departs from NIST**; set `false` for shared or high-value use. Also affects Hydra's remember behaviour when Kratos is the login app | [[04 - Sessions in Depth]] |
| `session.lifespan` | `24h` | AAL2: at most 24 hours | Matches AAL2 overall timeout | [[05 - Session Lifetimes, Reauthentication and Step-Up]] |
| Idle timeout | **none exists** | AAL2: at most 1 hour | Enforce in your app or proxy, or keep `lifespan` short | [[04 - Sessions in Depth]] |
| `session.earliest_possible_extend` | unset = `session.lifespan` (extend any time) | | Extension only via admin `PATCH /admin/sessions/{id}/extend` | [[05 - Sessions, Cookies and Tokens in Kratos]] |
| `session.whoami.required_aal` | `highest_available` | | `aal1` lets single-factor sessions through even for users with 2FA | [[08 - MFA, Passkeys and Step-Up in Kratos]] |
| `selfservice.flows.settings.privileged_session_max_age` | `1h` | Reauthenticate before sensitive changes | Sessions older than this must log in again before changing settings | [[03 - Self-Service Flows Explained]] |
| `session.whoami.tokenizer.templates.<name>.ttl` | `1m` | | JWT has no `aud` unless your claims mapper adds it ([[02 - JWT Claims and Validation Checklist]]) | [[05 - Sessions, Cookies and Tokens in Kratos]] |
| Session token format | `ory_st_` + 32 alphanumeric characters from `crypto/rand` (about 190 bits) | At least 64 bits | Matches | [[04 - Sessions in Depth]] |
| Token storage | **Verbatim**, looked up `WHERE token = ?` (`persistence/sql/persister_session.go`) | Hash if read access to the store is a threat | Protect database, replicas and backups like a credential vault | [[04 - Sessions in Depth]] |
| New token at login | New session when none exists or the identity changes; `refresh=true` and step-up reuse the token | Renew on privilege change | A token copied at AAL1 is still valid after step-up to AAL2 | [[08 - Open Redirects, Fixation, Hijacking and Replay]] |
| CSRF cookie | `csrf_token_<sha256 of public URL>`, `HttpOnly`, `Max-Age` 1 year (`x/nosurfx/nosurf.go`, ory/nosurf) | | Pairs with the `csrf_token` form field | [[06 - CSRF]] |
| CSRF failure logging | Logs the received cookies unredacted at warn level | Never log session secrets | Session cookie values end up in logs; restrict log access | [[02 - Threat Model - Session Cookies]] |
| Device and location on sessions | Taken from client IP and location headers without checking the proxy | | Spoofable from the LAN; overwrite them at the gateway | [[02 - Threat Model - Session Cookies]] |
| Admin API | Unauthenticated, can list and revoke sessions | | Network-isolate port 4434 | [[10 - Admin APIs and Identity Management]] |

## Ory Hydra v26.2.0

Defaults from `spec/config.json`, `driver/config/provider.go` and `consent/strategy_default.go`. Hydra's cookies remember the login at Hydra and protect the login, consent and device flows; they are separate from Kratos's.

| Setting or cookie | Default | Ory v26.2.0 reality | Chapter |
|---|---|---|---|
| `serve.cookies.names.session` | `ory_hydra_session` | Set only when the login app accepts with `remember: true`; `HttpOnly` | [[03 - The Login and Consent Challenge Flow]] |
| Session cookie lifetime | `ttl.authentication_session` = `720h`, or `remember_for` if greater than 0 | `remember_for: 0` therefore gives a **720-hour** cookie, not a browser-session cookie | [[03 - The Login and Consent Challenge Flow]] |
| `serve.cookies.names.login_csrf`, `consent_csrf`, `device_csrf` | `ory_hydra_login_csrf`, `ory_hydra_consent_csrf`, `ory_hydra_device_csrf` | Login and consent names get a per-client suffix; lifetime `ttl.login_consent_request` = `30m` | [[11 - Common Hydra Mistakes and Debugging]] |
| Dev-mode suffix | `_dev` appended to every cookie name | Seeing `ory_hydra_session_dev` means Hydra runs with `--dev` | [[11 - Common Hydra Mistakes and Debugging]] |
| `serve.cookies.same_site_mode` | `None` | Downgraded to `Lax` when the issuer is not `https` (`CookieSameSiteMode`); `None` is needed because OAuth flows arrive cross-site | [[03 - Cookies in Depth]] |
| `serve.cookies.same_site_legacy_workaround` | `false` | Adds a second cookie without `SameSite` for old browsers | |
| `serve.cookies.secure` | `false`, consulted only in dev mode | Outside dev mode cookies are always `Secure` | [[03 - Cookies in Depth]] |
| `serve.cookies.domain` | unset | | |
| `serve.cookies.paths.session` | `/` | | |
| Logout | Clears Hydra's session cookie | Revokes no access or refresh tokens | [[08 - Logout in Hydra]] |

## Debugging quick reference

| Symptom | Usual cookie cause | Where explained |
|---|---|---|
| Login succeeds, next request anonymous | `Secure` cookie over HTTP; `SameSite=None` without `Secure`; `__Host-` with `Domain`; over 4096 bytes; `Domain` set to a sibling or public suffix | [[03 - Cookies in Depth]], [[07 - The Usual Suspects]] |
| Logged in at `auth.example.com`, not at `app.example.com` | Host-only cookie on another host | [[02 - Logged In Here but Not There]] |
| CSRF error from Kratos behind a proxy | CSRF cookie from another host or scheme, or dropped by the proxy | [[06 - CSRF]], [[06 - Reading Ory Logs and Errors]] |
| Everyone logged out after a deploy | `secrets.cookie` rotated without the old value, or cookie name or domain changed | [[08 - Session Loss After Deployment and Other Production Surprises]] |
| OAuth callback says "state mismatch" with `form_post` | Transaction cookie `SameSite=Lax` | Recommended attribute sets above |
| Random logouts on a busy domain | More than 180 cookies for the domain in Chrome | [[03 - Cookies in Depth]] |

**Next:** [[04 - SAML Cheatsheet]]
