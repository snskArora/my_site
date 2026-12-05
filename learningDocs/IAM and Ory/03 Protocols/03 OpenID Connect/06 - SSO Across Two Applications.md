#iam-ory #protocols #hydra

# SSO across two applications

> [!abstract] What you will learn
> - What single sign-on (SSO) means in OpenID Connect: one session at the identity provider, a separate session in each application, and an ordinary login flow that simply skips the login form.
> - A captured run on Hydra v26.2.0: Asha logs in to `app-one`, then opens `app-two` and is logged in without typing anything, with every redirect and cookie shown.
> - How the `sid` and `auth_time` claims show that two ID tokens came from the same login.
> - The three request parameters that control SSO from the application side: `prompt=none`, `prompt=login` and `max_age`.
> - Hydra's part (the `ory_hydra_session` cookie and `skip=true`) and your login app's part (`remember`, `remember_for`).
> - Why SSO makes logout harder, which sets up [[07 - Session Management and Logout in OIDC]].

## The problem

Asha uses two internal applications, `app-one.example.com` and `app-two.example.com`. Both delegate login to `auth.example.com`. She logs in to the first in the morning. When she opens the second, she should not have to type her password again, yet the second application must still get its *own* ID token, addressed to it, that it can validate like any other.

OpenID Connect (OIDC) has no special "SSO message". SSO is a consequence of two facts: the identity provider (IdP, also called the OpenID Provider or OP) keeps a login session of its own in a cookie on its own domain, and every application runs the normal authorization code flow through the user's browser, which carries that cookie. When the second flow reaches the IdP, the IdP recognises the browser and finishes the flow without showing a form. [[01 - What SSO Really Means]] covers SSO in general; this chapter shows it at the protocol level.

## Three sessions, not one

After SSO there are three independent sessions:

| Session | Lives in | Created by | Ended by |
|---|---|---|---|
| IdP login session | Hydra's database, referenced by the `ory_hydra_session` cookie on the IdP's domain | Login app accepting with `remember: true` | Expiry (`remember_for`, `ttl.authentication_session`), logout at the IdP, admin API |
| `app-one` session | `app-one`'s own cookie and store | `app-one` after validating its ID token | `app-one` |
| `app-two` session | `app-two`'s own cookie and store | `app-two` after validating its ID token | `app-two` |

Applications never see the IdP cookie: it belongs to another domain. They see only ID tokens. The IdP never sees the application cookies. Everything that links the three is in the ID token claims:

- **`sub`**: the same user (with public subject identifiers, [[04 - UserInfo, Claims and Scopes]]).
- **`sid`**: the IdP session identifier. Front-Channel Logout 1.0 §1.2 defines a Session ID as an "Identifier for a Session", and Back-Channel Logout 1.0 §2.1 defines the `sid` claim for ID tokens as "String identifier for a Session". The same `sid` in two ID tokens means one IdP login session.
- **`auth_time`**: "Time when the End-User authentication occurred" (OIDC Core 1.0 §2). With SSO, the second ID token carries the *first* login's time.

```mermaid
sequenceDiagram
    participant B as Asha's browser
    participant A1 as app-one
    participant A2 as app-two
    participant H as Hydra (auth.example.com)
    participant L as Login and consent app
    Note over B,L: Morning, first login
    B->>A1: GET /
    A1-->>B: 302 to Hydra /oauth2/auth (client app-one)
    B->>H: GET /oauth2/auth
    H-->>B: 302 to login app (no session cookie, skip=false)
    B->>L: Login form, Asha types her password
    L->>H: accept login (subject asha, remember true)
    H-->>B: Set-Cookie ory_hydra_session (sid S), then consent, then 303 to app-one
    B->>A1: /callback?code=...
    Note over A1: ID token sub=asha sid=S auth_time=T
    Note over B,L: Later, second application
    B->>A2: GET /
    A2-->>B: 302 to Hydra /oauth2/auth (client app-two)
    B->>H: GET /oauth2/auth with ory_hydra_session cookie
    H-->>B: 302 to login app with skip=true, subject asha
    L->>H: accept at once, no form shown
    H-->>B: consent (skipped for a first-party client), 303 to app-two
    B->>A2: /callback?code=...
    Note over A2: ID token sub=asha sid=S auth_time=T, new aud and iat
```

