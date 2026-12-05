#iam-ory #protocols #hydra

# UserInfo, claims and scopes

> [!abstract] What you will learn
> - The standard claims of OpenID Connect and the four scopes (`profile`, `email`, `address`, `phone`) that request groups of them.
> - The UserInfo endpoint: what it is, how to call it, and why its `sub` must be compared with the ID token's.
> - ID token claims versus UserInfo claims: what the specification puts where, and what Hydra actually does.
> - Captured on Hydra v26.2.0: a consent app mapping scopes to claims, the same app over-sharing, the `claims` parameter being ignored, five ways of calling UserInfo, and public versus pairwise subject identifiers.
> - Why Hydra leaves every decision about which claims to release to your consent app.
> - Three Hydra behaviours that differ from the specification's wording: a non-standard UserInfo error code, a pairwise sector that includes the port, and a `sector_identifier_uri` hashed as a whole URL instead of its host.

## The problem

An application that logs Asha in usually wants more than "user `asha` at issuer X": her name for the page header, her email for notifications, perhaps a phone number. OpenID Connect standardises how to ask for these facts (claims), how the provider delivers them (in the ID token or from an API called UserInfo), and how the user stays in control (consent per scope).

Two things go wrong in practice. Applications ask for everything because it is easy, and providers release everything because nobody wrote the mapping from scopes to claims. And applications treat claims as more stable or more verified than they are. This chapter covers both.

## Standard claims

OpenID Connect Core 1.0 §5.1 defines a set of standard claims that "can be requested to be returned either in the UserInfo Response … or in the ID Token":

| Group | Claims |
|---|---|
| Identifier | `sub` |
| Name | `name`, `given_name`, `family_name`, `middle_name`, `nickname`, `preferred_username` |
| Profile | `profile`, `picture`, `website`, `gender`, `birthdate`, `zoneinfo`, `locale`, `updated_at` |
| Email | `email`, `email_verified` |
| Phone | `phone_number`, `phone_number_verified` |
| Address | `address` (a JSON object with `street_address`, `locality`, `postal_code`, `country` and others, §5.1.1) |

Two of them deserve care:

- **`email_verified`** means "the OP took affirmative steps to ensure that this e-mail address was controlled by the End-User at the time the verification was performed" (§5.1). It is a statement about a moment in the past, and its meaning depends on the provider.
- **`preferred_username`** "MAY be any valid JSON string including special characters", and the RP "MUST NOT rely upon this value being unique" (§5.1). Never key accounts on it; key them on `iss` plus `sub` (§5.7, [[02 - ID Tokens and Their Validation]]).

§5.6 also defines *aggregated* and *distributed* claims, where the OP returns claims signed by another party or a reference to fetch them elsewhere. They are rare; Hydra does not produce them.

## Scopes that request claims

§5.4 defines four scopes. "Claims requested by the following scopes are treated by Authorization Servers as Voluntary Claims": the OP may decline to return some of them.

| Scope | Requests |
|---|---|
| `profile` | `name`, `family_name`, `given_name`, `middle_name`, `nickname`, `preferred_username`, `profile`, `picture`, `website`, `gender`, `birthdate`, `zoneinfo`, `locale`, `updated_at` |
| `email` | `email`, `email_verified` |
| `address` | `address` |
| `phone` | `phone_number`, `phone_number_verified` |

The same section says *where* these claims go: they "are returned from the UserInfo Endpoint … when a response_type value is used that results in an Access Token being issued. However, when no Access Token is issued (which is the case for the response_type value id_token), the resulting Claims are returned in the ID Token." In the code flow, then, the specification's default home for profile claims is UserInfo, and the ID token can stay small. Providers are allowed to put them in the ID token as well ("ID Tokens MAY contain other Claims", §2), and many do.

For individual claims, §5.5 defines the `claims` request parameter: a JSON object such as `{"id_token":{"email":{"essential":true}}}` asking for specific claims in a specific place. Support is optional and advertised by `claims_parameter_supported` in discovery, whose default is `false`.

