#iam-ory #capstone #hydra

# Securing your own tools, APIs and CLIs

> [!abstract] What you will learn
> - How the homelab's own APIs check every request with one small piece of Go middleware that implements the contract of [[04 - Capstone API Contracts]], and where that check can live instead (Oathkeeper or Envoy Gateway).
> - How a command-line tool (CLI) you write logs a person in through Hydra: a loopback redirect with PKCE (Proof Key for Code Exchange) on a machine with a browser, the device authorization grant everywhere else, and where it keeps the tokens.
> - How automation gets credentials of its own: a confidential client with `private_key_jwt` for CI, a Kubernetes ServiceAccount token exchanged with the JWT bearer grant for in-cluster jobs, and personal access tokens (PATs) if you decide to build them.
> - Where Keto comes in: the middleware's permission hook, asked only after the token and the scope have passed.
> - A captured run against Hydra and Keto v26.2.0 in which every one of these callers reaches the same API, each refused outside its lane, plus the middleware's own unit tests.
> - Three findings that shape the design: Hydra compares device user codes case-sensitively, it rejects `private_key_jwt` assertions whose audience is the issuer (as RFC 10070 now requires), and a grant whose consent Hydra skipped is invisible to a cap job that lists consent sessions.
> - The decisions this chapter adds or closes, mapped to the open decisions of chapters 02 to 05.

## The problem

Requirement R8 of [[01 - Capstone Requirements and Inventory]] asks for API access with OAuth 2.0 and OpenID Connect (OIDC), including refresh token handling, "for your own APIs, CLIs and CI". [[04 - Capstone API Contracts]] wrote the contract an API must enforce and showed, with a contract test, what Hydra actually issues. [[05 - Capstone Sequence Diagrams]] drew the CLI and machine paths. What is still missing is the code you would actually write and run: the check that sits in front of every handler of every API you build, the login command of a CLI, and the credentials that cron jobs and CI pipelines use instead of the shared `admin` login, the only credential the lab records for Airflow's API (a `POST /auth/token` with it in lab `pad.md`; chapter 01 "Machines").

Each of these has an easy wrong version. A middleware that validates "the token" without asking what kind of token it is accepts refresh tokens. A CLI that asks for a password in the terminal trains people to type it anywhere. A CI job with a stored client secret leaks it into logs. A personal access token that never expires outlives its owner. And a refresh token that slides forever means a stolen laptop is a permanent login. This chapter builds the right versions, runs them against Hydra and Keto v26.2.0, and leaves each choice that is yours in "Decisions for you".

The generic pattern is [[11 - CLI and Automation Access]]; this chapter applies it to the homelab's candidate API (`https://api.lab.sanskararora.in`), clients (`homelab-cli`, `ci-deployer`) and Keto model from chapters 03 and 04, and adds what the pattern did not cover: the middleware as a reusable package, the loopback flow, `private_key_jwt`, a ServiceAccount exchange and an absolute cap on CLI sessions.

## Who calls your APIs, and with what

| Caller | Example in the homelab | Credential | Client in Hydra | Kind the API sees | Open decision |
|---|---|---|---|---|---|
| You at a terminal | `homelabctl backups list` on your laptop | Hydra access and refresh tokens from an interactive login | `homelab-cli`, public | person | Chapter 04 D5 (loopback, device or both) |
| A script acting as you | A nightly report cron job on your workstation | A PAT you created, or a refresh token | None, or a client per script | pat (or person) | Chapter 04 D8 |
| A job inside the cluster | A backup check CronJob in namespace `backup` | Its projected ServiceAccount token, exchanged at Hydra | `backup-cron`, public, `jwt-bearer` grant | machine | Chapter 04 D4 B, chapter 03 D7 C |
| CI outside the cluster | The `my_site` deploy workflow | A client assertion signed with its own key, or the CI platform's OIDC token | `ci-deployer`, `private_key_jwt` | machine | Chapter 04 D4 A or B |
| One of your APIs calling another for a person | None yet | The person's token with both audiences, or a machine token plus user context | | | Chapter 02 D6; Hydra has no RFC 8693 token exchange ([[08 - Token Exchange]]) |

The kind of caller comes from the client registration or the credential type, never from the shape of `sub`: a machine token's `sub` is its client ID or its ServiceAccount name, and nothing stops a person's identifier from looking like either ([[11 - CLI and Automation Access]]).

```mermaid
flowchart LR
    subgraph Laptop["Your laptop or an SSH session"]
        CLI["homelabctl: public client homelab-cli"]
        CRON["cron script with a PAT"]
    end
    subgraph Cluster["Homelab cluster"]
        JOB["CronJob backup-cron: projected ServiceAccount token"]
        subgraph Ident["Identity namespace"]
            HP["Hydra public: authorize, device, token"]
            HA["Hydra admin: introspection, trust records"]
        end
        API["Your API: authn middleware"]
        KETO["Keto read API"]
        PATS[("PAT store: SHA-256 only")]
    end
    CI["CI runner: ci-deployer key"]
    CLI -->|"loopback PKCE or device grant"| HP
    JOB -->|"JWT bearer grant"| HP
    CI -->|"client credentials, private_key_jwt"| HP
    CLI -->|"Bearer ory_at_..."| API
    CRON -->|"Bearer hlp_..."| API
    JOB -->|"Bearer ory_at_..."| API
    CI -->|"Bearer ory_at_..."| API
    API -->|"introspect (NetworkPolicy allow)"| HA
    API --> PATS
    API -->|"check Dag:backup_check#trigger"| KETO
```

## The API side: one middleware for every handler

Every API you write for the homelab needs the same five checks from chapter 04, in the same order: a bearer token is present, it is a valid access token from Hydra, it is for this API, the client was granted the route's scope, and the person may do this to this object. Writing them once, as a package, means each new API gets them by wrapping its handlers instead of by copying code.

`demos/10-capstone/10-own-tools/authn/authn.go` (Go standard library only, about 430 lines) is that package. Its pieces:

| Piece | What it does | Why |
|---|---|---|
| `Introspection` | Posts the token to Hydra's `/admin/oauth2/introspect`; requires `active`, `token_use` = `access_token`, the API's audience in `aud`, and a `client_id` the API knows | A refresh token introspects as active; Grafana's tokens for the same person have an empty audience (chapter 04, rows 7 and 10) |
| `JWT` | Verifies RS256 against Hydra's JSON Web Key Set (JWKS), refetching once on an unknown `kid`; requires `iss`, `exp`, `aud`, an `scp` claim and a known `client_id` | Hydra signs ID and access tokens with the same `typ: JWT`, so only `scp` and `client_id` tell them apart ([[11 - JWT Anatomy]]) |
| `PATStore` | Looks up the SHA-256 of a token that starts with `hlp_`; checks expiry; records last use; deletes by owner | Open-source Ory issues no PATs ([[15 - API Keys and Service Credentials]]) |
| `Router` | Sends `hlp_` tokens to the PAT store and everything else to the Hydra verifier | One credential kind can never be checked by another kind's rules |
| `Middleware.Require(Rule, handler)` | Runs the checks, answers with RFC 6750 errors, adds `Cache-Control: no-store`, puts the principal in the request context | The handler only ever sees a request that passed |
| `Keto(readURL)` | A `Checker` that asks Keto's read API for `Namespace:object#relation` with the principal's `sub` | Step 5 of the contract ([[09 - Integrating Keto into Apps and Gateways]]) |

The heart of it, with two error branches shortened to comments:

```go
func (m *Middleware) Require(rule Rule, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		auth := r.Header.Values("Authorization")
		if len(auth) == 0 {
			m.fail(w, 401, "", "", "") // RFC 6750 3.1: no error code when no credentials were sent
			return
		}
		if len(auth) > 1 || !strings.HasPrefix(auth[0], "Bearer ") || r.URL.Query().Has("access_token") {
			m.fail(w, 400, "invalid_request", "exactly one Bearer token in the Authorization header", "")
			return
		}
		p, err := m.Verifier.Verify(r.Context(), strings.TrimPrefix(auth[0], "Bearer "))
		if err != nil { /* 401 invalid_token, or 503 if Hydra could not be asked */ }
		if rule.Scope != "" && !slices.Contains(p.Scopes, rule.Scope) {
			m.fail(w, 403, "insufficient_scope", "token lacks "+rule.Scope, rule.Scope)
			return
		}
		if len(rule.Kinds) > 0 && !slices.Contains(rule.Kinds, p.Kind) {
			m.fail(w, 403, "", p.Kind+" callers are not allowed on this route", "")
			return
		}
		if rule.Permission != "" { /* Keto: 403 without a token error if denied, 503 if Keto is down */ }
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), ctxKey{}, p)))
	})
}
```

