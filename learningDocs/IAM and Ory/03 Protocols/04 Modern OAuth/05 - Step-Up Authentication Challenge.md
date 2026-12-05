#iam-ory #protocols #kratos

# Step-up authentication challenge

> [!abstract] What you will learn
> - Why an API, not only the login page, sometimes needs to know *how* and *how recently* the user authenticated.
> - The RFC 9470 challenge: `WWW-Authenticate: Bearer error="insufficient_user_authentication"` with `acr_values` and `max_age`, and how a client turns it into a new authorization request.
> - How `acr`, `amr` and `auth_time` get from the login into the access token, so the API can check them.
> - A live run against Ory Hydra v26.2.0 with a Go login app, a Go API and a Go client: a successful step-up, a login app that causes an endless loop, and an API whose partial challenge drops the stronger login.
> - What Hydra does and does not do for step-up, and the gap between Kratos's authentication assurance levels (AAL) and Hydra's `acr`.
> - How to design step-up rules that neither loop nor leak which users are high-value targets.

## The problem

Asha signed in to her banking app with a password this morning. Reading her balance is fine on that login. Transferring money should need a second factor, and closing her account should need a fresh login no older than a few minutes. Where does that rule live?

The login page cannot know in advance which API calls the user will make. The API knows exactly what each call needs, but it sees only an access token. Before RFC 9470, an API that wanted a stronger login could only return `403` and hope the client knew what to do, and every vendor invented its own error.

[[05 - Session Lifetimes, Reauthentication and Step-Up]] covered step-up inside one application. This chapter covers the OAuth version: an API asks, through the client, for a stronger or more recent login at the authorization server.

## The vocabulary