Note what the browser still does in the second flow: every redirect, a login request, a consent request, a code exchange. SSO removes the *form*, not the *flow*.

## Seeing it: two apps, one Hydra

The demo runs Hydra v26.2.0 with in-memory storage, one login-and-consent app (port 20452) and two toy relying parties (RPs): `app-one` (20453) and `app-two` (20454, registered with `skip_consent: true` as a first-party client). A simulated browser (a Go HTTP client with a cookie jar) follows redirects one hop at a time and prints each one and every `Set-Cookie` from Hydra. The login app, from `main.go` (full source in `demos/03-protocols/03-06-sso-two-apps/`):

```go
	mux.HandleFunc("GET /login", func(w http.ResponseWriter, r *http.Request) {
		ch := r.URL.Query().Get("login_challenge")
		lr := call("GET", admin+"/oauth2/auth/requests/login?login_challenge="+ch, nil, "", "")
		client := lr["client"].(map[string]any)["client_name"]
		var body map[string]any
		if lr["skip"] == true {
			note(fmt.Sprintf("login app: skip=true, subject=%v, client=%v -> accept at once, no login form", lr["subject"], client))
			body = map[string]any{"subject": lr["subject"]}
		} else {
			note(fmt.Sprintf("login app: skip=false, client=%v -> LOGIN FORM SHOWN, Asha types her password; accept with remember=%v", client, remember))
			body = map[string]any{"subject": "asha", "amr": []string{"pwd"}, "remember": remember, "remember_for": 3600}
		}
		res := call("PUT", admin+"/oauth2/auth/requests/login/accept?login_challenge="+ch, body, "", "")
		http.Redirect(w, r, res["redirect_to"].(string), http.StatusFound)
	})
```

The consent app accepts at once if Hydra says `skip` (consent remembered) or the client has `skip_consent`, and otherwise "shows" a consent screen; it always accepts with `remember: true`.

> [!warning] Toy code
> No password is checked, there is no CSRF protection on forms, and the apps keep sessions in memory. The login app in this book's later modules is Kratos.

Steps: (1) `app-one` from a fresh browser, (2) `app-two` two seconds later, (3) `app-two` again, (4) `app-two` with `prompt=none` after dropping its local session, (5) `max_age=1`, (6) `prompt=login`, (7) `prompt=none` from a new browser, (8) a new browser where the login app accepts with `remember: false`, then `app-two`.

Output (Ory Hydra v26.2.0, Go 1.27.4, captured 2026-11-29). Two runs printed the same sequence of hops, decisions and claims; the `sid` values, client IDs (`aud`), times and cookie values are random or time-dependent. Cookie values are replaced with `...` by the program:

```text
Version:    v26.2.0

== 1. Asha opens app-one (no session anywhere)
   GET 127.0.0.1:20453/
   302 -> 127.0.0.1:20450/oauth2/auth
   302 -> 127.0.0.1:20452/login
   302 -> 127.0.0.1:20450/oauth2/auth
   302 -> 127.0.0.1:20452/consent
      Set-Cookie from 127.0.0.1:20450: ory_hydra_session_dev=...; Path=/; Expires=Sun, 29 Nov 2026 04:37:50 GMT; Max-Age=3600; HttpOnly; SameSite=Lax
   302 -> 127.0.0.1:20450/oauth2/auth
   303 -> 127.0.0.1:20453/callback
   [login app: skip=false, client=app-one -> LOGIN FORM SHOWN, Asha types her password; accept with remember=true]
   [consent app: CONSENT SCREEN SHOWN for app-one, Asha clicks allow]
   page: app-one: logged in as asha
   app-one ID token: sub=asha sid=0ae3527f-7888-416f-b24f-a84482820c93 auth_time=1795923470 iat=1795923471 aud=[a1454d11-689f-4346-a91b-ca79b802daa2]

== 2. Two seconds later, Asha opens app-two in the same browser
   GET 127.0.0.1:20454/
   302 -> 127.0.0.1:20450/oauth2/auth
   302 -> 127.0.0.1:20452/login
   302 -> 127.0.0.1:20450/oauth2/auth
   302 -> 127.0.0.1:20452/consent
   302 -> 127.0.0.1:20450/oauth2/auth
   303 -> 127.0.0.1:20454/callback
   [login app: skip=true, subject=asha, client=app-two -> accept at once, no login form]
   [consent app: app-two is first-party (skip_consent) -> accept without a screen]
   page: app-two: logged in as asha
   app-two ID token: sub=asha sid=0ae3527f-7888-416f-b24f-a84482820c93 auth_time=1795923470 iat=1795923473 aud=[7421fe87-188c-4c04-b57e-e631ab65e734]

== 3. app-two again: its own session answers, the IdP is not involved
   GET 127.0.0.1:20454/
   page: app-two: hello asha (local session)

== 4. app-two checks silently with prompt=none (its local session was dropped)
   GET 127.0.0.1:20454/?prompt=none
   302 -> 127.0.0.1:20450/oauth2/auth
   302 -> 127.0.0.1:20452/login
   302 -> 127.0.0.1:20450/oauth2/auth
   302 -> 127.0.0.1:20452/consent
   302 -> 127.0.0.1:20450/oauth2/auth
   303 -> 127.0.0.1:20454/callback
   [login app: skip=true, subject=asha, client=app-two -> accept at once, no login form]
   [consent app: skip=true for app-two (remembered) -> accept]
   page: app-two: logged in as asha
   app-two ID token: sub=asha sid=0ae3527f-7888-416f-b24f-a84482820c93 auth_time=1795923470 iat=1795923473 aud=[7421fe87-188c-4c04-b57e-e631ab65e734]

== 5. app-two asks for a fresh login with max_age=1
   GET 127.0.0.1:20454/?max_age=1
   302 -> 127.0.0.1:20450/oauth2/auth
   302 -> 127.0.0.1:20452/login
   302 -> 127.0.0.1:20450/oauth2/auth
   302 -> 127.0.0.1:20452/consent
      Set-Cookie from 127.0.0.1:20450: ory_hydra_session_dev=...; Path=/; Expires=Sun, 29 Nov 2026 04:37:53 GMT; Max-Age=3600; HttpOnly; SameSite=Lax
   302 -> 127.0.0.1:20450/oauth2/auth
   303 -> 127.0.0.1:20454/callback
   [login app: skip=false, client=app-two -> LOGIN FORM SHOWN, Asha types her password; accept with remember=true]
   [consent app: skip=true for app-two (remembered) -> accept]
   page: app-two: logged in as asha
   app-two ID token: sub=asha sid=23eed95a-96b1-423d-b326-a9f3e1be3345 auth_time=1795923473 iat=1795923473 aud=[7421fe87-188c-4c04-b57e-e631ab65e734]

== 6. app-two asks with prompt=login
   GET 127.0.0.1:20454/?prompt=login
   302 -> 127.0.0.1:20450/oauth2/auth
   302 -> 127.0.0.1:20452/login
   302 -> 127.0.0.1:20450/oauth2/auth
   302 -> 127.0.0.1:20452/consent
      Set-Cookie from 127.0.0.1:20450: ory_hydra_session_dev=...; Path=/; Expires=Sun, 29 Nov 2026 04:37:53 GMT; Max-Age=3600; HttpOnly; SameSite=Lax
   302 -> 127.0.0.1:20450/oauth2/auth
   303 -> 127.0.0.1:20454/callback
   [login app: skip=false, client=app-two -> LOGIN FORM SHOWN, Asha types her password; accept with remember=true]
   [consent app: skip=true for app-two (remembered) -> accept]
   page: app-two: logged in as asha
   app-two ID token: sub=asha sid=83621b39-b24e-49fd-a6e8-049bf197433e auth_time=1795923473 iat=1795923473 aud=[7421fe87-188c-4c04-b57e-e631ab65e734]

== 7. A different browser with no IdP session tries prompt=none
   GET 127.0.0.1:20454/?prompt=none
   302 -> 127.0.0.1:20450/oauth2/auth
   303 -> 127.0.0.1:20454/callback
   page: app-two: IdP said login_required (The Authorization Server requires End-User authentication. Prompt 'none' was requested, but no existing login session was found.)

== 8a. New browser; the login app accepts with remember=false
   GET 127.0.0.1:20453/
   302 -> 127.0.0.1:20450/oauth2/auth
   302 -> 127.0.0.1:20452/login
   302 -> 127.0.0.1:20450/oauth2/auth
   302 -> 127.0.0.1:20452/consent
      Set-Cookie from 127.0.0.1:20450: ory_hydra_session_dev=...; Path=/; Expires=Thu, 01 Jan 1970 00:00:01 GMT; Max-Age=0; HttpOnly; SameSite=Lax
   302 -> 127.0.0.1:20450/oauth2/auth
   303 -> 127.0.0.1:20453/callback
   [login app: skip=false, client=app-one -> LOGIN FORM SHOWN, Asha types her password; accept with remember=false]
   [consent app: skip=true for app-one (remembered) -> accept]
   page: app-one: logged in as asha

== 8b. The same browser opens app-two
   GET 127.0.0.1:20454/
   302 -> 127.0.0.1:20450/oauth2/auth
   302 -> 127.0.0.1:20452/login
   302 -> 127.0.0.1:20450/oauth2/auth
   302 -> 127.0.0.1:20452/consent
      Set-Cookie from 127.0.0.1:20450: ory_hydra_session_dev=...; Path=/; Expires=Thu, 01 Jan 1970 00:00:01 GMT; Max-Age=0; HttpOnly; SameSite=Lax
   302 -> 127.0.0.1:20450/oauth2/auth
   303 -> 127.0.0.1:20454/callback
   [login app: skip=false, client=app-two -> LOGIN FORM SHOWN, Asha types her password; accept with remember=false]
   [consent app: skip=true for app-two (remembered) -> accept]
   page: app-two: logged in as asha
```