## The UserInfo endpoint

§5.3: "The UserInfo Endpoint is an OAuth 2.0 Protected Resource that returns Claims about the authenticated End-User." The RP calls it with the access token from the OIDC login, preferably as `GET` with `Authorization: Bearer …` (§5.3.1); servers must also accept `POST` (§5.3). An illustrative exchange (shaped like Core's own example, not captured):

```http
GET /userinfo HTTP/1.1
Host: auth.example.com
Authorization: Bearer ory_at_...
```

```http
HTTP/1.1 200 OK
Content-Type: application/json

{"sub":"asha","email":"asha@example.com","email_verified":true}
```

Rules worth memorising:

- "The sub (subject) Claim MUST always be returned in the UserInfo Response" (§5.3.2).
- "The sub Claim in the UserInfo Response MUST be verified to exactly match the sub Claim in the ID Token; if they do not match, the UserInfo Response values MUST NOT be used" (§5.3.2). The reason is token substitution: the access token you sent may not belong to the user in your ID token.
- A client can register for a signed (or encrypted) response; it then arrives as `application/jwt` and "MUST contain the Claims iss (issuer) and aud (audience)" (§5.3.2).
- Errors follow RFC 6750 §3: `invalid_request`, `invalid_token` or `insufficient_scope` in a `WWW-Authenticate: Bearer` header (§5.3.3).

### ID token or UserInfo?

| | ID token | UserInfo |
|---|---|---|
| Arrives | Once, with the token response | On demand, while the access token is valid |
| Freshness | Snapshot at login | Current at call time (if the provider reads live data) |
| Integrity | Signed | TLS; optionally signed |
| Size cost | Every copy of the token carries every claim | Only when you call it |
| Good for | `sub`, authentication facts, a few claims you need at login | Profile data, refreshing data later |

A practical rule: keep the ID token small (identity and authentication facts), fetch profile data from UserInfo when you create or refresh the local account, and never use UserInfo as a "login with an access token" shortcut ([[01 - What OIDC Adds to OAuth]]).

## Subject identifier types

§8 defines two kinds of `sub`. **Public**: the same value for every client. **Pairwise**: a different value per *sector* (by default the host of the client's redirect URI), so that two unrelated RPs cannot join their data on `sub`. §17.3: "To protect the End-User from possible correlation among Clients, the use of a Pairwise Pseudonymous Identifier (PPID) as the sub (subject) SHOULD be considered." §8.1 defines the sector: "the host component of the registered redirect_uri", or, when a `sector_identifier_uri` is registered, "the host component of that URL". One of its example algorithms is "sub = SHA-256 ( sector_identifier || local_account_id || salt )".

## Seeing it: claims, scopes and UserInfo on Hydra

The demo runs Hydra v26.2.0 with pairwise identifiers enabled and the discovery lists filled in. `hydra.yml` adds these lines to the configuration of [[01 - What OIDC Adds to OAuth]] (ports 20430 to 20432):

```yaml
oidc:
  subject_identifiers:
    supported_types:
      - public
      - pairwise
    pairwise:
      salt: local-demo-pairwise-salt-change-me
webfinger:
  oidc_discovery:
    supported_claims: [email, email_verified, name, given_name, family_name, preferred_username, updated_at]
    supported_scope: [profile, email]
```

The consent app is where claims are decided. It keeps a record of what the directory knows about Asha and copies only the claims belonging to the granted scopes into `session.id_token`; a `naive` switch makes it release everything (excerpt of `main.go`; full source in `demos/03-protocols/03-04-userinfo-claims/`):

```go
	asha = map[string]any{
		"name": "Asha Rao", "given_name": "Asha", "family_name": "Rao", "preferred_username": "asha",
		"updated_at": 1795900000, "email": "asha@example.com", "email_verified": true,
		"phone_number": "+91 80 5550 1234", "phone_number_verified": false,
	}
	scopeClaims = map[string][]string{
		"profile": {"name", "given_name", "family_name", "preferred_username", "updated_at"},
		"email":   {"email", "email_verified"},
		"phone":   {"phone_number", "phone_number_verified"},
	}
```

```go
	mux.HandleFunc("GET /consent", func(w http.ResponseWriter, r *http.Request) {
		ch := r.URL.Query().Get("consent_challenge")
		req := do("GET", admin+"/oauth2/auth/requests/consent?consent_challenge="+ch, nil, "", "", "").json()
		lastConsent = req
		claims := map[string]any{}
		for _, s := range req["requested_scope"].([]any) {
			for _, c := range scopeClaims[s.(string)] {
				claims[c] = asha[c]
			}
		}
		if naive {
			claims = asha
		}
		res := do("PUT", admin+"/oauth2/auth/requests/consent/accept?consent_challenge="+ch, map[string]any{
			"grant_scope": req["requested_scope"], "session": map[string]any{"id_token": claims},
		}, "", "", "").json()
		http.Redirect(w, r, res["redirect_to"].(string), http.StatusFound)
	})
```

> [!warning] Toy code
> A real consent app shows the user what each scope releases and lets them decline, reads claims from the identity store (Kratos traits in this book), and grants only what the user accepted.

The program registers `app-web` with `scope: "openid profile email"`, then:

1. Logs in with three scope sets and prints the non-protocol claims of the ID token and of UserInfo.
2. Repeats `scope=openid` with the naive consent app.
3. Requests `openid phone`, which `app-web` is not registered for.
4. Sends a `claims` parameter asking for `email` in the ID token.
5. Calls UserInfo with the access token (GET and POST), with the ID token, after revoking the access token, and for a client registered with `userinfo_signed_response_alg: RS256`.
6. Registers clients with `subject_type` `public` and `pairwise` and different redirect hosts, and prints the `sub` each one receives.

Output (Ory Hydra v26.2.0, Go 1.27.4, captured 2026-11-29; two runs were identical apart from client IDs; the pairwise values are stable because they depend only on the salt, the sector and the user):

```text
Version:    v26.2.0
discovery: scopes_supported=[offline_access offline openid profile email]
           claims_supported=[sub email email_verified name given_name family_name preferred_username updated_at]

################ 1. A consent app that maps scopes to claims (Core section 5.4)
scope="openid"
  ID token:  sub="asha"
  UserInfo:  sub="asha"
scope="openid email"
  ID token:  email="asha@example.com" email_verified=true sub="asha"
  UserInfo:  email="asha@example.com" email_verified=true sub="asha"
scope="openid profile email"
  ID token:  email="asha@example.com" email_verified=true family_name="Rao" given_name="Asha" name="Asha Rao" preferred_username="asha" sub="asha" updated_at=1795900000
  UserInfo:  email="asha@example.com" email_verified=true family_name="Rao" given_name="Asha" name="Asha Rao" preferred_username="asha" sub="asha" updated_at=1795900000

################ 2. The same request with a consent app that ignores scopes
scope="openid"
  ID token:  email="asha@example.com" email_verified=true family_name="Rao" given_name="Asha" name="Asha Rao" phone_number="+91 80 5550 1234" phone_number_verified=false preferred_username="asha" sub="asha" updated_at=1795900000

################ 3. Asking for more than the client is registered for
scope="openid phone" -> error=invalid_scope: The requested scope is invalid, unknown, or malformed. The OAuth 2.0 Client is not allowed to request scope 'phone'.

################ 4. The claims request parameter (Core section 5.5)
consent request oidc_context: {}
claims parameter visible only inside request_url: true

################ 5. The UserInfo endpoint, five ways
GET  Authorization: Bearer <access token>   -> HTTP 200 application/json; charset=utf-8 sub=asha
     sub matches the ID token's sub (Core 5.3.2 MUST): true
POST access_token=<access token> in the body -> HTTP 200 sub=asha
GET  Authorization: Bearer <ID token>        -> HTTP 401 WWW-Authenticate: Bearer error="request_unauthorized",error_description="The request could not be authorized. Check that you provided valid credentials in the right format."
GET  with the access token after revocation  -> HTTP 401 WWW-Authenticate: Bearer error="request_unauthorized",error_description="The request could not be authorized. Check that you provided valid credentials in the right format."
GET  for a client with userinfo_signed_response_alg=RS256 -> HTTP 200 application/jwt
     JWT claims: aud=["36069cf1-8a34-44b6-912c-a9391d08630e"] email="asha@example.com" email_verified=true iss="http://127.0.0.1:20430" sub="asha"

################ 6. Subject identifier types (Core section 8)
  public, 127.0.0.1:20432            sub=asha
  pairwise, 127.0.0.1:20432          sub=8515856c5699c50126671887d6835bd92f15a903b176687b6ba84ce71d663dc9
  pairwise, 127.0.0.1:20432 again    sub=8515856c5699c50126671887d6835bd92f15a903b176687b6ba84ce71d663dc9
  pairwise, localhost:20432          sub=20d1c6b5cbcfed8680dee7dc050071886687ddec880e069a30a4a9254d3bc11f
  pairwise, 127.0.0.1:20433          sub=eebb30a32c5fc86225d1c45ad07ff54a0e3dd9bb9d96a83e0eb7b5e3843fbc15
```

### Reading the output

- **Discovery** now lists `profile` and `email` and the configured claims. Those lists are advertisements only: they change nothing about what Hydra issues.
- **Part 1: one bag, two places.** Whatever the consent app put into `session.id_token` appeared both in the ID token and in UserInfo. Hydra does not split profile claims into UserInfo as §5.4 describes for the code flow; it puts them in both. If you want a small ID token, Hydra gives you no switch for that: release fewer claims.
- **Part 2: Hydra does not filter.** With the naive consent app, `scope=openid` produced an ID token with Asha's phone number, a claim from a scope that was neither requested nor even allowed for this client. The mapping from scopes to claims lives entirely in your consent app.
- **Part 3: client registration bounds the scopes.** `app-web` is registered with `openid profile email`, so `phone` was refused with `invalid_scope` before any login happened. Registered scopes are the ceiling; consent decides what is granted below it.
- **Part 4: the `claims` parameter is not supported.** Discovery says `claims_parameter_supported: false`, the consent request's `oidc_context` does not carry it (Hydra's `OAuth2ConsentRequestOpenIDConnectContext` has `acr_values`, `display`, `id_token_hint_claims`, `login_hint` and `ui_locales` only, `flow/consent_types.go`), and the only trace is the raw `request_url`. A consent app could parse it, but nothing in Hydra enforces it.
- **Part 5: UserInfo.** `GET` with the header and `POST` with `access_token` in the form body both work (the second is RFC 6750's form-encoded body method). An ID token sent as a bearer token is refused, because Hydra introspects the bearer value as an access token. After revocation, the access token stops working at once. The signed variant returns `application/jwt` with `iss` and `aud` as §5.3.2 requires.
- **Part 5: a non-standard error code.** RFC 6750 §3.1 defines `invalid_request`, `invalid_token` and `insufficient_scope`. Hydra answers a revoked or wrong token with `error="request_unauthorized"`, so RP code that looks for `invalid_token` to trigger a refresh will not recognise it. Treat any `401` from UserInfo as "this access token is no good".
- **Part 6: pairwise identifiers.** The public client got `asha`. Pairwise clients got a 64-character hex value, the same for two clients with the same redirect host, different for `localhost` (a different host, as §8.1 intends) and **different for the same host on another port** (`127.0.0.1:20433`). Hydra's `pairwiseObfuscate` (`consent/subject_identifier_pairwise.go`) hashes the redirect URI's `Host` field, which in Go includes the port, and, when a `sector_identifier_uri` is set, the whole URI string rather than its host. §8.1 says "host component" in both cases. Inside Hydra this is consistent, but if you migrate to or from another provider, pairwise values will not match.

> [!info] Standard versus implementation
> Hydra also rejects a pairwise client with several redirect URIs and no `sector_identifier_uri`, even if all the URIs share one host; §8.1 requires a `sector_identifier_uri` only when "there are multiple hostnames". And pairwise identifiers are disabled when Hydra issues JWT access tokens (`SubjectTypesSupported` in `driver/config/provider.go` logs a warning and drops `pairwise` under `strategies.access_token: jwt`).

## What each party trusts

| Party | Trusts | So it must |
|---|---|---|
| RP | That claims came from the OP for this user | Compare UserInfo `sub` with the ID token `sub`; treat `email_verified` as the OP's statement, not a fact for ever |
| OP (Hydra) | Your consent app's choice of claims | Nothing; it signs whatever it is given |
| Consent app | The identity store and the user's choices | Map granted scopes to claims and release nothing else |
| User | The consent screen | See which scopes release which data |

## How it looks in Ory

| What | Where in Hydra v26.2.0 |
|---|---|
| Claims in the ID token and UserInfo | `session.id_token` in `PUT /admin/oauth2/auth/requests/consent/accept` |
| Claims inside JWT access tokens | `session.access_token` (placed under `ext`, [[14 - Access, ID and Refresh Tokens]]) |
| What UserInfo returns | The stored ID token claims minus `nonce`, `at_hash`, `c_hash`, `exp`, `sid` and `jti`, with `aud` forced to include the client (`getOidcUserInfo`, `oauth2/handler.go`) |
| Signed UserInfo | Client field `userinfo_signed_response_alg`: only `RS256` or unset/`none`; any other value returns a server error |
| Scopes a client may request | Client field `scope` (space-separated) |
| Scopes advertised | `webfinger.oidc_discovery.supported_scope` |
| Claims advertised | `webfinger.oidc_discovery.supported_claims` |
| Subject types | `oidc.subject_identifiers.supported_types` and `.pairwise.salt`; client field `subject_type` |
| UserInfo URL in discovery | `webfinger.oidc_discovery.userinfo_url` (defaults to the public URL plus `/userinfo`) |

With Kratos as the identity store ([[09 - Hydra and Kratos Together]]), the consent app reads the identity's traits (`email`, `name`, …) and its verifiable addresses (whether `email` is verified) and builds `session.id_token` from them per granted scope. Because UserInfo replays the claims stored with the token's consent session, it does not reflect later changes in Kratos until a new consent stores new claims (Hydra's token hook, `oauth2.token_hook`, can also rewrite session claims when tokens are issued; it is covered with the Hydra chapters).

> [!danger] Production-critical
> Write the scope-to-claim mapping once, in the consent app, and test it: request `scope=openid` and assert that the ID token contains no profile, email or phone claims. Part 2 shows how easily a consent app leaks everything.

> [!question] Verify against current documentation
> The UserInfo error code, the claims stripped from UserInfo, and the pairwise sector derivation are observations of Hydra v26.2.0 source and behaviour. Re-run `demos/03-protocols/03-04-userinfo-claims/run.sh` after upgrading.

## In the homelab

Grafana's generic OAuth integration needs an email for every user: "Email is required for successful sign-up and login with Generic OAuth", and its documentation recommends `openid profile email` for OIDC providers. It can map Grafana roles from claims with `role_attribute_path`, evaluated "first … using the OAuth2 ID token", then UserInfo, then the access token ([Grafana generic OAuth](https://grafana.com/docs/grafana/latest/setup-grafana/configure-access/configure-authentication/generic-oauth/), read 2026-11-29). In the capstone, the consent app will therefore release `email` and `name` to Grafana and, if roles come from the identity provider, a `groups` or `roles` claim (a custom claim, not one of Core's standard claims). Whether roles should live in the identity provider or in Grafana is a design decision for the capstone.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Every client receives email and phone | Consent app ignores granted scopes; Hydra does not filter |
| `invalid_scope` for `profile` | Client registration's `scope` does not include it |
| Profile changes do not show up in the app | UserInfo returns claims stored at consent time; a new consent (or a token hook) is needed to change them |
| RP's refresh logic never fires on UserInfo errors | It expects RFC 6750 `invalid_token`; Hydra sends `request_unauthorized` |
| Same user appears as two accounts after moving the app to a new port or host | Pairwise `sub` depends on the redirect host and, in Hydra, the port |
| Accounts merged by email | Email used as identifier instead of `iss` plus `sub` |
| Signed UserInfo returns 500 | `userinfo_signed_response_alg` set to something other than `RS256` |

## Debugging

- **Read the consent request** your consent app receives (`GET /admin/oauth2/auth/requests/consent?consent_challenge=…`): `requested_scope`, `client.scope` and `oidc_context` show what was asked.
- **List consent sessions** for a user: `GET /admin/oauth2/auth/sessions/consent?subject=asha` shows granted scopes and the stored `session.id_token` per client.
- **Call UserInfo with curl:** `curl -s -H "Authorization: Bearer $AT" https://auth.example.com/userinfo | jq`.
- **Compare `sub`** between ID token and UserInfo when claims look like they belong to someone else.

## When to use what

| Need | Use |
|---|---|
| Identity at login | ID token `iss` plus `sub`; nothing else required |
| Email and display name at login | `email` and `profile` scopes; take them from the ID token or one UserInfo call |
| Data that changes | UserInfo (or your own user API) when you need it, not a stale ID token |
| Minimal data sharing with third-party apps | Request only what you use; pairwise subjects |
| A specific claim from a provider that supports it | The `claims` parameter (not with Hydra) |
| Roles and groups | Custom claims released only to clients that need them, or authorization in your own system ([[01 - Authorization Models - RBAC, ABAC, ReBAC and PBAC]]) |

## Key takeaways

- Core defines standard claims and four scopes that request groups of them; claims requested by scope are voluntary.
- UserInfo is an OAuth-protected API returning claims; always check its `sub` against the ID token's.
- In the code flow, the specification's default home for profile claims is UserInfo; Hydra puts the same claims in both places.
- Hydra releases exactly what your consent app puts in `session.id_token`. Scope-to-claim mapping is your code.
- Client registration limits the scopes a client can request; discovery lists only advertise.
- Pairwise identifiers stop RPs correlating users; Hydra derives the sector from host and port.

## Common misconceptions

- **"Requesting the `email` scope makes the provider filter claims."** Only if the provider implements that mapping. In Hydra, your consent app does.
- **"UserInfo is always fresh."** Hydra returns the claims stored at consent time.
- **"`email_verified: true` means the user owns the address now."** It means the OP verified it at some point.
- **"Claims in discovery are guaranteed."** `claims_supported` lists what the OP "MAY be able to supply".
- **"Pairwise identifiers are anonymous."** They hide the user from cross-RP correlation; each RP still knows a stable identifier and whatever claims it was given.

## Self-check questions

1. Which scope requests `email_verified`, and what exactly does a `true` value promise?
2. Where does Core say profile claims go in the code flow, and where does Hydra put them?
3. In part 2, which component leaked the phone number, and why did Hydra not stop it?
4. Why must an RP compare UserInfo's `sub` with the ID token's?
5. Why did two pairwise clients on `127.0.0.1` get different `sub` values in part 6, and would the specification's algorithm agree?
6. An RP retries with a refreshed token when UserInfo says `invalid_token`. Why does that never happen with Hydra?

> [!success]- Answers
> 1. `email`. It promises that the OP took affirmative steps to ensure the address was controlled by the user at the time of verification, by means that depend on the provider.
> 2. Core §5.4: from UserInfo when an access token is issued, and in the ID token only when none is (`response_type=id_token`). Hydra puts the consent app's `session.id_token` claims in both.
> 3. The consent app, which copied all of Asha's attributes regardless of the granted scope. Hydra signs whatever `session.id_token` contains and has no scope-to-claim mapping of its own.
> 4. The access token sent to UserInfo may belong to a different user than the ID token (token substitution). §5.3.2 requires an exact match and forbids using the response otherwise.
> 5. They used different ports (20432 and 20433). Hydra hashes the redirect URI's host-and-port string. §8.1 uses the host component only, so the specification's algorithm would treat both as one sector and give the same `sub`.
> 6. Hydra's `WWW-Authenticate` header carries `error="request_unauthorized"`, not RFC 6750's `invalid_token`.

## Exercises

1. Add the `address` scope to the demo: give Asha a structured `address` claim (§5.1.1) and map it. Check both ID token and UserInfo.
2. Make the consent app honour the `claims` parameter by parsing `request_url`. What would you do with `essential: true` for a claim the user declined?
3. Register a pairwise client with two redirect URIs on the same host. Read Hydra's error, then add a `sector_identifier_uri` and see what `sub` you get.
4. Write a test that logs in with `scope=openid` and fails if the ID token contains anything other than protocol claims and `sub`.

## What changed in your mental model?

Before: scopes like `email` make the provider return email, and the ID token and UserInfo are the same thing. After: scopes are requests, client registration caps them, and in Hydra the consent app alone decides which claims leave the system, then both the ID token and UserInfo carry them. UserInfo is an API with its own failure modes, and `sub` itself can be per-RP.

## Can you explain this to a teammate?

A teammate wonders why a new third-party integration received users' phone numbers although it only asked for `openid email`. Using part 2 of the demo, explain in two minutes where the leak is and how to test that it never comes back.

## Red-team this design

> A company's Hydra consent app accepts every consent request automatically for "trusted" clients and copies the full user profile from the HR database (name, email, phone, manager, cost centre, home address) into `session.id_token`, "so apps never need to call UserInfo". All clients, including a vendor's analytics tool, use public subject identifiers. Apps match returning users by `preferred_username`.

What can go wrong?

> [!success]- Discussion
> - **Everything to everyone:** every client, including the vendor tool, receives the full HR profile in every ID token, regardless of scope. That is a data-protection problem (the vendor now processes data it never needed) and it inflates every token.
> - **ID tokens travel:** they end up in logs, browser history (with implicit or hybrid flows), and `id_token_hint` parameters; a fat ID token spreads personal data widely.
> - **Auto-consent for "trusted" clients** removes the user's view of what is shared; at minimum the trusted list must be first-party apps only.
> - **Public identifiers** let the vendor correlate users with other datasets keyed on the same `sub`; use pairwise for third parties.
> - **`preferred_username` as key:** not unique and changeable (Core §5.1); key on `iss` plus `sub`.
> - **Better design:** scope-to-claim mapping in the consent app, minimal claims per client, UserInfo for profile data, pairwise subjects for third parties, real consent for non-first-party clients.

## Common interview and system-design question

*"How do you get user profile data in OpenID Connect, and how do you control what each app sees?"* A strong answer describes standard claims and the `profile`, `email`, `address` and `phone` scopes, UserInfo as an OAuth-protected endpoint whose `sub` must match the ID token's, and the trade-off between fat ID tokens and UserInfo calls. It explains that the authorization server's consent step decides which claims are released, that client registration caps requestable scopes, and that pairwise subject identifiers prevent correlation across RPs. Strong candidates point out that some servers (Hydra) delegate the scope-to-claim mapping entirely to your consent code, and that users must be keyed on `iss` plus `sub`.

## What to build next

Do exercise 4 and put it in CI for your consent app. Then read [[05 - state, nonce and PKCE - Who Protects Against What]], which returns to the authorization request and the three values that protect it.

**Next:** [[05 - state, nonce and PKCE - Who Protects Against What]]