A route then reads like its contract line from chapter 04 (from the demo's `main.go`, where `ok` is the handler):

```go
mux.Handle("POST /v1/dags/backup_check/runs", m.Require(authn.Rule{Scope: "homelab.write", Kinds: []string{authn.Person}, Permission: "Dag:backup_check#trigger"}, ok))
mux.Handle("POST /v1/deployments", m.Require(authn.Rule{Scope: "homelab.deploy", Kinds: []string{authn.Machine}}, ok))
```

Three behaviours are deliberate and are covered by the package's unit tests:

- **Fail closed.** If Hydra's admin port or Keto cannot be reached, the answer is `503`, never "allow". An API that accepts tokens it could not check is an API without authentication whenever Hydra restarts.
- **The introspection cache is the revocation delay.** `CacheTTL` (off by default) stores positive results keyed by the token's SHA-256 for at most that long, and never past the token's `exp`. With a 30-second cache, a revoked token works for up to 30 more seconds. That is the same trade-off as JWT access tokens, at a smaller scale ([[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]]).
- **Unknown clients are refused.** `Clients` maps every client the API accepts to a kind. A valid Hydra token from Grafana, or from a client registered next week for something else, is `401` until you add it. Combined with the audience check, this also closes the "ID token of a client whose `client_id` equals the audience" hole from chapter 04: such a token has no `scp` claim and no `client_id` that the API accepts.

> [!warning] Toy code
> The JWT verifier is hand-written so that every check is visible, and supports RS256 only. In a real service, use a maintained JOSE library for parsing and signature checks and keep these claim rules on top ([[13 - JWT Validation and Attacks]]).

### Where the check runs

Chapter 04 D3 left open whether each API validates tokens itself or something in front does it. The middleware is option A. The alternatives, with what they mean for this code:

| | A. In each API (this middleware) | B. Oathkeeper in front | C. Envoy Gateway `jwt` provider |
|---|---|---|---|
| What the API still does | Everything | Trusts headers or a token Oathkeeper mints (`id_token` mutator), then scope and person checks it cannot delegate | Scope and person checks; introspection impossible |
| Opaque tokens | Yes | Yes (`oauth2_introspection` authenticator) | No |
| Who reaches Hydra's admin port | Every API (one NetworkPolicy label each, chapter 06) | Only Oathkeeper | Nobody |
| Traps captured earlier | None beyond the contract | `iss` and `aud` checked only when configured, `exp` optional, `typ` never ([[13 - JWT Validation and Attacks]]); `x-forwarded-*` in `headersToExtAuth` lets a client choose the rule ([[04 - Oathkeeper vs Envoy Gateway and When to Skip It]]) | Accepts JWTs without `exp` (same chapter) |
| Bypass if the API is reachable directly | No: the API checks itself | Yes, unless NetworkPolicy admits only Oathkeeper | Yes, same |
| Verified in | This chapter, chapter 04 | [[08 - API Gateway Authorization]], [[Lab 11 - Protecting an API with Oathkeeper]] | [[04 - Oathkeeper vs Envoy Gateway and When to Skip It]] |

Whichever you choose, the person check (Keto or groups) and the kind check stay in the API, because only the API knows what a route does ([[08 - API Gateway Authorization]]: "the gateway checks, so the service does not" fails).

### Opaque or JWT, from the middleware's side

The middleware supports both formats; chapter 04 D2 decides which Hydra issues. The run below uses opaque tokens with introspection, which is chapter 03's candidate and Hydra's default. If you choose JWTs, swap the `Introspection` verifier for `JWT` and accept that a revoked token keeps working until `exp` (chapter 04, row 14). A per-client mix (chapter 04 D2 C) is two verifiers behind the `Router`, chosen by the token's shape: Hydra's opaque access tokens start with `ory_at_`, JWTs have three dot-separated parts.

## The CLI side: logging a person in

`homelabctl` is a public client: it runs on your laptop and cannot keep a secret ([[07 - OAuth for Native Apps and CLIs]]). Chapter 04 D5 gives it two ways to log in.

**Loopback redirect with PKCE** (RFC 8252 §7.3). The CLI opens a listener on `127.0.0.1`, sends the browser to Hydra's authorization endpoint with `redirect_uri=http://127.0.0.1:<port>/callback`, a random `state` and a PKCE `code_challenge`, receives the code on the listener, checks `state`, and exchanges the code with the `code_verifier`. RFC 8252 §7.3 says the authorization server "MUST allow any port to be specified at the time of the request for loopback IP redirect URIs", so `homelab-cli` registers `http://127.0.0.1/callback` once and the CLI uses whatever free port the operating system gives it. Hydra's implementation (`isMatchingAsLoopback` in `fosite/authorize_helper.go`) ignores the port only when the host is a loopback IP and equals the registered host, and the path and query match exactly. RFC 8252 §8.3 adds that using `localhost` instead of the IP literal "is NOT RECOMMENDED", and Hydra refuses it unless you registered it.

**Device authorization grant** (RFC 8628). For SSH sessions and machines without a browser: the CLI gets a `device_code` and a short `user_code`, prints the verification URL, and polls the token endpoint while you approve on any browser. Its two weaknesses are inherent: a phished code approves an attacker's device, and the code has far less entropy than a token. RFC 8628 §5.1 recommends that "the server rate-limit user code attempts", which Hydra v26.2.0 does not do ([[07 - Device Authorization Flow]]). Chapter 05 D4 decides whether confirming a device needs a fresh login.

The capstone's Hydra settings (chapter 06) set `oauth2.device_authorization.user_code.entropy_preset: medium`. In the v26.2.0 source that preset means eight characters from `A` to `Z` (`userCodeEntropyPreset` in `driver/config/provider.go`; `high`, the default, is eight mixed-case letters and digits without ambiguous characters, and `low` is nine digits). RFC 8628 §6.1 suggests exactly this kind of code ("case-insensitive A-Z characters, with no digits") and says that "the user's input should be uppercased before a comparison". The run shows that Hydra does not do that for you: your device page must.

**Where the tokens live.** A refresh token on disk is a login. The run stores it in a file with mode `0600` as a stand-in; a real CLI uses the operating system's credential store (macOS Keychain, the Secret Service on Linux desktops, Windows Credential Manager), which [[Lab 17 - CLI Login with Device Flow and Loopback PKCE]] builds. Never accept tokens as command-line arguments or keep them in environment variables of long-running processes ([[15 - Threat Model - CLI Tools and CI Pipelines]] captured both leaks).

## Automation: credentials that are not a person's password

**CI with `private_key_jwt`** (chapter 04 D4 A, chapter 03 D7 A). `ci-deployer` holds an ES256 private key; Hydra holds the public key in the client's `jwks`. Each token request carries a fresh client assertion (`iss` and `sub` = the client ID, `aud`, `jti`, `iat`, `exp` a minute ahead). No shared secret exists, and rotating is adding a second key to the client before removing the first. Two Hydra behaviours matter here. Hydra requires the assertion's `aud` to be its token endpoint URL (`audienceMatchesTokenURLs` in `fosite/client_authentication.go`). RFC 10070 (November 2026) now says the audience "MUST use the issuer identifier ... as its sole value" ([[15 - API Keys and Service Credentials]], [[08 - Specification and RFC Index]]), so a client library that follows the new RFC fails against Hydra v26.2.0 until Hydra changes; the run captures the refusal. And every `jti` is remembered, so an assertion can be used once.

**In-cluster jobs with the JWT bearer grant** (chapter 04 D4 B, chapter 03 D7 C). A CronJob asks the kubelet for a projected ServiceAccount token with `audience` set to Hydra's token URL and exchanges it (RFC 7523) for a Hydra access token. Hydra's trust record pins one issuer, one exact subject (`system:serviceaccount:backup:backup-cron`), the scopes, and one public key copied from the cluster's JWKS. [[02 - Kubernetes ServiceAccount Tokens]] captured this against a real k3s cluster, including its two traps: Hydra never fetches the cluster's JWKS, so a cluster signing-key rotation needs a new trust record, and a pod that exchanges the same projected token twice gets `jti_known`. The run here uses a stand-in signer with the same claims, so it needs no cluster.

**Personal access tokens** (chapter 04 D8 B). If you build them, the middleware's `PATStore` shows the minimum: a recognisable prefix (`hlp_`), the SHA-256 stored instead of the token, an owner, scopes that are a subset of read access, an expiry capped at 90 days, and creation only through a route that requires an interactive person token. The full key design (key ID, checksum, verifier split) is in [[15 - API Keys and Service Credentials]]. The cost is that offboarding must revoke PATs separately: Hydra knows nothing about them.

## The absolute cap on CLI sessions

Hydra's refresh token lifetime restarts on every rotation ([[05 - Refresh Tokens and Rotation]]), so an active CLI never has to log in again. Chapter 04 D6 C proposed a cap you build: a job that revokes grants older than N days. Hydra's admin API supports that shape: `GET /admin/oauth2/auth/sessions/consent?subject=` lists a subject's grants with `consent_request_id` and `handled_at`, and `DELETE /admin/oauth2/auth/sessions/consent?consent_request_id=` revokes one grant and its tokens (`revokeOAuth2ConsentSessions` in `consent/handler.go`). The run shows two things about it: `handled_at` does not move when the CLI refreshes, so it measures the age of the login, not of the last refresh; and a grant whose consent Hydra marked as skipped is not in the list at all. The list query filters `consent_skip = FALSE` (`FindSubjectsGrantedConsentRequests` in `persistence/sql/persister_consent.go`), and Hydra skips consent for a public client with a loopback redirect when an earlier remembered consent already covers the requested scopes (`requestConsent` in `consent/strategy_default.go`). A cap job that only walks the list therefore leaves those logins running. Decision D2 below lists the ways around it.

## Seeing it: every caller against one API

`demos/10-capstone/10-own-tools/` contains the `authn` package with its unit tests, `main.go` (the scenario), `hydra.yml` (the capstone's hardened settings from chapter 06 plus 15-minute access tokens), `keto.yml` and chapter 03's Keto model. `run.sh` first runs the unit tests (no Ory needed), then starts Hydra and Keto and the program, which:

- registers `homelab-cli` (public; authorization code, refresh and device grants; redirect `http://127.0.0.1/callback`), `ci-deployer` (`private_key_jwt`, ES256 key generated per run) and `backup-cron` (public, JWT bearer grant), all with the audience `https://api.lab.sanskararora.in` and an `owner`; a trust record for the ServiceAccount `system:serviceaccount:backup:backup-cron`; and one Keto relationship (Asha operates the `backup_check` DAG);
- serves the API on port 24910 with the middleware in introspection mode, no cache, and the Keto checker;
- plays the CLI, the CI job, the CronJob and Asha's browser. Login and consent are accepted for Asha through Hydra's admin API, standing in for Kratos and the consent app, whose real wiring chapter 05 traced.

> [!warning] Toy code
> Hydra runs with `--dev` over plain HTTP, the CLI's loopback port comes from the demo's port range instead of the operating system, the token file stands in for a keychain, the PAT store is in memory, and the ServiceAccount tokens are signed by a key the program generates. The demo shows the joints between the callers, not production code.

Run it with `demos/10-capstone/10-own-tools/run.sh` (it needs `hydra` and `keto` from `demos/build-ory.sh`, or `ORY_BIN`, and Go 1.27). Output (Hydra and Keto built from the v26.2.0 tag, Go 1.27.4, captured 2026-12-03; two further runs differed only in `expires_in` reading 599 or 600 and 899 or 900, because tokens, codes and keys are random and never printed in full):

```text
run on 2026-12-03 with hydra v26.2.0 and keto v26.2.0, go1.27.4

== 0. Unit tests of the authn middleware (no Ory needed)
  --- PASS: TestIntrospectionContract
  --- PASS: TestIntrospectionFailsClosed
  --- PASS: TestIntrospectionCacheIsTheRevocationDelay
  --- PASS: TestPermissionCheck
  --- PASS: TestPATs
  --- PASS: TestJWTContract
  ok  	homelabtools/authn

== 1. homelabctl login: loopback redirect with PKCE (RFC 8252 7.3), client homelab-cli registered with http://127.0.0.1/callback
  listener on 127.0.0.1, port 24920: code received, state matched, tokens: access ory_at_... refresh ory_rt_... scope "openid offline_access homelab.read homelab.write"
  stored in $DEMO_TMP/homelabctl/credentials.json, mode -rw------- (a stand-in for the OS keychain)
  same login without code_challenge:         invalid_request: The request is missing a required parameter, includes an invalid parameter value, includes a parameter more than once, or is otherwise malformed. Clients must include a code_challenge when performing the authorize code flow, but it is missing.
  redirect_uri http://localhost:<port>/...:  invalid_request: The request is missing a required parameter, includes an invalid parameter value, includes a parameter more than once, or is otherwise malformed. The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls.
  redirect_uri http://127.0.0.1:<port>/other: invalid_request: The request is missing a required parameter, includes an invalid parameter value, includes a parameter more than once, or is otherwise malformed. The 'redirect_uri' parameter does not match any of the OAuth 2.0 Client's pre-registered redirect urls.

== 2. homelabctl login --device: device authorization grant (RFC 8628), user_code entropy_preset medium
  user_code: 8 upper-case letters A-Z, expires_in 600 s, interval 5 s, verification_uri http://auth.lab.sanskararora.in:24900/oauth2/device/verify
  Asha types the code in lower case:         device page: HTTP 400 invalid_request: The request is missing a required parameter, includes an invalid parameter value, includes a parameter more than once, or is otherwise malformed. The 'user_code' session could not be found or has expired or is otherwise malformed.
  Asha types it as shown:                    tokens: access ory_at_... scope "openid offline_access homelab.read"

== 3. Machine clients at Hydra
  ci-deployer, private_key_jwt, assertion aud = token endpoint URL:  access ory_at_... scope homelab.deploy expires_in 899, refresh token: false
  ci-deployer, assertion aud = issuer only (RFC 10070 style):      HTTP 401 invalid_client: Client authentication failed (e.g., unknown client, no client authentication included, or unsupported authentication method). Claim 'audience' from 'client_assertion' must match the authorization server's token endpoint 'http://auth.lab.sanskararora.in:24900/oauth2/token'.
  ci-deployer, the same client assertion sent twice:               HTTP 400 jti_known: The jti was already used. Claim 'jti' from 'client_assertion' MUST only be used once.
  backup-cron, JWT bearer grant with its ServiceAccount token:     access ory_at_... scope homelab.read expires_in 900
  the same ServiceAccount token exchanged again:                   HTTP 400 jti_known: The jti was already used.
  a token for another ServiceAccount in the namespace:             HTTP 400 invalid_grant: The provided authorization grant (e.g., authorization code, resource owner credentials) or refresh token is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client. No public JWK was registered for issuer 'https://kubernetes.default.svc.cluster.local' and subject 'system:serviceaccount:backup:restore-job', and public key is required to check signature of JWT in 'assertion' request parameter.
  backup-cron's token minted for the API's audience, not Hydra's:  HTTP 400 invalid_grant: The provided authorization grant (e.g., authorization code, resource owner credentials) or refresh token is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client. The JWT in 'assertion' request parameter MUST contain an 'aud' (audience) claim containing a value 'http://auth.lab.sanskararora.in:24900/oauth2/token' that identifies the authorization server as an intended audience.

== 4. Personal access tokens: created through the API with an interactive CLI token
  POST /v1/pats nightly-report, homelab.read, 720h  -> 201 hlp_****** (52 chars, shown once, stored as SHA-256)
  POST /v1/pats ttl 8760h                           -> 400 ttl must be at most 2160h
  POST /v1/pats scope homelab.write                 -> 400 PATs may carry homelab.read only
  POST /v1/pats authenticated with the PAT          -> 403 insufficient_scope token lacks homelab.write

== 5. One API, one middleware, every caller (opaque tokens, introspection without a cache, Keto for the DAG)
  CLI (loopback login)            GET  /v1/backups                  -> 200 person a5a5a5a5... via introspection
  CLI (loopback login)            POST /v1/dags/backup_check/runs   -> 200 person a5a5a5a5... via introspection
  CLI (loopback login)            POST /v1/deployments              -> 403 insufficient_scope token lacks homelab.deploy
  CLI (device login, read only)   POST /v1/dags/backup_check/runs   -> 403 insufficient_scope token lacks homelab.write
  ci-deployer                     POST /v1/deployments              -> 200 machine ci-deployer via introspection
  ci-deployer                     GET  /v1/backups                  -> 403 insufficient_scope token lacks homelab.read
  backup-cron                     GET  /v1/backups                  -> 200 machine system:s... via introspection
  backup-cron                     POST /v1/dags/backup_check/runs   -> 403 insufficient_scope token lacks homelab.write
  PAT nightly-report              GET  /v1/backups                  -> 200 pat a5a5a5a5... via pat
  PAT nightly-report              POST /v1/dags/backup_check/runs   -> 403 insufficient_scope token lacks homelab.write
  refresh token as bearer         GET  /v1/me                       -> 401 invalid_token token_use=refresh_token
  no token                        GET  /v1/me                       -> 401 (bare Bearer challenge)

== 6. An absolute cap for CLI grants (Hydra's refresh lifetime slides; the cap is a job you run)
  Asha's consent grants: 2, each with consent_request_id and handled_at
  after a refresh of the loopback login (new refresh token true): handled_at unchanged on 2 of 2 grants
  another loopback login, read-only scopes already remembered (Hydra marks it consent_skip): grants listed now 2
  a new loopback login with full scopes after the cutoff: grants listed 3, handled after the cutoff 1
  cap job (demo cap: grants handled before the cutoff; real cap: for example 30 days): revoked 2 grants by consent_request_id
  CLI refresh with the capped grant:         HTTP 400 invalid_grant: The provided authorization grant (e.g., authorization code, resource owner credentials) or refresh token is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client. The refresh token is malformed or not valid.
  CLI access token from the capped grant:    401 invalid_token inactive
  CLI login made after the cutoff:           200 person a5a5a5a5... via introspection
  the skipped-consent login, made before:    200 person a5a5a5a5... via introspection
  its refresh token:                         200, new access and refresh tokens
  PAT, which Hydra knows nothing about:      200 pat a5a5a5a5... via pat
  PAT store: revoke Asha's PATs -> 1 revoked; PAT now: 401 invalid_token unknown or revoked PAT
```

### Reading the output

- **Section 0, the middleware alone.** Six test functions cover the contract without Ory: a bare challenge without credentials, `400 invalid_request` for two `Authorization` headers or a Basic header, refresh tokens, empty audiences, unknown clients, inactive tokens, a machine on a person route, `insufficient_scope` with the `scope` attribute, a plain `403` for a Keto denial, `503` when introspection or Keto is down, the cache delaying revocation by exactly its TTL, PAT expiry and revocation, and for JWTs an ID token without `scp`, a missing `exp`, another issuer or audience, a forged signature, `alg: none`, and one JWKS refetch after a key rotation. They run in CI in a fraction of a second, which is where most regressions in this kind of code would be caught.
- **Section 1, the loopback login.** Hydra accepted port 24920 although the client registered `http://127.0.0.1/callback` without a port, as RFC 8252 §7.3 requires. The same login without a `code_challenge` was refused because chapter 06 sets `oauth2.pkce.enforced: true` (Hydra's default does not enforce PKCE, [[03 - Authorization Code Flow with PKCE]]). `localhost` and a different path were refused: only the port is free.
- **Section 2, the device grant.** The `medium` preset produced eight upper-case letters valid for 600 seconds. When Asha typed them in lower case, Hydra's device-accept call answered that the `user_code` session "could not be found": the comparison is exact, so the device page must upper-case input itself, as RFC 8628 §6.1 suggests.
- **Section 3, machine clients.** `ci-deployer` got a 15-minute token and no refresh token, which is right for client credentials. An assertion whose `aud` was Hydra's issuer, the form RFC 10070 now requires, was refused with `invalid_client`. Replaying an assertion and replaying a ServiceAccount token both failed with `jti_known` (RFC 7523 asks for `invalid_client` for a rejected client assertion, §3.2, and `invalid_grant` for a rejected grant, §3.1; [[11 - CLI and Automation Access]] already noted the difference). A token for another ServiceAccount in the same namespace found no trust record, and a ServiceAccount token minted for the API's audience instead of Hydra's was refused, so a token stolen from one consumer cannot be exchanged at another.
- **Section 4, PATs.** The PAT was shown once (52 characters, `hlp_` prefix). The service refused a one-year lifetime and write scope, and a PAT could not create another PAT. Here the scope check fired first; the route's `Kinds: [person]` rule would also have refused it.
- **Section 5, one middleware, every caller.** Each caller reached exactly its lane: the loopback CLI token read backups and triggered the DAG (Keto allowed Asha), but could not deploy; the device login, granted only `homelab.read`, could not trigger the DAG; `ci-deployer` could deploy and nothing else; `backup-cron` could read backups only; the PAT could read only. The refresh token was refused by `token_use`, and a request with no token got the bare challenge.
- **Section 6, the cap.** Refreshing did not change `handled_at`, so the age of a grant is the age of the login, which is what a cap should measure. The cap job revoked the two older grants by `consent_request_id`: the old refresh token failed with `invalid_grant` and its access token became inactive, while the login made after the cutoff kept working. But the read-only loopback login made before the cutoff never appeared in the list (still 2 grants after it), because Hydra skipped its consent, and it survived the cap with a working refresh token. The PAT survived too, until the PAT store revoked it: three stores, three revocations.

## How it looks in Ory

- **Hydra** issues every token here. The settings this chapter relies on: `oauth2.pkce.enforced: true` and `strategies.scope: exact` (chapter 06 base), `oauth2.device_authorization.user_code.entropy_preset` (and `ttl.device_user_code` for the code lifetime), `ttl.access_token`, `ttl.refresh_token`, `oauth2.grant.jwt.jti_optional`, `iat_optional` and `max_ttl` (default `720h`) for JWT bearer assertions, and `strategies.access_token` if you choose JWTs. Per client: `token_endpoint_auth_method`, `grant_types`, `scope`, `audience`, `redirect_uris`, `jwks` and `owner`. Trust records live at `/admin/trust/grants/jwt-bearer/issuers` on the admin port.
- **Hydra's admin API** is on the request path of every introspecting API and of the cap job. It has no authentication, so in the homelab each caller is a NetworkPolicy allow (chapter 06: namespaces labelled `identity.sanskararora.in/introspect: "true"`).
- **Keto** answers the middleware's permission hook through its read API (port 4466 in the cluster). Machine principals have no relationships, so they are denied any Keto-protected route unless you write relationships for them on purpose.
- **Kratos** does not appear in this chapter's request path: the login and consent steps the demo accepts through the admin API are, in the homelab, Kratos's browser flow behind Hydra's login challenge and your consent app ([[05 - Capstone Sequence Diagrams]], P1 and P4). The consent app is where device confirmations must show the client and scopes and where the skip decision of section 6 is made.
- **Not in open source:** an API key or PAT service (Ory Talos is alpha, [[15 - API Keys and Service Credentials]]), RFC 8693 token exchange, DPoP or mutual-TLS-bound tokens ([[00 - How These Threat Models Work]] baseline).

## In the homelab

Nothing here has been applied; the lab repository contains no API of your own yet.

- **Hostname and route.** `api.lab.sanskararora.in` fits Envoy Gateway's existing `*.lab.sanskararora.in` HTTPS listener and wildcard certificate (chapter 04, D7 A). A public API would arrive through the Cloudflare tunnel, which bypasses Envoy, so validation must be in the API (option A above) for that path anyway.
- **Network.** The API's namespace gets the label `identity.sanskararora.in/introspect: "true"` from chapter 06's `hydra-admin-named-callers` policy, plus an egress path to Keto's read port if Keto is deployed (chapter 03 D6). The cap job, if you build it, needs the same admin access and is therefore one more named caller.
- **In-cluster jobs.** A CronJob uses a projected ServiceAccount token volume with `audience: https://auth.lab.sanskararora.in/oauth2/token` (or your auth host's token URL) and a short `expirationSeconds`; the trust record needs MicroK8s's ServiceAccount issuer and public key, which only your cluster can show (read them with a kubeconfig you pass explicitly, never the default context). The existing Airflow automation keeps using Airflow's own API credentials until [[09 - Grafana and Airflow via OIDC]] gives it something better: this chapter covers APIs you write, not Grafana's or Airflow's.
- **CI.** The `my_site` workflows authenticate to `hooks.sanskararora.in` with a Cloudflare Access service token and Flux's HMAC today. Moving them to `ci-deployer` (key in the repository's secrets) or to the JWT bearer grant with GitHub's OIDC token is chapter 04 D4, and only matters once there is an API of yours to deploy to.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Every request returns `503` after a Hydra restart or upgrade | Introspection unreachable (NetworkPolicy, Hydra down); the middleware fails closed as designed. Check reachability from the API's namespace |
| A revoked token keeps working for a while | JWT access tokens, or an introspection cache; the delay equals `ttl.access_token` or `CacheTTL` |
| The CLI's loopback login fails with "redirect_uri does not match" | The CLI used `localhost` or another path; only the port may differ from the registration |
| Device login says the code was not found although it was typed correctly | Lower case, or spaces and dashes the page did not strip; normalise input before calling Hydra |
| A CI token request fails with `invalid_client` mentioning the token endpoint | The client library sets the assertion `aud` to the issuer (RFC 10070); Hydra v26.2.0 wants the token endpoint URL |
| A CronJob's exchange fails with `jti_known` every other run | The pod exchanges the same projected token twice; cache the Hydra token or request a fresh ServiceAccount token |
| All in-cluster exchanges fail after a cluster upgrade | The ServiceAccount signing key changed; the trust record still holds the old public key |
| An offboarded person's automation still works | PATs live outside Hydra; revoke them by owner |
| A CLI login older than the cap still refreshes | Its grant was a skipped consent and is not in the consent-session list (section 6) |
| A new client's valid tokens get `401 client ... not accepted` | It is not in the API's `Clients` map; add it with its kind, deliberately |

## Debugging

- **Run the unit tests first.** `go test ./authn` isolates the middleware from Hydra and Keto; if it passes and a real request fails, the difference is in the token or the network.
- **Introspect what the API received.** From a pod allowed to reach Hydra's admin port: `curl -s -d token=<token> http://hydra-admin.identity:4445/admin/oauth2/introspect`. Read `active`, `token_use`, `client_id`, `aud`, `scope`.
- **Read the client, not the token.** `GET /admin/clients/<id>` shows `grant_types`, `scope`, `audience`, `redirect_uris` and `token_endpoint_auth_method`; most CLI and CI failures are registration mismatches. `GET /admin/trust/grants/jwt-bearer/issuers` lists trust records with their subjects and expiry.
- **Decode an assertion locally.** For `private_key_jwt` and JWT bearer failures, base64url-decode the assertion's payload and compare `aud`, `iss`, `sub`, `exp`, `jti` with Hydra's error text, which names the expected audience.
- **List a person's grants.** `GET /admin/oauth2/auth/sessions/consent?subject=<identity id>` shows what a cap or offboarding job will see, and therefore what it will miss.

## When to use which credential

| Situation | Credential | Why |
|---|---|---|
| You at a laptop | CLI loopback login with PKCE | Same browser, same machine, no code to phish |
| You over SSH or in a container | CLI device login | No browser on that machine |
| A script that acts as you, on your machine | A narrow PAT (if built) or the CLI's own refresh token | A PAT has its own scope and expiry; a shared refresh token breaks on rotation ([[11 - CLI and Automation Access]]) |
| A job in the cluster | ServiceAccount token exchanged with the JWT bearer grant | No stored secret at all |
| A CI job outside the cluster | `private_key_jwt`, or the JWT bearer grant with the CI platform's OIDC token | No shared secret; or no stored key |
| Another service calling for a person | Forward the person's token with both audiences, or a machine token plus user context | Hydra has no token exchange ([[06 - Internal Microservices and Service-to-Service Auth]]) |

## Decisions for you

The decisions that shape this chapter were opened earlier, and none has been made for you: chapter 04 D2 (opaque or JWT), D3 (where tokens are validated: this middleware, Oathkeeper or Envoy), D4 (machine authentication), D5 (CLI login), D6 (lifetimes and absolute cap) and D8 (PATs); chapter 03 D7 (client policy); chapter 05 D4 (fresh authentication for device confirmation); chapter 02 D6 (internal calls). The run gives them new evidence: the middleware supports every option of chapter 04 D2 and D3 A, D4 A and B both worked, the device grant needs input normalisation whichever way D5 goes, and D6 C has a gap (D2 below). The decisions this chapter adds:

### D1. Where the CLI keeps its tokens

Depends on: chapter 04 D5 (whether `homelabctl` exists at all).

| Option | Pros | Cons |
|---|---|---|
| A. The operating system's credential store ([[Lab 17 - CLI Login with Device Flow and Loopback PKCE]]) | Encrypted at rest, unlocked with your login; other users cannot read it | Per-platform code; headless Linux servers often have no Secret Service, so a fallback is still needed |
| B. A file with mode `0600` in your config directory (the run) | Works everywhere, simple | Any process running as you, and any backup of your home directory, has a working login |
| C. Keychain where available, refuse elsewhere and use the device grant each time | No token ever on an unprotected disk | A device login on every SSH session |

### D2. How the absolute cap on CLI sessions is enforced

Refines chapter 04 D6 C with section 6's finding. Depends on: chapter 05 D3 (whether the consent app skips remembered consent).

| Option | Pros | Cons |
|---|---|---|
| A. List-based job, and the consent app never remembers consent for `homelab-cli` (so Hydra never skips it) | Every CLI login is in the list; the job revokes exactly the old ones by `consent_request_id` | One consent click per CLI login; relies on the consent app's behaviour staying that way |
| B. List-based job that, when it finds any expired grant for `homelab-cli`, revokes all of that client's grants for the subject (`subject` + `client`) | Catches skipped grants too | Also ends logins younger than the cap: one forced re-login per cap period |
| C. No job: a short `ttl.refresh_token` (chapter 04 D6 B) | Hydra enforces it; nothing to run | The sliding lifetime means an active CLI still never expires; this bounds idle time, not total age |
| D. Combine A or B with C | Bounds both idle time and total age | Two settings to reason about |

### D3. Where the inventory of machine credentials lives

Closes: "DECIDE where the machine-credential inventory lives (owner, expiry, review date)" ([[13 - Threat Model - API Keys and Service Accounts]]), which chapter 03 D7 named but gave no options for.

| Option | Pros | Cons |
|---|---|---|
| A. Hydra itself: each client's `owner` field and each trust record's `expires_at`, read with the admin API | No second source of truth; the run set `owner` on every client | No review date or purpose field; reading it needs admin access |
| B. A file in the lab repository listing every client, trust record and PAT owner, with purpose, expiry and review date, checked against Hydra by `audit.py` in CI | Reviewable history in Git; drift becomes a failing check | A file to keep in step; CI must be able to reach Hydra's admin API or run the check at deploy time |
| C. The planned key vault (lab `todo.md`) | Central rotation and audit for keys and secrets | Does not exist yet; Hydra clients and trust records are not secrets it would manage |

### Summary list

- [ ] Chapter 04 D2, D3, D4, D5, D6, D8; chapter 03 D7; chapter 05 D4; chapter 02 D6 (open, now with this chapter's evidence).
- [ ] D1: CLI token storage (A keychain, B `0600` file, C keychain or device login).
- [ ] D2: absolute cap (A list-based with no remembered consent, B revoke all of the client's grants, C short refresh lifetime, D both).
- [ ] D3: machine-credential inventory (A Hydra fields, B file in Git checked in CI, C key vault).

## Key takeaways

- Write the token check once, as middleware, and wrap every handler: present, valid access token, audience, scope, kind of caller, then the person's permission.
- Fail closed when Hydra or Keto cannot be asked; an introspection cache, like a JWT lifetime, is a revocation delay you choose.
- A CLI is a public client: loopback with PKCE where a browser exists (any port, exact host and path), the device grant elsewhere, tokens in the OS credential store.
- Hydra compares device codes exactly; your device page upper-cases and strips what the user types, and rate-limits attempts, because Hydra does neither.
- Machines get credentials of their own: `private_key_jwt` (Hydra wants the token endpoint URL as `aud`, unlike RFC 10070) or a ServiceAccount token exchanged with the JWT bearer grant (exact subject, single use).
- PATs, Hydra grants and Kratos sessions are three separate stores; offboarding and caps must reach each one.
- A cap job built on Hydra's consent-session list misses grants whose consent Hydra skipped.

## Common misconceptions

- **"The API gateway validates tokens, so the API does not need to."** Anything that reaches the API another way bypasses the gateway, and only the API knows the route's scope, caller kind and object.
- **"Introspection is always immediate revocation."** Not once you cache it; the cache TTL is the delay.
- **"A loopback redirect means any URL on my machine."** Only the port is free; host and path must match the registration exactly.
- **"Device codes are case-insensitive."** RFC 8628 suggests treating them so; Hydra v26.2.0 does not.
- **"A machine token is just a token without a person."** The API must know it is a machine and route it accordingly; Keto has no relationships for it.
- **"Revoking old grants enforces a maximum session age."** Only for grants your job can see; skipped-consent grants are not listed.

## Self-check questions

1. Why does the middleware map `client_id` to a kind instead of looking at `sub`?
2. What does `CacheTTL` trade, and which unit test shows it?
3. Why did Hydra accept port 24920 but refuse `http://localhost:24920/callback`?
4. What must the device page do with the user code before calling Hydra, and which RFC section suggests it?
5. Why did the RFC 10070-style assertion fail, and what would you tell a teammate whose CI library just updated?
6. Which CLI login survived the cap job in section 6, and why?

> [!success]- Answers
> 1. `sub` is a string anyone can shape: a machine's `sub` is its client ID or ServiceAccount name, and a person's identifier could look like either. The client registration is a fact you control, so the kind comes from it (or from the credential type, for PATs).
> 2. It trades revocation delay for fewer calls to Hydra's admin port. `TestIntrospectionCacheIsTheRevocationDelay` shows one introspection call for two requests, and a second call only after the TTL; in between, a revoked token would still be accepted.
> 3. RFC 8252 §7.3 requires the server to allow any port for loopback IP redirects, and Hydra ignores the port when the requested host is a loopback IP equal to the registered host with the same path. `localhost` is a different host from `127.0.0.1` in that comparison, and RFC 8252 §8.3 calls it NOT RECOMMENDED.
> 4. Upper-case it and strip punctuation it added for readability; RFC 8628 §6.1 says "the user's input should be uppercased before a comparison". It should also rate-limit attempts (§5.1), which Hydra does not.
> 5. Hydra v26.2.0 requires the assertion's `aud` to contain its token endpoint URL; RFC 10070 requires the issuer as the sole value. Pin the library's audience to the token endpoint URL (or keep the old behaviour) until Hydra changes, and test it in CI.
> 6. The read-only loopback login made before the cutoff. Hydra skipped its consent because an earlier remembered consent covered the scopes, and the consent-session list excludes skipped flows, so the job never saw it.

## Exercises

1. Switch the demo's API to the `JWT` verifier with Hydra's `strategies.access_token: jwt` and rerun section 5. Then revoke the CLI's token and call the API again. What changes?
2. Turn on `CacheTTL: 30 * time.Second` in `newAPI`, revoke a token, and measure how long the API keeps accepting it.
3. Implement option B of D2 in the demo's cap job and show that the skipped-consent login is revoked too. What else is revoked?
4. Make the device step normalise input (upper-case, strip spaces and dashes) and add a per-IP attempt counter. Show that a lower-case code now works and that the sixth wrong code in a minute is refused.
5. Replace the stand-in ServiceAccount signer with a real token from the k3s setup in [[02 - Kubernetes ServiceAccount Tokens]], and register that cluster's key as the trust record.

## What changed in your mental model?

Before: securing your own API means "validate the JWT", and automation means "an API key". After: every handler sits behind one middleware that checks token kind, audience, scope and caller kind before asking Keto about the person; people log in from terminals with the same OAuth flows as browsers; scripts, cluster jobs and CI each get their own short-lived or single-use credential from Hydra; and the parts Hydra does not do (device-code normalisation, PATs, an absolute session cap) are code you own and test, with a run that showed where the obvious version of the cap leaks.

## Can you explain this to a teammate?

A teammate wants to protect a new homelab API "with an `X-API-Key` header and the admin password for scripts". Using sections 3 to 5 of the run, explain in two minutes how each caller (you at a terminal, a CronJob, CI, a nightly script) gets its own credential instead, what the middleware checks on every request, and what offboarding has to revoke.

## Red-team this design

> The homelab API trusts any Hydra access token whose introspection says `active: true`, and caches results for an hour to spare Hydra. The CLI asks for the password in the terminal when no browser is found and stores tokens in `~/.homelabctl` with mode `0644`. The device page passes the typed code straight to Hydra. CI uses `client_secret_post` with the secret in a repository variable. In-cluster jobs mount the old Secret-based ServiceAccount tokens. A nightly job revokes consent grants older than 30 days by listing them; "that is our maximum session".

What can go wrong?

> [!success]- Discussion
> - **Only `active` checked:** refresh tokens and every other client's tokens for the same person (Grafana's, with an empty audience) are accepted.
> - **One-hour cache:** a revoked or offboarded person keeps access for up to an hour, longer than any JWT lifetime chapter 04 proposed.
> - **Password in the terminal:** RFC 9700 §2.4 says the resource owner password credentials grant "MUST NOT be used", partly because it trains users "to enter their credentials in places other than the authorization server". Use the device grant.
> - **`0644` token file:** every user on the machine can read a working login.
> - **Raw device codes:** lower-case entries fail (section 2), so people retry, and without a rate limit Mallory can guess.
> - **Shared CI secret:** replayable from anywhere it leaks; Hydra's secret rotation has no overlap. Use `private_key_jwt` or the JWT bearer grant.
> - **Secret-based ServiceAccount tokens:** never expire and are not bound to a pod; use projected tokens with Hydra's token URL as the audience.
> - **List-based cap:** misses grants whose consent was skipped (section 6); pair it with no remembered consent for the CLI, or revoke per client.

## Common interview and system-design question

*"You are adding authentication to a set of internal APIs that are called by engineers' CLIs, cron jobs and CI. What do you build?"* A strong answer starts with a shared middleware that validates every request in a fixed order (token present, valid access token with the right token type, audience, scope, caller kind, then an object-level permission check in a policy service) and fails closed. It gives each caller its own credential: OAuth for the CLI as a public client with loopback redirects and PKCE or the device grant, tokens in the OS keychain; workload identity for jobs (platform-issued tokens exchanged at the authorization server, or private-key client authentication), never shared secrets; and narrowly scoped, hashed, expiring personal tokens only if needed. Strong candidates discuss the revocation delay of JWTs and caches, refresh-token rotation versus an absolute session cap, device-code phishing and normalisation, key rotation for trust records, and that offboarding has to reach every credential store.

## What to build next

Do [[Lab 17 - CLI Login with Device Flow and Loopback PKCE]] to give `homelabctl` a real keychain, then exercise 3 to close the cap gap. [[11 - Capstone Security Review and Threat Model]] then puts this chapter's callers, together with everything from chapters 01 to 09, into one threat model.

**Next:** [[11 - Capstone Security Review and Threat Model]]