### Reading the output

- **Step 1: the cookie appears after login.** Hydra sets `ory_hydra_session_dev` (the `_dev` suffix comes from `--dev` mode) when the browser returns from the login app, on Hydra's own host. `Max-Age=3600` is the login app's `remember_for`; without it Hydra uses `ttl.authentication_session`. It is `HttpOnly`, and `SameSite=Lax` because the issuer is plain HTTP; Hydra's default `serve.cookies.same_site_mode` is `None`, which it downgrades to `Lax` for non-HTTPS issuers (`CookieSameSiteMode`, `driver/config/provider.go`).
- **Step 2: same flow, no form.** The hop list is identical to step 1: `app-two` still runs the whole authorization code flow. The difference is in Hydra's login request: `skip=true` with `subject=asha`. The login app must then accept with that subject and show nothing.
- **Step 2: the claims prove SSO.** `sid` and `auth_time` are identical to `app-one`'s token, `iat` is two seconds later, and `aud` is `app-two`'s client ID. One login, two ID tokens, each addressed to its own RP. No cookie is set in step 2: a skipped login does not touch the existing cookie, so its original expiry is kept.
- **Step 3: the RP's session is what users mostly hit.** Once `app-two` has its own session, it does not go to the IdP at all. How long that session lasts is the RP's decision, not the IdP's.
- **Step 4: `prompt=none` is a silent check.** Core §3.1.2.1: with `none`, "The Authorization Server MUST NOT display any authentication or consent user interface pages." It succeeded because the IdP session and the remembered consent both exist. Applications use it to refresh their local session without disturbing the user, typically in a hidden iframe or a top-level redirect.
- **Steps 5 and 6: forcing a real login.** `max_age=1` ("the allowable elapsed time in seconds since the last time the End-User was actively authenticated", Core §3.1.2.1) had expired, so Hydra sent `skip=false` and the form appeared; `prompt=login` does the same unconditionally. Each produced a **new `sid`** and a new `auth_time`, and a new cookie. That matters for logout: `app-one` still holds the first `sid`, which is no longer the browser's current session ([[07 - Session Management and Logout in OIDC]] shows the consequence).
- **Step 7: no session, no silent login.** Hydra redirected straight back to the callback with `error=login_required` without involving the login app, with the hint "Prompt 'none' was requested, but no existing login session was found." Core §3.1.2.6 defines `login_required` for this case. An RP that gets it should show a "Log in" button, not loop.
- **Step 8: `remember: false` means no SSO.** Hydra answered with a cookie deletion (`Max-Age=0`, expiry in 1970), and `app-two` got the login form again. Consent was still remembered (`skip=true` in the consent app), because consent and login are remembered separately.

