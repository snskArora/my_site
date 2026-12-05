#iam-ory #protocols #hydra

# Session management and logout in OIDC

> [!abstract] What you will learn
> - Why logout is the hardest part of single sign-on (SSO): three or more independent sessions, and no single place that can end them all.
> - The four OpenID Connect logout specifications: RP-Initiated Logout, Front-Channel Logout, Back-Channel Logout and Session Management, and what each one can and cannot reach.
> - A captured run on Hydra v26.2.0: three applications share one login, Asha logs out of one, and we watch which sessions actually end.
> - What a logout token is, how to validate it, and why Hydra's tokens (no `exp`) are rejected by strict validators such as go-oidc.
> - What logout does **not** do in Hydra: access and refresh tokens stay valid, and a re-login with a new `sid` leaves older application sessions behind.
> - How Hydra's logout flow works (logout challenge, logout app, `post_logout_redirect_uri` rules) and the admin API alternatives.

## The problem

In [[06 - SSO Across Two Applications]], one login gave Asha three sessions: one at the identity provider (IdP) and one in each application. When Asha clicks "Log out" in one application, she expects to be logged out *everywhere*, and on a shared computer that expectation is a security requirement. But each relying party (RP, an application that relies on the IdP for login) owns its own session, on its own domain, in its own store. The IdP cannot delete another site's cookie. It can only *tell* each RP that the user has logged out, and then hope the RP listens.

OpenID Connect (OIDC) defines four specifications for this, all final:

| Specification | Direction | How the message travels | Reaches |
|---|---|---|---|
| RP-Initiated Logout 1.0 | RP to IdP | Browser redirect to the IdP's `end_session_endpoint` | The IdP session |
| Front-Channel Logout 1.0 | IdP to RPs | Hidden iframes in the user's browser, one per RP | RPs whose cookies the iframe can still read |
| Back-Channel Logout 1.0 | IdP to RPs | Server-to-server HTTP POST with a signed logout token | RPs reachable from the IdP |
| Session Management 1.0 | RP polls IdP | An iframe from the IdP and `postMessage` in the browser | RPs that poll; needs third-party cookies |

RP-Initiated Logout starts the process; front- or back-channel logout spreads it. Session Management is a polling alternative that Hydra does not implement.

## RP-initiated logout