From OpenID Connect Core ([§2](https://openid.net/specs/openid-connect-core-1_0.html#IDToken) and [§3.1.2.1](https://openid.net/specs/openid-connect-core-1_0.html#AuthRequest)):

| Term | Meaning |
|---|---|
| `acr` | Authentication Context Class Reference: a string naming *how strong* the login was, for example `urn:example:acr:mfa`. Values are agreed between parties; there is no universal list |
| `amr` | Authentication Methods References: *which methods* were used, for example `["pwd", "otp"]`. [RFC 8176](https://www.rfc-editor.org/rfc/rfc8176) (June 2017) registers common values such as `pwd`, `otp`, `hwk`, `mfa` and `sms` |
| `auth_time` | When the user last actively authenticated (seconds since 1970) |
| `acr_values` | Authorization request parameter: "Requested Authentication Context Class Reference values", in order of preference |
| `max_age` | Authorization request parameter: maximum seconds since the last active authentication. "If the elapsed time is greater than this value, the OP MUST attempt to actively re-authenticate the End-User", and the ID token "MUST include an auth_time Claim Value" |

## RFC 9470: the challenge

[RFC 9470](https://www.rfc-editor.org/rfc/rfc9470) (OAuth 2.0 Step Up Authentication Challenge Protocol, September 2023) defines one error code and two parameters for the `WWW-Authenticate` header (§3):

> "insufficient_user_authentication: The authentication event associated with the access token presented with the request does not meet the authentication requirements of the protected resource."

The RFC's own examples (Figures 2 and 3 of RFC 9470, not captured):

```http
HTTP/1.1 401 Unauthorized
WWW-Authenticate: Bearer error="insufficient_user_authentication",
  error_description="A different authentication level is required",
  acr_values="myACR"
```

```http
HTTP/1.1 401 Unauthorized
WWW-Authenticate: Bearer error="insufficient_user_authentication",
  error_description="More recent authentication is required",
  max_age="5"
```

Both can appear together: "The auth-params max_age and acr_values MAY both occur in the same challenge if the resource server needs to express requirements about both recency and authentication level" (§3). The same error works with the DPoP scheme ([[04 - Sender-Constrained Tokens - DPoP and mTLS]]).

The client "SHOULD parse the WWW-Authenticate header for acr_values and max_age and use them, if present, in constructing an authorization request" (§4), sends the user's browser to the authorization server, and retries with the new token:

```mermaid
sequenceDiagram
    participant B as Asha's browser
    participant C as Banking app (client)
    participant AS as auth.example.com
    participant API as api.example.com
    C->>API: POST /transfer, Bearer token (acr=pwd)
    API-->>C: 401 insufficient_user_authentication, acr_values="urn:example:acr:mfa"
    C-->>B: 303 to /authorize?...&acr_values=urn:example:acr:mfa
    B->>AS: GET /authorize?...&acr_values=urn:example:acr:mfa
    Note over AS: Existing session is only pwd, so ask for a second factor
    AS-->>B: 303 back to the app with a code
    B->>C: GET /callback?code=...
    C->>AS: POST /token
    AS-->>C: new access token (acr=mfa, auth_time=now)
    C->>API: POST /transfer, Bearer new token
    API-->>C: 200
```

### What the authorization server must do

RFC 9470 adds nothing new to the authorization server's processing of `acr_values` and `max_age` (§4), but it asks for two things (§5):

- **Put `acr` and `auth_time` into the access token** (or the introspection response), because the API, not the client, needs them. In JWT access tokens they are the `acr` and `auth_time` claims (§6.1, using RFC 9068's claim definitions); in introspection they are top-level members `acr` and `auth_time` (§6.2).
- **Treat the requested `acr` as required for access tokens.** OpenID Connect lets a server return a weaker `acr` than requested in the ID token, but for access tokens "the requested acr value is included in the access token if the authentication operation successfully met its requirements; otherwise, the authorization request fails". The RFC gives the reason: it "will help prevent clients getting stuck in a loop where the authorization server keeps returning tokens that the resource server already identified as not meeting its requirements".

Servers signal support by publishing `acr_values_supported` in their metadata (§7).

### What the API must think about

- **The values in `acr_values` are a contract** between the API and the authorization server. Agree on a short list (for example `urn:example:acr:pwd` and `urn:example:acr:mfa`) and document what each means.
- **State every requirement of the resource in each challenge.** The RFC permits sending only what failed, but the demo below shows how that can lose a requirement on the retry.
- **The challenge leaks information.** RFC 9470 §9: requiring a high `acr` "for some users but not others might identify possible high-privilege users to target with spearhead phishing attacks", and an API that challenges before validating the token tells strangers its requirements.
- **It is not a login protocol.** "This document MUST NOT be used to position OAuth as an authentication protocol" (§9). The authentication still happens at the authorization server, through OpenID Connect or similar.

## What each party trusts

| Party | Trusts | Decides |
|---|---|---|
| API | The `acr` and `auth_time` in the token (signed or introspected) | Which `acr` and freshness each route needs |
| Client | The API's challenge | Whether to interrupt the user now; must pass `acr_values` and `max_age` through unchanged |
| Authorization server | Its login app or identity layer to perform the requested authentication honestly | Whether the requirement was met; must not label a password login as MFA |
| Login app (Hydra's login provider, for example Kratos) | Its own session and factors | Which factors to ask for, what `acr` and `amr` to report |

## Seeing it: step-up against Hydra

The demo in `demos/03-protocols/04-05-step-up/` runs three Go components around Hydra v26.2.0:

- **A login and consent app.** By default it "asks for a password" and accepts the login with `acr=urn:example:acr:pwd`, `amr=["pwd"]`. If the login request's `oidc_context.acr_values` contains `urn:example:acr:mfa` and the existing session is weaker, it "asks for a password and a one-time code" and accepts with `acr=urn:example:acr:mfa`. It passes `auth_time` in the login context, and its consent step copies `acr` and `auth_time` into the access token session, because Hydra does not do that itself.
- **An API** that introspects Hydra's opaque access tokens and enforces three rules: `GET /balance` needs any login, `POST /transfer` needs `mfa`, `POST /close-account` needs `mfa` within the last 10 seconds.
- **A client** that follows RFC 9470 §4: on a challenge, copy `acr_values` and `max_age` into a new authorization request through the same browser (so Hydra's session cookie is present), then retry.

The login and consent hooks (`main.go`):

```go
func loginHook(req map[string]any) map[string]any {
	oc, _ := req["oidc_context"].(map[string]any)
	var want []string
	for _, v := range asSlice(oc["acr_values"]) {
		want = append(want, fmt.Sprint(v))
	}
	skip, _ := req["skip"].(bool)
	prev, known := lastLogin["asha"]
	ev := prev
	action := "reused the existing session"
	switch {
	case naive && !skip:
		ev, action = authEvent{pwd, []string{"pwd"}, time.Now().Unix()}, "asked for a password (ignores acr_values)"
	case naive:
	case slices.Contains(want, mfa) && (!skip || prev.acr != mfa):
		ev, action = authEvent{mfa, []string{"pwd", "otp"}, time.Now().Unix()}, "asked for a password and a one-time code"
	case !skip || !known:
		ev, action = authEvent{pwd, []string{"pwd"}, time.Now().Unix()}, "asked for a password"
	}
	lastLogin["asha"] = ev
	...
	return map[string]any{"subject": "asha", "acr": ev.acr, "amr": ev.amr, "remember": true, "remember_for": 3600,
		"context": map[string]any{"auth_time": ev.authTime}}
}

func consentHook(req map[string]any) map[string]any {
	ctx, _ := req["context"].(map[string]any)
	// Copy the authentication facts into the access token so the API can see them (RFC 9470 Section 6).
	return map[string]any{"grant_scope": req["requested_scope"], "grant_access_token_audience": req["requested_access_token_audience"],
		"session": map[string]any{"access_token": map[string]any{"acr": req["acr"], "auth_time": ctx["auth_time"]}}}
}
```

The API's challenge builder:

```go
var problems, params []string
if need.acr != "" && acr != need.acr {
	problems = append(problems, "a stronger authentication is required")
	params = append(params, fmt.Sprintf(`acr_values="%s"`, need.acr))
}
if need.maxAge > 0 && time.Now().Unix()-int64(authTime) > need.maxAge {
	problems = append(problems, "a more recent authentication is required")
	params = append(params, fmt.Sprintf(`max_age="%d"`, need.maxAge))
}
if len(problems) > 0 && fullChallenge { // step 5: state every requirement of the route
	params = nil
	if need.acr != "" {
		params = append(params, fmt.Sprintf(`acr_values="%s"`, need.acr))
	}
	if need.maxAge > 0 {
		params = append(params, fmt.Sprintf(`max_age="%d"`, need.maxAge))
	}
}
if len(problems) > 0 {
	w.Header().Set("WWW-Authenticate", fmt.Sprintf(`Bearer error="insufficient_user_authentication", error_description="%s", %s`,
		strings.Join(problems, " and "), strings.Join(params, ", ")))
	http.Error(w, "step-up required", 401)
	return
}
```

`run.sh` starts Hydra with `hydra.yml` (default settings, ports 20540 and 20541), runs the demo, and stops Hydra:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
HYDRA=${ORY_BIN:-../../bin}/hydra
go build -o demo . || exit 1
echo "######## Hydra $($HYDRA version | sed -n 's/^Version: *//p')"
$HYDRA serve all --dev --sqa-opt-out -c hydra.yml > hydra.log 2>&1 &
PID=$!
until curl -sf http://127.0.0.1:20540/health/ready > /dev/null; do sleep 0.2; done
./demo
kill $PID; wait $PID 2>/dev/null
echo
rm -f demo
```

Output (Ory Hydra v26.2.0, Go 1.27.4, captured 2026-11-29; the run takes about 25 seconds because of two 11-second waits; two consecutive runs produced identical output):

```text
######## Hydra v26.2.0
== Hydra v26.2.0 discovery: acr_values_supported=null, claims_supported includes acr: false

== 1. Asha signs in to the app
     [login app] skip=false acr_values=null -> asked for a password; accepts with acr=urn:example:acr:pwd amr=["pwd"]
     [client]    new tokens; ID token acr=urn:example:acr:pwd auth_time=0s ago
  1a  GET /balance        -> 200 ok (acr=urn:example:acr:pwd, authenticated 0s ago)
  1b  POST /transfer       -> 401 step-up required
      WWW-Authenticate: Bearer error="insufficient_user_authentication", error_description="a stronger authentication is required", acr_values="urn:example:acr:mfa"

== 2. A login app that ignores acr_values: the client is stuck in a loop
     [login app] skip=true acr_values=["urn:example:acr:mfa"] -> reused the existing session; accepts with acr=urn:example:acr:pwd amr=["pwd"]
     [client]    new tokens; ID token acr=urn:example:acr:pwd auth_time=0s ago
  2a  POST /transfer       -> 401 step-up required
      WWW-Authenticate: Bearer error="insufficient_user_authentication", error_description="a stronger authentication is required", acr_values="urn:example:acr:mfa"

== 3. The client retries with the challenge's acr_values; the login app steps up
     [client]    authorization request adds acr_values=urn:example:acr:mfa
     [login app] skip=true acr_values=["urn:example:acr:mfa"] -> asked for a password and a one-time code; accepts with acr=urn:example:acr:mfa amr=["pwd","otp"]
     [client]    new tokens; ID token acr=urn:example:acr:mfa auth_time=0s ago
  3a  POST /transfer       -> 200 ok (acr=urn:example:acr:mfa, authenticated 0s ago)
  3b  POST /close-account  -> 200 ok (acr=urn:example:acr:mfa, authenticated 0s ago)

== 4. Eleven seconds later the same token is too old for /close-account
  4a  POST /close-account  -> 401 step-up required
      WWW-Authenticate: Bearer error="insufficient_user_authentication", error_description="a more recent authentication is required", max_age="10"
     [client]    authorization request adds max_age=10
     [login app] skip=false acr_values=null -> asked for a password; accepts with acr=urn:example:acr:pwd amr=["pwd"]
     [client]    new tokens; ID token acr=urn:example:acr:pwd auth_time=0s ago
  4b  POST /close-account  -> 401 step-up required
      WWW-Authenticate: Bearer error="insufficient_user_authentication", error_description="a stronger authentication is required", acr_values="urn:example:acr:mfa"

== 5. The API now states every requirement of the route in each challenge
  5a  POST /close-account  -> 401 step-up required
      WWW-Authenticate: Bearer error="insufficient_user_authentication", error_description="a stronger authentication is required and a more recent authentication is required", acr_values="urn:example:acr:mfa", max_age="10"
     [client]    authorization request adds acr_values=urn:example:acr:mfa&max_age=10
     [login app] skip=false acr_values=["urn:example:acr:mfa"] -> asked for a password and a one-time code; accepts with acr=urn:example:acr:mfa amr=["pwd","otp"]
     [client]    new tokens; ID token acr=urn:example:acr:mfa auth_time=0s ago
  5b  POST /close-account  -> 200 ok (acr=urn:example:acr:mfa, authenticated 0s ago)

== Introspection of the last access token: active=true ext.acr=urn:example:acr:mfa ext.auth_time=0s ago top-level acr=null auth_time=null
```

### Reading the output

- **Discovery: Hydra does not advertise step-up support.** `acr_values_supported` is absent and `acr` is not in `claims_supported`, so by RFC 9470 §7 a client cannot discover that Hydra honours `acr_values`. In practice Hydra passes the parameter on, as the next steps show; whether it is honoured depends entirely on your login app.
- **Step 1: the challenge.** The password-only token reads the balance and is refused for the transfer with exactly the RFC 9470 header.
- **Step 2: the loop.** Hydra already had a session for Asha, so it sent the login request with `skip=true` even though `acr_values` asked for MFA. A login app that ignores `acr_values` (as many simple ones do) reuses the session, the new token is still `pwd`, and the API refuses again. The client can repeat this forever. RFC 9470 §5 asks the authorization server to fail the request instead; Hydra leaves that decision to the login app.
- **Step 3: the step-up.** The same `skip=true` request, handled by a login app that reads `acr_values`, asks for the second factor and accepts with `acr=mfa`. Hydra accepts a higher `acr` on a skipped login. The transfer and the account closure succeed.
- **Step 4: a partial challenge drops a requirement.** Eleven seconds later the token is too old for `/close-account`. The API reported only the failed requirement, `max_age="10"`. Hydra honoured it (`skip=false`: it forced a fresh login because the session was older than `max_age`), but the client did not ask for MFA, so the login app did a password login and the new token lost `mfa`. The second challenge now asks for MFA: two round trips, and with an unlucky timing rule, a loop.
- **Step 5: a complete challenge.** The API now states every requirement of the route. One authorization request with `acr_values` and `max_age` produced a fresh MFA login and the call succeeded.
- **The last line: where the facts live.** The API found `acr` and `auth_time` under `ext` in Hydra's introspection response, because the consent app put them into the access token session. RFC 9470 §6.2 expects top-level `acr` and `auth_time`; Hydra has neither. An off-the-shelf RFC 9470 resource server library would not find them.

## How it looks in Ory

### Hydra

| Step-up piece | Hydra v26.2.0 behaviour (source) |
|---|---|
| `acr_values` in the authorization request | Passed to the login app as `oidc_context.acr_values` (`flow/consent_types.go`, `consent/strategy_default.go`) |
| Existing session plus `acr_values` | Login request with `skip=true`; Hydra does not compare the session's `acr` with the request |
| `max_age` | Honoured: if the session is older, the login request has `skip=false` (`consent/strategy_default.go` `requestAuthentication`); with `prompt=none` it fails with `login_required` |
| `prompt=login` | Always `skip=false` |
| Reporting the result | Login app sets `acr` and `amr` when accepting (`acceptOAuth2LoginRequest`); they go into the ID token |
| `acr` and `auth_time` in access tokens | Not automatic. The consent app adds them through `session.access_token`; they appear in JWT access tokens as claims and in introspection under `ext` |
| Fail when `acr` not met | Not automatic; the login app must reject the login request instead of accepting a weaker `acr` |
| Discovery | No `acr_values_supported` |

### Kratos as Hydra's login app

When Kratos is Hydra's login provider ([[09 - Hydra and Kratos Together]]), the gap widens:

- **Kratos reports `amr` but not `acr`.** `hydra/hydra.go` `AcceptLoginRequest` sets `Amr` to the Kratos method names of the session's authentication methods (for example `password`, `totp`) and sets no `acr`. The method names are Kratos's own, not RFC 8176 values (`pwd`, `otp`).
- **Kratos does not read `acr_values`.** Nothing in Kratos v26.2.0 consumes Hydra's `oidc_context.acr_values`. If Hydra says `skip=false` (for example because of `max_age`), Kratos starts the login flow with `refresh=true`, which forces re-entry of credentials (`selfservice/flow/login/handler.go`).
- **Kratos's own step-up is authentication assurance levels (AAL).** A login flow created with `aal=aal2` requires a second factor ([[08 - MFA, Passkeys and Step-Up in Kratos]]). Translating `acr_values=urn:example:acr:mfa` into `aal=aal2`, and the resulting session's AAL into an `acr`, is a small piece of glue you write in your login UI or in a thin login provider in front of Kratos.

> [!question] Verify against current documentation
> Ory's hosted product may offer a built-in mapping between `acr_values` and AAL. The statements above are about the open-source v26.2.0 source; check the current Kratos and Hydra documentation if you use a commercial edition.

> [!danger] Production-critical
> Never let the login app accept a login with a higher `acr` than the factors the user actually completed. The API trusts `acr` completely. With Kratos, derive `acr` from the session's actual AAL and methods, never from what was requested.

## Failure modes

| Symptom | Likely cause |
|---|---|
| The client loops between the API and the login page | Login app ignores `acr_values` and reuses the session (step 2), or the authorization server silently returns a weaker `acr` |
| Users asked for MFA, then for a password, then for MFA again | API sends partial challenges; the retry satisfies one requirement and loses another (step 4) |
| API never sees `acr` | Access tokens do not carry it; with Hydra the consent app must copy it into `session.access_token` |
| RFC 9470 library at the API finds no `acr` | Hydra puts custom claims under `ext` in introspection |
| `max_age` challenges never succeed | Clock skew between the API and the authorization server, or `max_age` smaller than the time a real login takes |
| Attackers learn who the administrators are | API challenges before validating the token, or uses per-user `acr` requirements visible in challenges (RFC 9470 §9) |

## Debugging

- **Follow the parameters end to end.** The client's authorization URL must contain `acr_values` and `max_age`; Hydra's login request (`GET /admin/oauth2/auth/requests/login?login_challenge=…`) must show `oidc_context.acr_values` and the `skip` value you expect.
- **Read the ID token** for `acr`, `amr` and `auth_time` after each login ([[02 - ID Tokens and Their Validation]]); then read the access token or its introspection for the same values.
- **Log the API's decision with the token's values**: required `acr`, actual `acr`, required age, actual `auth_time`.
- **Count challenges per user per minute.** More than two for the same route means a loop.

## When to use step-up

| Situation | Choice |
|---|---|
| All actions have the same sensitivity | No step-up; require the right strength at login |
| A few high-risk actions (payments, changing email, deleting data) | RFC 9470 challenges from the API with a small agreed `acr` list |
| "Confirm it is still you" before a destructive action | `max_age` challenge, possibly with `acr_values` |
| Step-up inside one web app with its own session | Session-level reauthentication ([[05 - Session Lifetimes, Reauthentication and Step-Up]]); OAuth step-up is for APIs |
| Hydra with Kratos | Write the `acr_values` to AAL mapping in the login layer, copy `acr` and `auth_time` into access tokens at consent, and make the API read them from where Hydra puts them |
| Machine clients (client credentials) | Not applicable: there is no user to step up |

## Key takeaways

- RFC 9470 lets an API say "this token's login was not strong or recent enough" with `insufficient_user_authentication`, `acr_values` and `max_age`, in a format clients can automate.
- The API needs `acr` and `auth_time` inside the access token or the introspection response; the ID token goes to the client, not the API.
- The authorization server should fail rather than return a weaker `acr`, or clients loop.
- A challenge should state every requirement of the resource, not only the one that failed.
- Hydra v26.2.0 passes `acr_values` to the login app and enforces `max_age`, but does not compare `acr`, does not put `acr` into access tokens itself, puts custom claims under `ext`, and does not advertise `acr_values_supported`. Kratos reports `amr` but not `acr` and does not read `acr_values`.

## Common misconceptions

- **"The ID token's `acr` is enough for the API."** The API never sees the ID token; it needs the facts in the access token.
- **"`acr_values` guarantees MFA."** It is a request. Only the login app's honesty and the server's refusal to return a weaker `acr` make it a guarantee.
- **"`max_age` alone keeps the login strong."** Step 4 shows a fresh but weaker login replacing a stronger one.
- **"Step-up makes OAuth an authentication protocol."** RFC 9470 explicitly says it must not be read that way; authentication still happens at the authorization server.
- **"`amr` values are standard everywhere."** RFC 8176 registers common ones, but products (Kratos among them) use their own names.

## Self-check questions

1. What three things does an RFC 9470 challenge carry, and which HTTP status and header does it use?
2. Why did step 2 loop, and what does RFC 9470 §5 ask the authorization server to do instead?
3. Why did Hydra send `skip=true` in step 3 but `skip=false` in step 4?
4. Explain step 4's double challenge and how step 5 avoided it.
5. Where did the API find `acr` in the introspection response, and where does RFC 9470 expect it?
6. What two pieces of glue does a Hydra plus Kratos deployment need for step-up?

> [!success]- Answers
> 1. The error `insufficient_user_authentication`, and optionally `acr_values` and `max_age` (plus an optional `error_description`), in `WWW-Authenticate` on a `401`.
> 2. Hydra had a session, so it sent `skip=true`; the naive login app reused the password session and the new token was still `pwd`. RFC 9470 §5: include the requested `acr` only if it was met, "otherwise, the authorization request fails", to stop such loops.
> 3. Step 3 had an existing session and no `max_age`, so Hydra allowed skipping (it does not compare `acr`). In step 4 the request carried `max_age=10` and the session was older, so Hydra forced a fresh login.
> 4. The first challenge listed only `max_age`; the client asked only for a recent login, got a recent password login, and lost `mfa`, so the API challenged again for `acr`. In step 5 the API sent both `acr_values` and `max_age`, and one login satisfied both.
> 5. Under `ext.acr` (copied there by the consent app via `session.access_token`). RFC 9470 §6.2 defines top-level `acr` and `auth_time` members.
> 6. Mapping `acr_values` to a Kratos login flow with the right AAL (for example `aal=aal2`), and deriving `acr` (and `auth_time`) from the resulting Kratos session to report to Hydra and copy into access tokens at consent.

## Exercises

1. Change the login app so that when `acr_values` asks for MFA and Asha "cannot" provide a second factor, it rejects the login request (`PUT /admin/oauth2/auth/requests/login/reject`) with an error. What does the client receive at its redirect URI?
2. Switch the demo to `strategies.access_token: jwt` and make the API read `acr` and `auth_time` from the JWT claims instead of introspection. Where do the values appear in the token?
3. Make the API challenge without validating the token first, and show what an unauthenticated stranger learns. Then fix it as RFC 9470 §9 suggests.
4. Sketch the login-UI code that turns Hydra's `oidc_context.acr_values` into a Kratos login flow URL with `aal=aal2`, and the consent code that sets `acr` from the Kratos session's `authenticator_assurance_level`.
5. Add `amr` to the access token and make `/transfer` require `"otp"` or `"hwk"` in `amr` instead of an `acr` value. Which design is easier to evolve?

## What changed in your mental model?

Before: authentication strength is decided once, at the login page. After: each API route can demand its own strength and freshness, the access token must carry the evidence (`acr`, `auth_time`), and the client relays the demand through a standard challenge. The authorization server and login app must answer honestly or fail; a "best effort" answer causes loops. With Hydra the protocol pieces are there, but the policy and the evidence-copying are code you write.

## Can you explain this to a teammate?

Your teammate's API returns `403 "MFA required"` and the mobile team keeps asking what to do with it. Explain in two minutes what an RFC 9470 challenge would look like, what the app would do with it, and why the API must also state the freshness requirement in the same challenge.

## Red-team this design

> The API checks `acr` from the ID token, which the mobile app forwards in a custom header next to the access token. The login app accepts every login with `acr=urn:example:acr:mfa` "because most users have MFA set up". On a challenge, the app retries the authorization request up to ten times without user interaction. The API returns different `acr_values` for administrators than for other users.

What can go wrong?

> [!success]- Discussion
> - **`acr` from a forwarded ID token:** the app (or Mallory) can forward any ID token, including an old one from a stronger login; the API must read `acr` from the access token it validates.
> - **Unconditional `acr=mfa`:** the API's protection is fictional for every user without MFA.
> - **Ten silent retries:** turns a misconfiguration into a loop and hammers the authorization server; one retry with user interaction, then fail clearly.
> - **Per-role `acr_values`:** reveals which accounts are administrators to anyone who can trigger a challenge (RFC 9470 §9).
> - **Fix:** `acr` and `auth_time` in access tokens set from the real authentication, login app that fails when it cannot meet `acr_values`, one interactive retry, uniform challenge content per route, complete challenges with both parameters.

## Common interview and system-design question

*"How would you require MFA for money transfers but not for reading balances, in an OAuth-protected API?"* A strong answer puts the rule at the API; uses RFC 9470 challenges with `acr_values` (and `max_age` for freshness); has the client relay them into a new authorization request; requires the authorization server to perform the stronger login and put `acr` and `auth_time` into the access token, failing instead of downgrading; and has the API verify those values. Strong candidates mention complete challenges, loop prevention, the information-leak warning in §9, and, for an Ory stack, the glue between Kratos AAL and Hydra `acr`.

## What to build next

Do exercise 4 if you plan to put Kratos behind Hydra, then read [[06 - FAPI 2.0 Overview]], which combines this chapter's ideas with PAR and sender-constrained tokens into one hardened profile.

**Next:** [[06 - FAPI 2.0 Overview]]