## The application's controls

| Parameter | Effect at Hydra | Use it for |
|---|---|---|
| (none) | Reuse the IdP session if there is one | Normal login |
| `prompt=none` | Never show UI; `login_required` or `consent_required` if needed | Silent session check or renewal |
| `prompt=login` | Always ask the login app to authenticate (`skip=false`), new `sid` | "Confirm it is you" before sensitive actions; switching accounts |
| `max_age=N` | Re-authenticate if the last login is older than N seconds; with `prompt=none` returns `login_required` | Time-bound freshness, for example 15 minutes for payments |
| `prompt=consent` | Show consent even if remembered | Asking again after scope changes |
| `id_token_hint` | With an existing session, `login_required` if its subject differs from the session's | "Continue as Asha" checks |

Core §3.1.2.1 says "max_age=0 is equivalent to prompt=login", and "When max_age is used, the ID Token returned MUST include an auth_time Claim Value". After any forced re-authentication, the RP must **check `auth_time` itself**: the parameters are requests to the IdP, and nothing stops an attacker from removing them from the authorization URL. [[05 - Session Lifetimes, Reauthentication and Step-Up]] builds on this.

## What each party trusts

| Party | Trusts | Must not assume |
|---|---|---|
| RP | Its validated ID token, including `auth_time` and `sid` | That `prompt=login` or `max_age` was honoured; check `auth_time` |
| Hydra | The login app's `accept` call and its `remember` choice | Anything about the RPs' sessions |
| Login app | Its own authentication; Hydra's `skip` and `subject` | That `skip=true` is safe to ignore; accepting a different subject makes Hydra restart the flow with `prompt=login` |
| User | That closing one app logs them out | That is false with SSO (see the next chapter) |

## How it looks in Ory

| What | Hydra v26.2.0 |
|---|---|
| IdP session cookie | `ory_hydra_session` (`_dev` in dev mode); name configurable with `serve.cookies.names.session`; domain `serve.cookies.domain`; SameSite `serve.cookies.same_site_mode` (default `None`, `Lax` for HTTP issuers) |
| Session length | `remember_for` on login accept (seconds), else `ttl.authentication_session` (default 720h) |
| SSO on or off per login | `remember` on login accept; `false` deletes the cookie |
| Session reuse decision | `requestAuthentication` in `consent/strategy_default.go`: `prompt=login`, no cookie, or `max_age` exceeded give a new session; otherwise `skip=true` |
| New `sid` | A UUID created for every non-skipped login (`forwardAuthenticationRequest`) |
| Consent memory | `remember`, `remember_for` on consent accept; per subject and client; listed with `GET /admin/oauth2/auth/sessions/consent?subject=…` |
| First-party flag | Client field `skip_consent`, passed to your consent app; Hydra does not act on it |
| End the IdP session | `DELETE /admin/oauth2/auth/sessions/login?subject=…` or `?sid=…`, or the logout flow (next chapter) |

With Kratos ([[09 - Hydra and Kratos Together]]) there is a fourth session: Kratos's own `ory_kratos_session`. The login app sees `skip=false` from Hydra but finds a valid Kratos session and accepts without a form, so the user still gets SSO even if Hydra's own session was not remembered. Hydra records the Kratos session ID (`identity_provider_session_id`) so logout can end both.