The RP ends its own session and redirects the browser to the IdP (RP-Initiated Logout §2). An illustrative request (not captured; the demo below shows Hydra's real responses):

```http
GET /oauth2/sessions/logout?id_token_hint=eyJ...&post_logout_redirect_uri=https%3A%2F%2Fapp.example.com%2Flogged-out&state=af0ifjsldkj HTTP/1.1
Host: auth.example.com
```

- **`id_token_hint`** (RECOMMENDED): an ID token the RP received, proving which session and which client this is about.
- **`post_logout_redirect_uri`**: where to send the browser afterwards. It must be registered for the client, and "The OP also MUST NOT perform post-logout redirection if the post_logout_redirect_uri value supplied does not exactly match one of the previously registered post_logout_redirect_uris values" (§3).
- **`state`**: returned to the RP on the post-logout redirect.
- **`client_id`** and **`logout_hint`**: alternatives when no ID token is at hand.

The IdP then decides whether to ask the user: "At the Logout Endpoint, the OP SHOULD ask the End-User whether to log out of the OP as well. Furthermore, the OP MUST ask the End-User this question if an id_token_hint was not provided or if the supplied ID Token does not belong to the current OP session with the RP" (§2). The reason is in §6: "Logout requests without a valid id_token_hint value are a potential means of denial of service". Without the hint, anyone could put a logout link on `evil.example` and log Asha out of everything.

## Front-channel logout

Each RP registers a `frontchannel_logout_uri`. When the IdP session ends, the IdP renders a page with one `<iframe src="frontchannel_logout_uri">` per RP (§3). "The OP MAY add these query parameters when rendering the logout URI, and if either is included, both MUST be: iss … sid" (§2), so the RP knows which session to end. The RP's page clears its session cookie and should answer with `Cache-Control: no-store`. The URI's "domain, port, and scheme … MUST be the same as that of a registered Redirection URI value" (§2).

The weakness is the browser. Inside an iframe on the IdP's page, the RP is third-party content, and §4.1 warns that browsers "are starting to block access to third-party content by default", so the RP's cookies may simply not be sent. Front-channel logout also only works while the logout page is open: if Asha closes the tab, the iframes never load.

## Back-channel logout

Each RP registers a `backchannel_logout_uri`. The IdP sends "an HTTP POST to the registered back-channel logout URI" whose form body holds a `logout_token` (§2.5). The logout token is "a JWT similar to an ID Token" (§2.4) with these claims:

| Claim | Requirement (§2.4) |
|---|---|
| `iss`, `aud`, `iat` | REQUIRED |
| `exp` | REQUIRED (added in errata set 1) |
| `jti` | REQUIRED, unique per token |
| `events` | REQUIRED, an object with the member `http://schemas.openid.net/event/backchannel-logout` |
| `sub`, `sid` | "A Logout Token MUST contain either a sub or a sid Claim, and MAY contain both" |
| `nonce` | PROHIBITED, "to make a Logout Token syntactically invalid if used in a forged Authentication Response in place of an ID Token" |

The header should carry `typ: logout+jwt` ("It is RECOMMENDED that Logout Tokens be explicitly typed"). The RP validates it (§2.6) like an ID token: signature, `iss`, `aud`, `iat`, `exp`, the `events` member, `sub` or `sid`, no `nonce`, and optionally `jti` not seen before. "If any of the validation steps fails, reject the Logout Token and return an HTTP 400 Bad Request error." On success the RP ends the matching sessions and answers 200 (§2.8; 204 is tolerated).

§2.7 also covers tokens: "Refresh tokens issued without the offline_access property to a session being logged out SHOULD be revoked. Refresh tokens issued with the offline_access property normally SHOULD NOT be revoked."

Back-channel logout does not depend on the browser at all. Its costs are on the server side: the IdP must reach every RP over the network, the RP needs a way to find and kill a session by `sid` (a server-side session store, not a self-contained cookie), and the IdP makes outbound requests to URLs that clients registered.

## Session management (polling)

Session Management 1.0 takes the other direction: the RP embeds the IdP's `check_session_iframe` and, every few seconds, posts a `session_state` value to it with `postMessage`; the IdP iframe answers `changed` or `unchanged` (§3). It needs the IdP iframe to read the IdP's cookie as third-party content, which §5.1 warns browsers increasingly block. Hydra v26.2.0 does not implement it: its discovery document has no `check_session_iframe`, and the source has no such endpoint.

```mermaid
sequenceDiagram
    participant B as Asha's browser
    participant A3 as app-three
    participant H as Hydra
    participant L as Logout app
    participant A1 as app-one (front-channel)
    participant A2 as app-two (back-channel)
    B->>A3: GET /logout
    Note over A3: 1. app-three deletes its own session
    A3-->>B: 302 to Hydra /oauth2/sessions/logout with id_token_hint, post_logout_redirect_uri, state
    B->>H: GET /oauth2/sessions/logout
    Note over H: 2. Validates the hint and redirect URI, creates a logout challenge
    H-->>B: 302 to logout app with logout_challenge
    B->>L: GET /logout?logout_challenge=...
    L->>H: PUT /admin/oauth2/auth/requests/logout/accept
    Note over L: 3. A real logout app asks the user first if there was no valid hint
    H-->>B: redirect back to Hydra, IdP session deleted
    H->>A2: 4. POST backchannel_logout_uri with logout_token (server to server, async)
    H-->>B: 5. HTML page with one iframe per front-channel RP
    B->>A1: GET frontchannel_logout_uri?iss=...&sid=... (inside the iframe)
    Note over A1: Works only if the browser sends app-one's cookie to the iframe
    B->>A3: 6. Redirect to post_logout_redirect_uri?state=...
    Note over B,A2: Access and refresh tokens already issued are NOT revoked
```

## Seeing it: three apps, one logout

The demo runs Hydra v26.2.0 with a login, consent and logout app (port 20462) and three toy RPs, each registering a different logout mechanism so that their effects can be told apart:

- `app-one` (20463): `frontchannel_logout_uri` only.
- `app-two` (20464): `backchannel_logout_uri` only.
- `app-three` (20465): neither; it is where Asha clicks "Log out".

`hydra.yml` adds the logout app and the default post-logout page to the usual configuration:

```yaml
urls:
  self:
    issuer: http://127.0.0.1:20460
  login: http://127.0.0.1:20462/login
  consent: http://127.0.0.1:20462/consent
  logout: http://127.0.0.1:20462/logout
  post_logout_redirect: http://127.0.0.1:20462/logged-out
```

The RP's logout handler ends its own session and starts RP-initiated logout (excerpt of `main.go`; full source in `demos/03-protocols/03-07-logout/`):

```go
	mux.HandleFunc("GET /logout", func(w http.ResponseWriter, r *http.Request) {
		k := a.cookie(w, r)
		a.mu.Lock()
		s := a.sessions[k]
		delete(a.sessions, k)
		a.mu.Unlock()
		q := url.Values{"post_logout_redirect_uri": {a.base + "/logged-out"}, "state": {"logout-state-123"}}
		if s != nil {
			q.Set("id_token_hint", s.idToken)
		}
```

The logout app, like the login app, reads the request from Hydra's admin API and accepts it:

```go
	mux.HandleFunc("GET /logout", func(w http.ResponseWriter, r *http.Request) {
		ch := r.URL.Query().Get("logout_challenge")
		lr := call("GET", admin+"/oauth2/auth/requests/logout?logout_challenge="+ch, nil, "", "")
		cl, _ := lr["client"].(map[string]any)
		event(2, "logout app: logout request subject=%v sid=%v rp_initiated=%v client=%v -> accept",
			lr["subject"], lr["sid"], lr["rp_initiated"], cl["client_name"])
		res := call("PUT", admin+"/oauth2/auth/requests/logout/accept?logout_challenge="+ch, nil, "", "")
		http.Redirect(w, r, res["redirect_to"].(string), http.StatusFound)
	})
```

`app-two`'s back-channel endpoint validates each logout token three ways: a strict implementation of §2.6, go-oidc v3.21.0's `VerifyLogout`, and a lenient version of §2.6 that tolerates a missing `exp`. It acts on the lenient result so the rest of the demo can continue. The strict check, in part:

```go
	if exp, ok := c["exp"].(float64); ok {
		if time.Now().After(time.Unix(int64(exp), 0)) {
			return c, fmt.Errorf("expired")
		}
	} else if strictExp {
		return c, fmt.Errorf("exp claim missing (REQUIRED by section 2.4)")
	}
	if c["sub"] == nil && c["sid"] == nil {
		return c, fmt.Errorf("neither sub nor sid")
	}
```

> [!warning] Toy code
> The logout app accepts without asking the user, the RPs keep sessions in memory, and the lenient logout token check exists only to show what happens next. Production RPs must not relax §2.6.

Front- and back-channel calls race each other, so the program collects events and prints them in a fixed order.

Output (Ory Hydra v26.2.0, go-oidc v3.21.0, Go 1.27.4, captured 2026-11-29; a second run printed the same lines, with different `sid` values, which are random UUIDs):

```text
Version:    v26.2.0
app-one: frontchannel_logout_uri only; app-two: backchannel_logout_uri only; app-three: neither

################ 1. Asha logs in to all three apps (SSO)
   app-one: logged in as asha (sid 4a5088ac-45c9-49fc-8172-0964d7f859f7)
   app-two: logged in as asha (sid 4a5088ac-45c9-49fc-8172-0964d7f859f7)
   app-three: logged in as asha (sid 4a5088ac-45c9-49fc-8172-0964d7f859f7)

################ 2. Asha clicks 'log out' in app-three (RP-initiated logout)
   Hydra answered /oauth2/sessions/logout with an HTML page holding 1 front-channel iframe(s):
     http://127.0.0.1:20463/frontchannel-logout?iss=http%3A%2F%2F127.0.0.1%3A20460&sid=4a5088ac-45c9-49fc-8172-0964d7f859f7
   meta refresh to: http://127.0.0.1:20465/logged-out?state=logout-state-123
   final page: app-three: you are logged out (state=logout-state-123)
   app-three: local session ended, redirecting to end_session_endpoint
   logout app: logout request subject=asha sid=4a5088ac-45c9-49fc-8172-0964d7f859f7 rp_initiated=true client=app-three -> accept
   app-one: front-channel GET iss=http://127.0.0.1:20460
   app-one: front-channel logout for sid=4a5088ac-45c9-49fc-8172-0964d7f859f7 -> 1 local session(s) ended
   app-two: back-channel POST, logout token header typ=JWT, claims [aud events iat iss jti sid], events=map[http://schemas.openid.net/event/backchannel-logout:map[]]
   app-two:   strict section 2.6 check: REJECT (exp claim missing (REQUIRED by section 2.4)) | go-oidc VerifyLogout: REJECT (oidc: logout token must contain an 'exp' claim) | lenient check: accept
   app-two: back-channel logout for sid=4a5088ac-45c9-49fc-8172-0964d7f859f7 -> 1 local session(s) ended

################ 3. After logout, each app asks with prompt=none
   app-one: IdP said login_required
   app-two: IdP said login_required
   app-three: IdP said login_required
   app-one access token active: true, app-two refresh token active: true
   app-two refreshes after logout: id_token issued=true, sid in new ID token=4a5088ac-45c9-49fc-8172-0964d7f859f7

################ 4. Requests Hydra refuses
   post_logout_redirect_uri not registered                    -> 302, error=invalid_request: Logout failed because query parameter post_logout_redirect_uri is not a whitelisted as a post_logout_redirect_uri for the client.
   post_logout_redirect_uri with client_id, no id_token_hint  -> 302, error=invalid_request: Logout failed because query parameter post_logout_redirect_uri is set but id_token_hint is missing.
   no parameters, no Hydra session cookie                     -> 302 Location: http://127.0.0.1:20462/logged-out

################ 5. Re-authentication starts a new IdP session
   app-one: logged in as asha (sid dbe27e2f-f7d3-498d-8ede-9a164e92d44f)
   app-two: logged in as asha (sid 0dff74a7-d37b-47dd-b576-ff5632f90737)
   app-two logs out:
   final page: app-two: you are logged out (state=logout-state-123)
   app-two: local session ended, redirecting to end_session_endpoint
   logout app: logout request subject=asha sid=0dff74a7-d37b-47dd-b576-ff5632f90737 rp_initiated=true client=app-two -> accept
   app-two: back-channel POST, logout token header typ=JWT, claims [aud events iat iss jti sid], events=map[http://schemas.openid.net/event/backchannel-logout:map[]]
   app-two:   strict section 2.6 check: REJECT (exp claim missing (REQUIRED by section 2.4)) | go-oidc VerifyLogout: REJECT (oidc: logout token must contain an 'exp' claim) | lenient check: accept
   app-two: back-channel logout for sid=0dff74a7-d37b-47dd-b576-ff5632f90737 -> 0 local session(s) ended
   app-one afterwards: app-one: hello asha
   the IdP afterwards, asked by app-three with prompt=none: app-three: IdP said login_required
```

### Reading the output

- **Part 1:** one login, one `sid` in all three ID tokens.
- **Part 2, RP-initiated:** `app-three` ended its own session and redirected with its ID token as hint. Hydra created a logout request; the logout app saw `rp_initiated=true`, the subject, the `sid` and the client, and accepted it. A real logout app would show "Log out of all applications?" here unless it is confident (valid hint, first-party client). Hydra passes the client's `skip_logout_consent` field to help with that decision, but does not act on it.
- **Part 2, front-channel:** Hydra answered with an HTML page holding one iframe, for `app-one`, with `iss` and `sid` added. The page redirects with a script once all iframes have loaded and has a `<meta http-equiv="refresh" content="7; …">` fallback (`oauth2/handler.go`). `app-one` ended one session because our simulated browser sent its cookie; a real browser that blocks third-party cookies might not.
- **Part 2, back-channel:** Hydra posted a logout token to `app-two` with `iss`, `aud`, `iat`, `jti`, `events` and `sid`, and header `typ: JWT`. It has **no `exp`** and **no `sub`**. `sid` alone satisfies "either a sub or a sid", but `exp` is REQUIRED by §2.4 in the current errata set, and both the strict check and go-oidc's `VerifyLogout` reject the token. A conforming RP answers 400, and Hydra only logs the failure (`executeBackChannelLogout` in `consent/strategy_default.go` sends asynchronously through a retrying HTTP client and treats anything but 200 or 204 as a logged error). In other words, **with a strict RP library, Hydra's back-channel logout silently does nothing**. The token also lacks `typ: logout+jwt`, which §2.4 recommends.
- **Part 3, the IdP session is gone:** every app's silent `prompt=none` check now gets `login_required`.
- **Part 3, tokens survive:** `app-one`'s access token still introspects as active, `app-two`'s refresh token is active, and refreshing it **issues a new ID token carrying the dead `sid`**. Hydra's logout ends the login session but revokes nothing. An RP that keeps refreshing tokens after logout stays "logged in" from the API's point of view. §2.7's advice to revoke non-`offline_access` refresh tokens is the RP's job (or yours, through Hydra's admin API).
- **Part 4, refusals:** an unregistered `post_logout_redirect_uri` is refused (exact match, as RP-Initiated §3 requires). A `post_logout_redirect_uri` with only `client_id` is also refused: Hydra requires `id_token_hint` whenever a post-logout redirect is requested and ignores `client_id`. With no parameters at all, Hydra sends the browser to the configured default page (`urls.post_logout_redirect`).
- **Part 5, the forgotten session:** `app-one` logged in under `sid` dbe2…, then `app-two` forced a new login (`prompt=login`) and got `sid` 0dff…. When `app-two` logged out, Hydra notified only the clients of the *current* session: `app-two` (which had already ended its own session, hence "0 local session(s) ended") and no front-channel iframe for `app-one`. `app-one` still says "hello asha". The IdP session is gone, but `app-one`'s session from the earlier login lives on until it expires.

## What logout ends, and what it does not

| Thing | RP-initiated logout at Hydra | Front-channel | Back-channel |
|---|---|---|---|
| Hydra login session (`ory_hydra_session`) | Ends | | |
| Initiating RP's session | Ended by the RP itself | | |
| Other RPs' sessions with the current `sid` | | Ends, if the iframe gets the RP's cookie | Ends, if the RP accepts the token |
| RP sessions from an older `sid` | No | No | No |
| Access tokens | **No** | No | No |
| Refresh tokens | **No** | No | RP should revoke non-`offline_access` ones (§2.7) |
| Remembered consent | No | No | No |
| Kratos session | Only if `urls.identity_provider.url` is set and the login recorded `identity_provider_session_id` | | |

## What each party trusts

| Party | Trusts | Must not assume |
|---|---|---|
| RP receiving a logout | A signed logout token, or a front-channel request carrying the right `iss` and `sid` | That a logout will always arrive; keep local sessions short |
| IdP | The logout app's accept call; the `id_token_hint` | That RPs received or honoured the logout |
| Logout app | That a request with a valid hint for the current session is genuine | That a request without a hint is the user's intent (ask) |
| User | That "Log out" means everywhere | That is only as true as the weakest RP |

## How it looks in Ory

| What | Hydra v26.2.0 |
|---|---|
| End-session endpoint | `GET` or `POST /oauth2/sessions/logout`; advertised as `end_session_endpoint` |
| Logout UI | `urls.logout`, your logout app; it reads `GET /admin/oauth2/auth/requests/logout?logout_challenge=…` and calls `/accept` or `/reject` |
| Default post-logout page | `urls.post_logout_redirect` |
| Client registration | `post_logout_redirect_uris`, `frontchannel_logout_uri`, `frontchannel_logout_session_required`, `backchannel_logout_uri`, `backchannel_logout_session_required`, `skip_logout_consent` |
| Discovery | `frontchannel_logout_supported`, `frontchannel_logout_session_supported`, `backchannel_logout_supported`, `backchannel_logout_session_supported` all `true`; no `check_session_iframe` |
| Logout token | Claims `iss`, `aud`, `iat`, `jti`, `events`, `sid`; no `exp`, no `sub`; header `typ: JWT` |
| `id_token_hint` | Accepted even if expired; `iss`, `iat`, `sid` and `sub` are required. If its session no longer exists, Hydra redirects without logging anyone out |
| Admin: end login sessions | `DELETE /admin/oauth2/auth/sessions/login?subject=…` (no front- or back-channel notifications) or `?sid=…` (back-channel notifications). The API documentation says this "does not invalidate any tokens" |
| Admin: revoke consent and tokens | `DELETE /admin/oauth2/auth/sessions/consent?subject=…[&client=…]` revokes the consent and the tokens issued under it |
| Outbound safety | `clients.http.disallow_private_ip_ranges` (default `false`) controls whether back-channel URIs may point into private networks |

> [!danger] Production-critical
> Logout in Hydra does not revoke tokens, and its back-channel logout tokens fail strict validation. For a "log out everywhere" button that really works, combine RP-initiated logout with a call to `DELETE /admin/oauth2/auth/sessions/consent?subject=…` (revokes tokens) from your logout app, keep RP sessions short, and test your RP library against a captured Hydra logout token before relying on back-channel logout. Set `clients.http.disallow_private_ip_ranges: true` if clients can register their own URIs.

> [!question] Verify against current documentation
> The missing `exp` in logout tokens and the token survival after logout are observations of Hydra v26.2.0 source and behaviour. Re-run `demos/03-protocols/03-07-logout/run.sh` after upgrading.

## In the homelab

Grafana's generic OAuth integration has `signout_redirect_url`, documented as "URL to redirect to after the user logs out." ([Grafana generic OAuth](https://grafana.com/docs/grafana/latest/setup-grafana/configure-access/configure-authentication/generic-oauth/), read 2026-11-29). In the capstone, pointing it at Hydra's `end_session_endpoint` gives RP-initiated logout from Grafana. Whether Grafana can *receive* front- or back-channel logout is not covered by that page and must be checked against the Grafana version deployed; until then, assume that logging out elsewhere does not end Grafana's session and keep Grafana's own session lifetime short.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Logging out of one app leaves others logged in | No front- or back-channel URIs registered; front-channel iframe blocked by third-party cookie rules; back-channel token rejected (Hydra's missing `exp`); RP session from an older `sid` |
| Back-channel endpoint returns 400 for every logout | Strict library rejects Hydra's token (no `exp`, `typ: JWT`) |
| User still has API access after logout | Hydra does not revoke tokens at logout; refresh continues |
| `post_logout_redirect_uri is not a whitelisted …` | URI not registered exactly for the client |
| `… post_logout_redirect_uri is set but id_token_hint is missing` | RP sent `client_id` only; Hydra requires the hint for redirects |
| Logout redirects but nobody is logged out | The hint's session no longer exists (already logged out, or a newer `sid`) |
| Evil site logs users out | Logout app accepts requests without a hint without asking |
| Back-channel requests to internal addresses | Client registered an internal `backchannel_logout_uri`; `disallow_private_ip_ranges` is off |

## Debugging

- **Hydra's logs** (at `warn` or `info`) record failed back-channel calls with the client ID and status code.
- **Capture a logout token** with a request bin on a test client's `backchannel_logout_uri`, decode it, and run your RP library's validator on it.
- **Open the front-channel page** in the browser's developer tools; check whether each iframe request carries the RP's cookie.
- **Introspect** an access token and try a refresh after logout to see what survives.
- **Read the logout request** in your logout app: `subject`, `sid`, `rp_initiated`, `client`.

## When to use what

| Situation | Approach |
|---|---|
| Any RP | RP-initiated logout with `id_token_hint`, `post_logout_redirect_uri` and `state` |
| Server-side RPs with a session store, IdP can reach them | Back-channel logout (after checking token compatibility with Hydra) |
| RPs the IdP cannot reach, same-site deployments | Front-channel logout, with short sessions as backup |
| Single-page apps | Short-lived tokens, a backend-for-frontend (BFF) that receives back-channel logout, no reliance on iframes |
| High assurance (shared devices, admin consoles) | Short RP sessions, token revocation at logout, re-authentication on sensitive actions |
| Session Management (polling iframe) | Avoid; third-party cookie blocking breaks it and Hydra does not implement it |

## Key takeaways

- Logout means ending several independent sessions; the IdP can only ask RPs to end theirs.
- RP-initiated logout ends the IdP session; front-channel (browser iframes) and back-channel (signed server-to-server tokens) spread it to RPs.
- Front-channel logout depends on third-party cookies and an open tab; back-channel logout needs network reach and a server-side session store.
- Hydra's logout tokens have no `exp` and are rejected by strict validators such as go-oidc's `VerifyLogout`.
- Hydra's logout revokes no tokens, and RP sessions created under an older `sid` are not notified.
- Treat logout propagation as best effort and keep RP sessions short.

## Common misconceptions

- **"Logout at the IdP logs the user out of every app."** Only of RPs that receive and accept a logout message for the current session.
- **"Logout revokes tokens."** Not in Hydra; refresh tokens keep working and even yield new ID tokens.
- **"Front-channel logout is reliable."** It needs third-party cookies and an open page.
- **"A logout token is just an ID token."** It must have `events`, must not have `nonce`, and should be explicitly typed, so it cannot be confused with an ID token.
- **"Any logout URL click is fine to honour."** Without a valid `id_token_hint`, the IdP must ask the user.

## Self-check questions

1. Which of the four logout specifications does Hydra implement, and which one does it not?
2. In part 2, why did `app-one` and `app-two` receive the logout by different routes, and which route depends on the browser?
3. Why did go-oidc reject Hydra's logout token, and what happens at Hydra when the RP answers 400?
4. After logout, what could `app-two` still do with its refresh token?
5. Why did `app-one` survive the logout in part 5?
6. Why does RP-Initiated Logout require the IdP to ask the user when there is no `id_token_hint`?

> [!success]- Answers
> 1. RP-Initiated, Front-Channel and Back-Channel Logout. Not Session Management (no `check_session_iframe`).
> 2. `app-one` registered only a `frontchannel_logout_uri`, so it was called from an iframe in Asha's browser. `app-two` registered only a `backchannel_logout_uri`, so Hydra posted a logout token server to server. The front channel depends on the browser.
> 3. The token has no `exp` claim, which §2.4 requires. Hydra only logs the failure; there is no retry that would succeed and no feedback to the user.
> 4. Refresh it and receive new access and ID tokens (with the dead `sid`), so it keeps calling APIs as Asha.
> 5. Its session belonged to the first `sid`. The `prompt=login` in `app-two` created a new IdP session with a new `sid`, and logout only notifies clients of the session being ended.
> 6. Without a hint, anyone can trigger the logout endpoint from another site (a denial of service against the user's sessions, §6). Asking confirms the user's intent.

## Exercises

1. Make the demo's logout app call `DELETE /admin/oauth2/auth/sessions/consent?subject=asha` after accepting, and rerun part 3. What happens to the tokens, and to the remembered consent?
2. Give `app-one` both URIs and remove the event sorting. Observe the race.
3. Write a back-channel endpoint that accepts Hydra's tokens without `exp` but bounds the risk: require `iat` within two minutes and reject repeated `jti` values. Argue whether that is acceptable.
4. Use `DELETE /admin/oauth2/auth/sessions/login?subject=asha` instead of the logout flow and compare which RPs are notified with the `?sid=` variant.

## What changed in your mental model?

Before: logout is the reverse of login; one click ends everything. After: logout is a broadcast from the IdP to RPs that may or may not hear it, through a browser that may block it or a network call that may be rejected, and in Hydra it leaves tokens and older application sessions alive. Short sessions and explicit token revocation are the real safety net.

## Can you explain this to a teammate?

A teammate reports that after "Log out", the mobile app still loads Asha's data. Using part 3 of the demo, explain in two minutes why, and what to change.

## Red-team this design

> A company relies on Hydra's back-channel logout for its "sign out everywhere" feature. All RPs use a popular OIDC library with default settings for logout token validation. RP sessions last 30 days. Refresh tokens are issued with `offline_access` to every web app "so sessions survive restarts". The logout app accepts every logout request immediately, with or without `id_token_hint`, "for a smooth experience".

What can go wrong?

> [!success]- Discussion
> - **Back-channel silently fails:** standard libraries reject Hydra's tokens (no `exp`), RPs answer 400, Hydra logs it, and nobody notices. Users are never logged out of other apps.
> - **30-day RP sessions** make that failure last a month.
> - **`offline_access` everywhere:** §2.7 says such refresh tokens should normally *not* be revoked at logout, and Hydra does not revoke any; web apps keep API access after logout.
> - **No-hint logouts accepted:** `evil.example` can log every visitor out (denial of service), and an attacker can confuse the user about their session state.
> - **Better design:** test the RP library against a real Hydra logout token and decide explicitly how to handle the missing `exp`; revoke tokens in the logout app through the admin API; issue `offline_access` only to clients that truly need it; keep RP sessions short and re-check with `prompt=none`; ask the user when the hint is missing or invalid.

## Common interview and system-design question

*"How would you implement 'log out everywhere' for a set of applications using OpenID Connect?"* A strong answer explains the independent sessions; RP-initiated logout with `id_token_hint` and an exact `post_logout_redirect_uri`; front-channel logout and its third-party cookie problem; back-channel logout with signed logout tokens and their validation rules; and that tokens must be revoked separately. It adds short RP sessions as the backstop, idempotent logout endpoints keyed on `sid`, and monitoring of back-channel failures. Strong candidates mention that many IdPs, Hydra included, do not revoke tokens at logout, and that a re-login with a new session identifier can leave older RP sessions untouched.

## What to build next

Do exercise 1 and turn it into the logout app you will use in the capstone. Then continue with [[01 - OAuth 2.1 and the Consolidated Rules]], which pulls the security rules from this module and RFC 9700 together into the next version of OAuth.

**Next:** [[01 - OAuth 2.1 and the Consolidated Rules]]