> [!danger] Production-critical
> Choose session lengths deliberately: the IdP session (`remember_for`), each RP's own session, and refresh token lifetimes are three separate clocks. A short IdP session with long RP sessions gives a false sense of control; [[05 - Session Lifetimes, Reauthentication and Step-Up]] has the trade-offs.

## In the homelab

The homelab runs Grafana (chart 14.6.1) without any OAuth configuration today (`apps/homelab/monitoring/grafana/grafana.yaml`, read 2026-11-29), and Airflow (chart 1.22.0, image 3.2.2) next to it. Two applications behind one IdP are exactly this chapter's setup. In the capstone, both become RPs of Hydra with Kratos as the login app, and the test is steps 2 and 7 above: one login across both, and `login_required` from a fresh browser.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Second app always shows the login form | Login app accepts with `remember: false`; cookie blocked (domain, SameSite, third-party context); different IdP host names for the two apps |
| `prompt=none` in an iframe always returns `login_required` | Browser blocks third-party cookies for the IdP in the iframe; use a top-level redirect |
| Wrong user after SSO | Login app ignores `skip` and `subject` and accepts whoever is in its own state |
| `prompt=login` "did nothing" | RP did not check `auth_time`, or the login app accepted from its own (Kratos) session without re-authenticating |
| Users stay logged in to app-two after "logging out" of app-one | Expected without logout propagation; see the next chapter |
| RP loops on `login_required` | It retries `prompt=none` instead of falling back to an interactive login |

## Debugging

- **Follow the hops**: browser developer tools, Network tab, "Preserve log". Look for `Set-Cookie` on the IdP host after login and for the cookie being *sent* on the second `/oauth2/auth`.
- **Read Hydra's login request** in your login app: `skip`, `subject`, `requested_scope`, `client.client_id`.
- **Decode both ID tokens** and compare `sid` and `auth_time`.
- **List the user's IdP sessions** with Hydra's admin API: consent sessions by subject show which clients share a login.

## When to use what

| Situation | Approach |
|---|---|
| Internal apps, one company | SSO with a remembered IdP session and first-party clients skipping consent |
| Third-party apps | SSO for login, but consent per client, remembered only if the user agrees |
| Shared or kiosk devices | `remember: false`, short RP sessions |
| High-risk actions | `max_age` or `prompt=login` plus an `auth_time` check |
| Silent renewal in a single-page app | Top-level `prompt=none` redirect, or a backend-for-frontend with refresh tokens ([[14 - Threat Model - Token Storage in Browsers and Mobile]]) |

## Key takeaways

- SSO in OIDC is the normal code flow finding an existing IdP session; there is no SSO message.
- There are at least three sessions: the IdP's and one per application. Each has its own lifetime.
- `sid` and `auth_time` in the ID token show which IdP session and which login produced it.
- `prompt=none` checks silently, `prompt=login` and `max_age` force re-authentication, and the RP must verify `auth_time`.
- In Hydra, SSO happens when your login app accepts with `remember: true`; `skip=true` tells it to accept the given subject without a form.
- A forced re-login creates a new `sid`, which matters at logout.

## Common misconceptions

- **"SSO means one shared session."** Each RP has its own; only the IdP session is shared.
- **"The second app reads the IdP cookie."** It cannot; the cookie belongs to the IdP's domain. The second app gets its own ID token.
- **"`prompt=login` guarantees a password prompt."** It asks the IdP; the RP must check `auth_time`, and the login app decides what re-authentication means.
- **"Logging out of one app logs out of all."** Not without logout propagation.
- **"Consent and login are remembered together."** Hydra remembers them separately; step 8 shows consent surviving without a login session.

## Self-check questions

1. In step 2, which hops did the browser make, and what was different from step 1?
2. Which claims prove that `app-one`'s and `app-two`'s ID tokens came from the same login?
3. Why did step 5 produce a new `sid`, and why does that matter later?
4. What did Hydra return in step 7 and why did the login app not see the request?
5. Step 8 showed the login form again for `app-two`, but no consent screen. Why?
6. An attacker removes `max_age=300` from a payment app's authorization URL. What should the app do?

> [!success]- Answers
> 1. The same seven hops: app, `/oauth2/auth`, login app, `/oauth2/auth`, consent app, `/oauth2/auth`, callback. The difference was that Hydra's login request had `skip=true` and `subject=asha`, so the login app accepted without a form, and no cookie was set.
> 2. Identical `sub`, `sid` and `auth_time`; only `aud` and `iat` differ.
> 3. `max_age=1` had passed, so Hydra treated it as a new authentication and created a new login session with a new UUID. `app-one` still holds the old `sid`, so a logout of the new session will not identify `app-one`'s session.
> 4. A redirect to the callback with `error=login_required`. `prompt=none` with no session cookie fails inside Hydra before a login request is created.
> 5. `remember: false` deleted the IdP session cookie, so there was no login to reuse. Consent for `app-two` and `asha` had been remembered in step 2, independently of the login session.
> 6. Check `auth_time` in the ID token and reject (or restart the flow with `max_age`) if it is older than 300 seconds.

## Exercises

1. Add `prompt=consent` to step 4 and see what the consent app receives.
2. Change `remember_for` to 5, wait 6 seconds before step 2, and explain the result.
3. Make `app-one` call itself with `prompt=none` in a loop on `login_required` and see why that is a bug; then fix it.
4. In [[Lab 05 - OIDC Login Against a Local IdP]], add a second RP, repeat this chapter with a real browser, and watch the cookie in developer tools.

## What changed in your mental model?

Before: SSO is a shared login that all apps see. After: SSO is the IdP noticing its own cookie during an ordinary flow; every app still gets its own ID token and keeps its own session, and `sid` and `auth_time` are how the apps can tell which login they belong to.

## Can you explain this to a teammate?

A teammate asks why `app-two` still makes a full round trip to the IdP when Asha is "already logged in". Using steps 2 and 3 of the demo, explain in two minutes what the round trip is for and when it does not happen.

## Red-team this design

> To make SSO "faster", `app-two` skips OIDC entirely: if a request carries `app-one`'s session cookie (both apps share the parent domain `example.com` and set `Domain=example.com`), `app-two` calls `app-one`'s internal API to look up the user and creates its own session. Only `app-one` talks to the IdP. The login app accepts every login with `remember: true` and `remember_for: 2592000` (30 days).

What can go wrong?

> [!success]- Discussion
> - **Shared parent-domain cookie:** any subdomain (including a compromised or user-content one) can read or set it; the session is now as strong as the weakest app on `example.com` ([[03 - Cookies in Depth]]).
> - **`app-two` has no ID token:** it cannot check `auth_time`, `sid` or audience, cannot request `max_age`, and is invisible to the IdP, so logout propagation and consent do not reach it.
> - **Coupling:** `app-one` becomes an identity provider by accident, with none of the controls.
> - **30-day IdP sessions for everyone**, including shared devices; combined with no logout reaching `app-two`, a session can outlive the user's intent by weeks.
> - **Better design:** both apps run the code flow against the IdP with host-only cookies; the IdP session length is chosen per risk; `app-two` gets its own ID token and takes part in logout.

## Common interview and system-design question

*"How does SSO work between two web applications using OpenID Connect?"* A strong answer explains the IdP session cookie on the IdP's domain, the second app running a normal code flow, the IdP skipping the form because of its session, and each app receiving its own ID token and creating its own session. It mentions `sid` and `auth_time`, `prompt=none` for silent checks, `prompt=login` and `max_age` with `auth_time` verification, consent being separate from login, and the three independent session lifetimes. Strong candidates raise logout as the hard part.

## What to build next

Do exercise 2 to feel the IdP session expiring. Then read [[07 - Session Management and Logout in OIDC]], where Asha logs out and we find out which of the three sessions actually end.

**Next:** [[07 - Session Management and Logout in OIDC]]
