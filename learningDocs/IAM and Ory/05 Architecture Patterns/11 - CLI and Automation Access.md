#iam-ory #patterns #hydra

# CLI and automation access

> [!abstract] What you will learn
> - The three kinds of non-browser caller an API ends up with: a person at a terminal, a script running on that person's behalf, and a pipeline or job acting as itself, and why each needs a different credential.
> - The architecture: a command-line tool (CLI) that logs in through Hydra with the device authorization grant or a loopback redirect with PKCE (Proof Key for Code Exchange), a personal access token (PAT) service you build because open-source Ory has none, and CI (continuous integration) jobs that exchange their platform's signed token at Hydra with the JWT (JSON Web Token) bearer grant instead of holding a stored secret.
> - Where each decision lives: who the caller is (Hydra, the PAT store, the CI platform), whether it is a person or a workload (the API, from the client ID), and what it may do (the API, from scopes and principal kind).
> - The decisions that are yours, with options: device grant or loopback for the CLI, whether to offer PATs at all and how, and where CI tokens are validated.
> - A captured run against Hydra v26.2.0 in which one API accepts all three credentials, refuses each outside its lane, and shows that revoking a person's OAuth grants leaves their PATs working until the PAT service revokes them too.
> - Failure modes, an implementation checklist and a security review checklist.

## The problem

Browsers are not the only clients. Sooner or later the same API is called by:

1. **Asha at her terminal**, running `examplectl reports list`. She is a person; she can open a browser or read a code off the screen. Her CLI is a *public client*: it runs on her laptop and cannot keep a secret ([[07 - OAuth for Native Apps and CLIs]]).
2. **A script that runs as Asha**, for example a nightly cron job that pulls a report. Nobody is there to log in. Teams reach for a long-lived token that the person creates once: a personal access token, as GitHub and GitLab offer.
3. **A pipeline acting as itself**, for example the CI job that deploys `acme/infra` to production. It is not a person. Storing a deploy secret in the CI system is the habit this pattern removes: CI platforms now issue each job a short-lived signed token that your side can trust instead ([[03 - CI and CD Workload Identity Federation]]).

The tempting shortcut is one long-lived API key for everything. It cannot tell a person from a pipeline, survives the person's departure, and lands in shell history, environment variables and job logs ([[15 - Threat Model - CLI Tools and CI Pipelines]]). This pattern gives each caller its own credential, short-lived where possible, and makes the API decide on the principal behind it.

## Architecture

```mermaid
flowchart LR
    subgraph Laptop["Asha's laptop (untrusted device)"]
        CLI["examplectl: public client, tokens in the OS keychain"]
        CRON["cron job with a PAT"]
    end
    subgraph Phone["Any browser Asha uses"]
        BR["Verification page or system browser"]
    end
    subgraph CIP["CI platform (third party)"]
        JOB["Deploy job"]
        CIISS["CI token issuer, e.g. token.actions.githubusercontent.com"]
    end
    subgraph Id["Identity zone"]
        H["Hydra public: device, token endpoints"]
        HA["Hydra admin: introspection, trust, revocation (internal)"]
        UI["Login, consent and device pages backed by Kratos"]
    end
    subgraph AppZone["Application zone"]
        API["API api.example.com: principal, scopes, decisions"]
        PATS[("PAT store: SHA-256 of each token, owner, scopes, expiry")]
    end
    CLI -->|"device authorization or loopback PKCE"| H
    BR --> H
    H --> UI
    CIISS -.->|"signs a per-job token"| JOB
    JOB -->|"JWT bearer grant"| H
    CLI -->|"Hydra access token"| API
    CRON -->|"PAT"| API
    JOB -->|"Hydra access token"| API
    API -->|"introspect"| HA
    API --> PATS
```

Hydra is the only token issuer for interactive and CI callers. The PAT service sits next to the API because neither Kratos nor Hydra issues long-lived personal tokens in the open-source release ([[15 - API Keys and Service Credentials]]: Kratos "does not issue API keys"; Ory Talos, Ory's API key service, is alpha).

### Decision 1: how the CLI logs a person in

| Option | How | Pros | Cons |
|---|---|---|---|
| A. Loopback redirect with PKCE | The CLI listens on `127.0.0.1` on a random port, opens the system browser at Hydra's authorization endpoint, receives the code on the loopback port (RFC 8252 §7.3) | The login happens in the same browser on the same machine; no code to phish; Hydra accepts any loopback port for a registered `http://127.0.0.1/...` redirect ([[07 - OAuth for Native Apps and CLIs]]) | Needs a browser on the machine running the CLI; fails over SSH and in containers |
| B. Device authorization grant | The CLI asks for a device code, shows a short user code and a URL, and polls the token endpoint while Asha approves on any browser (RFC 8628) | Works on headless machines, over SSH, in containers | Remote phishing with a code the attacker started, and session spying, both inherent ([[07 - Device Authorization Flow]]); Hydra v26.2.0 has no `slow_down`, no rate limit on code entry, and case-sensitive default codes |
| C. Both, A by default | `gh auth login` style: try the browser, fall back to device codes with a flag | Best experience on laptops, still works headless | Two flows to test and secure |

Option C is the common choice. Either way, the CLI is a public client (`token_endpoint_auth_method: none`), asks for `offline_access` to get a refresh token, and stores tokens in the operating system's credential store, not in a dotfile ([[Lab 17 - CLI Login with Device Flow and Loopback PKCE]]).

### Decision 2: personal access tokens

| Option | How | Pros | Cons |
|---|---|---|---|
| A. No PATs: scripts use the CLI's refresh token | The cron job runs `examplectl` with the stored refresh token | Nothing new to build; revoking Asha's grants ends it | Refresh tokens rotate and a reuse revokes the whole family in Hydra ([[05 - Refresh Tokens and Rotation]]), so two processes sharing one stored token break each other; the script carries all of the CLI's scopes |
| B. Your own PAT service (this demo) | Asha, logged in interactively, creates a named token with chosen scopes and expiry; the API stores only its SHA-256 and checks it on each request | Narrow scopes, per-token revocation, `last_used`, a name for each automation | You build and secure it; offboarding must revoke PATs explicitly (section 5 of the run); a PAT is a bearer secret on someone's disk |
| C. A Hydra client per automation | Asha (or an admin console) creates a confidential client owned by her, with `client_credentials` and narrow scopes | Short-lived access tokens; standard OAuth on the wire; Hydra's revocation and introspection | The token's `sub` is the client, not Asha, so ownership must be tracked outside Hydra; client secrets are long-lived too; creating clients needs the unauthenticated admin API behind your own service |
| D. Ory Talos | Ory's API key service: issue, verify, derive short-lived tokens, revoke | Purpose-built | Alpha; check its status before depending on it ([[15 - API Keys and Service Credentials]]) |

Whatever you choose, a PAT is created only after an interactive login, never with another PAT, carries a subset of what its owner may do, and has an expiry. Use the key design from [[15 - API Keys and Service Credentials]]: a prefix that secret scanners can recognise, a checksum, a key ID and verifier split, SHA-256 at rest. The demo's PAT keeps only the prefix and the hash, for brevity.

### Decision 3: where CI tokens are validated

| Option | How | Pros | Cons |
|---|---|---|---|
| A. Directly at the API | The API fetches the CI issuer's JWKS (JSON Web Key Set) and checks `iss`, `aud`, time claims, then a policy on immutable claims (`repository_id`, `environment`, `ref`, `event_name`) | Richest conditions; no extra hop | Every API that accepts CI calls implements the policy |
| B. Exchange at Hydra (this demo) | A trust relationship (issuer, exact subject, scopes, one JWK); the job exchanges its token with the JWT bearer grant (RFC 7523) and calls APIs with a Hydra token | One place to manage trust; APIs see the same token format as for people; revocation and introspection | Hydra matches issuer plus exact `sub` only and stores a static JWK, so it must be kept in step with the CI platform's published keys ([[03 - CI and CD Workload Identity Federation]]); a loose `allow_any_subject` hands tokens to pull requests and other repositories ([[15 - Threat Model - CLI Tools and CI Pipelines]]) |
| C. A stored secret in the CI system | A client secret or API key in the CI platform's secret store | Works everywhere | The secret outlives the job, is readable by anyone who can change the workflow, and leaks into logs |

For jobs running inside your own Kubernetes cluster, the same choice applies with the cluster's ServiceAccount token issuer in place of the CI platform ([[02 - Kubernetes ServiceAccount Tokens]], [[Lab 18 - Workload Identity]]).

## Actors and trust boundaries

| Actor | Role | Trusted for | Not trusted for |
|---|---|---|---|
| Asha | A person with a Kratos identity | Approving her own CLI's login; creating PATs within her own permissions | Approving a code someone else sent her (remote phishing) |
| `examplectl` | Public client on Asha's laptop | Delivering the code or polling; storing tokens in the keychain | Keeping a client secret; it has none |
| Cron job | Holds one PAT | Calling the API within the PAT's scopes | Anything the PAT does not allow; creating PATs |
| CI platform and its token issuer | Signs a token per job | The claims it asserts about the job (repository, ref, environment, event) | Deciding which repository may deploy: its issuer is shared by every repository on the platform |
| Hydra | Issues tokens for people (device grant, loopback) and workloads (JWT bearer) | Token validity, client identity, scopes it granted | Knowing what a scope allows in your API |
| PAT service | Issues and checks PATs | The owner and scopes of each PAT | Knowing that the owner has left: it must be told (section 5) |
| API | Maps every credential to a principal and decides | Its own authorization decisions | Accepting a token without asking who issued it and to which client |
| Mallory | Phishes device codes, reads job logs, opens pull requests | Nothing | |

Four trust boundaries matter ([[11 - Trust Boundaries and Threat Modeling Basics]]):

1. **Laptop to identity zone.** Device codes, loopback redirects and refresh tokens cross here. A user code is the only link between the approval and the device that receives the tokens.
2. **CI platform to Hydra.** A third party's signature becomes your access token. The trust record is the whole policy: which issuer, which exact subject, which scopes, which key.
3. **Callers to the API.** Three credential formats arrive on the same `Authorization` header. The API must route each to its own validator and never let one kind stand in for another.
4. **API to Hydra admin and to the PAT store.** Introspection and the PAT table are where "is this credential alive" is answered. Hydra's admin API is unauthenticated, introspection included, so only the API's network may reach it ([[06 - Hydra Tokens - Opaque, JWT, Introspection and Revocation]]).

## Request flow

### Asha logs the CLI in with a device code

```mermaid
sequenceDiagram
    participant C as examplectl
    participant H as Hydra
    participant B as Asha's browser
    participant U as Login UI (Kratos)
    participant A as API
    C->>H: POST /oauth2/device/auth client_id=examplectl scope=... offline_access
    H-->>C: device_code, user_code, verification_uri, expires_in, interval
    Note over C: prints the URL and the code, starts polling
    C->>H: POST /oauth2/token grant_type=device_code
    H-->>C: 400 authorization_pending
    B->>H: GET /oauth2/device/verify?user_code=...
    H-->>B: 302 to device page, then login, then consent
    B->>U: sign in with Kratos (password, passkey, second factor)
    U->>H: accept login (subject = Kratos identity ID), accept consent
    C->>H: POST /oauth2/token grant_type=device_code
    H-->>C: access_token, refresh_token
    C->>A: GET /reports (Bearer ory_at_...)
    A->>H: POST /admin/oauth2/introspect
    H-->>A: active, sub, client_id=examplectl, scope
    A-->>C: 200
```

### The deploy job exchanges its CI token

```mermaid
sequenceDiagram
    participant J as CI job
    participant I as CI token issuer
    participant H as Hydra
    participant A as API
    J->>I: request an ID token with audience = Hydra's token URL
    I-->>J: JWT: iss, sub repo:acme/infra:environment:production, aud, exp, jti
    J->>H: POST /oauth2/token grant_type=jwt-bearer, client_id=infra-ci, assertion=JWT
    Note over H: trust record for (iss, sub) found, signature checked with its JWK, jti remembered
    H-->>J: access_token (scope deploy)
    J->>A: POST /deploy (Bearer ory_at_...)
    A->>H: introspect
    H-->>A: active, sub repo:acme/infra:environment:production, client_id=infra-ci
    A-->>J: 200 deploying
```

### What the API does on every request

1. Read the bearer token. Route by format: the PAT prefix goes to the PAT store; Hydra's `ory_at_` prefix goes to introspection; anything else is `401`.
2. For a PAT: look up the SHA-256, check expiry, record `last_used`. The principal is a person (the owner) with the PAT's scopes.
3. For a Hydra token: introspect. Inactive is `401`. Decide the principal's kind from `client_id`: `examplectl` means a person through the CLI, `infra-ci` means a workload. A client the API does not expect is `401`.
4. Authorize: the scope the route needs, and the kind of principal the route allows (deploys are for workloads; PAT management is for people logged in interactively).

## Where each decision lives

| Decision | Person via CLI | Person via PAT | CI workload |
|---|---|---|---|
| Who is the caller (authentication) | Kratos, behind Hydra's login challenge | The PAT store (owner recorded at creation) | The CI platform's signature, checked by Hydra against its trust record |
| Which credential | Hydra access and refresh tokens | The PAT | The CI token, exchanged for a Hydra access token |
| How long it lives | Access token 15 minutes in the demo, refresh token sliding ([[05 - Client Credentials, Refresh Tokens and Other Grants]]) | Until expiry (at most 90 days in the demo) or revocation | CI token minutes; Hydra token 15 minutes, no refresh |
| Person or workload | API, from `client_id` | API, from the credential type | API, from `client_id` |
| What it may do (authorization) | API: scopes granted at consent, routes for people | API: the PAT's scopes, a subset of the owner's | API: scopes from the trust record, routes for workloads |
| How it ends | Revoke Hydra consent sessions for the subject | Revoke in the PAT store | Expires; delete the trust record to stop new exchanges |

> [!info] Standard versus implementation
> The device grant is RFC 8628, loopback redirects are RFC 8252 §7.3, the JWT bearer grant is RFC 7523, and introspection is RFC 7662. PATs have no standard: their format, storage and lifecycle are your design (GitHub's published token format is the usual model). Hydra's trust records ("issuer plus subject plus one key") and its device-flow behaviours are Hydra's own choices within those standards.

## Storage

| Store | Contents | Value to an attacker | Protection |
|---|---|---|---|
| OS keychain on Asha's laptop | CLI access and refresh tokens | Asha's API access until revoked; refresh tokens renew it | Keychain, not a file; never in shell history or environment variables ([[15 - Threat Model - CLI Tools and CI Pipelines]]) |
| Cron host | One PAT | The PAT's scopes until expiry | Narrow scopes, short expiry, a secret store on that host, secret scanning on repositories |
| PAT store | SHA-256 of each PAT, owner, name, scopes, expiry, `last_used` | Low: hashes of high-entropy tokens cannot be reversed | Normal database controls; the table is the revocation list |
| Hydra database | Clients, trust records (issuer, subject, scopes, public JWK), token signatures, `jti` records | Writing a trust record mints workload tokens | Admin API internal only ([[10 - Hydra Configuration, Database and Deployment]]) |
| CI job logs | Whatever the job prints | Tokens printed by `set -x` or debug output | Mask tokens; short lifetimes make leaked ones expire quickly |

## Verifying the pattern

The verification program (`demos/05-patterns/11-cli-automation/main.go`, Go 1.27.4, standard library only) runs against Hydra v26.2.0 (public 23510, admin 23511) and contains:

- a login, consent and device page (port 23512) with two users, standing in for pages backed by Kratos ([[09 - Hydra and Kratos Together]] shows the real wiring);
- the API (port 23513) with its PAT service, implementing the four steps above;
- a stand-in CI issuer that signs GitHub-Actions-shaped tokens with an in-process RSA key (Hydra's trust record holds the matching public JWK, so no issuer endpoint is needed);
- scripted callers: `examplectl` with a device flow, Asha's browser approving the code, a cron job with a PAT, and a CI job.

Hydra has two clients: `examplectl` (public, grants `device_code` and `refresh_token`, scopes `openid offline_access reports:read pats:manage`) and `infra-ci` (public, grant `jwt-bearer`, scope `deploy`).

> [!warning] Toy code
> The login page checks passwords from a map, the PAT store is in memory, the PAT omits a key ID and checksum, and Hydra runs with `--dev`. The program shows the joints between the three credential kinds, not production code.

Run it with `demos/05-patterns/11-cli-automation/run.sh`. Captured on 2026-11-29 with Hydra v26.2.0 and Go 1.27.4:

```text
run on 2026-11-29 with hydra built from the v26.2.0 tag, go1.27.4
== 1. examplectl login: device authorization grant (RFC 8628)
  asking for scope deploy as well: invalid_scope (The requested scope is invalid, unknown, or malformed)
  CLI prints: open http://127.0.0.1:23510/oauth2/device/verify and enter GKjN6bqy (expires_in=600, interval=5)
  poll before approval: authorization_pending
  Asha's phone: consent screen showed client=examplectl scopes=openid,offline_access,reports:read,pats:manage; final page: DONE you can go back to your terminal
  poll after approval: access_token=ory_at_3XQEQ... refresh_token=ory_rt_pvxuq... scope="openid offline_access reports:read pats:manage" expires_in=899

== 2. examplectl calls the API with its Hydra token
  GET  /reports -> 200 reports for human asha via hydra token, client examplectl
  POST /deploy  -> 403 human asha via hydra token, client examplectl lacks deploy or is not a workload
  refresh: new access_token=ory_at_f05IU... new refresh_token=ory_rt_NXPnB... (rotated: true)

== 3. Personal access tokens: created with the interactive login, used by a cron job
  POST /pats scopes=[deploy]       -> 403 scope deploy is not available to PATs
  POST /pats ttl=8760h             -> 400 ttl must be at most 2160h
  POST /pats cron-report 720h      -> token exm_pat_****** (shown once, 40 chars), stored as SHA-256 only
  GET  /reports with the PAT       -> 200 reports for human asha via pat cron-report
  POST /pats with the PAT          -> 403 human asha via pat cron-report lacks pats:manage or is not a human
  POST /deploy with the PAT        -> 403 human asha via pat cron-report lacks deploy or is not a workload
  GET  /reports with a typo'd PAT  -> 401 unknown or revoked PAT

== 4. CI: a workflow token exchanged at Hydra (RFC 7523 JWT bearer grant)
  trust relationship: HTTP 201 issuer=http://127.0.0.1:23514 subject=repo:acme/infra:environment:production scope=[deploy]
  deploy job on main (sub repo:acme/infra:environment:production): access_token=ory_at_7c8li... scope=deploy expires_in=900
  POST /deploy  -> 200 deploying for workload repo:acme/infra:environment:production via hydra token, client infra-ci
  GET  /reports -> 403 workload repo:acme/infra:environment:production via hydra token, client infra-ci lacks reports:read
  pull request job (sub repo:acme/infra:pull_request): invalid_grant (The provided authorization grant (e.g., authorization code, resource owner credentials) or refresh token is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client. No public JWK was registered for issuer 'http://127.0.0.1:23514' and subject 'repo:acme/infra:pull_request')
  the same workflow token replayed: error=jti_known (The jti was already used.)

== 5. Offboarding Asha: what revoking her OAuth grants does and does not end
  Hydra: DELETE /admin/oauth2/auth/sessions/consent?subject=<asha>&all=true -> HTTP 204
  examplectl access token, GET /reports -> 401 Hydra says inactive
  examplectl refresh -> invalid_grant
  cron job's PAT, GET /reports         -> 200 reports for human asha via pat cron-report
  PAT service: DELETE /admin/pats?owner=<asha> -> revoked 1 PATs
  cron job's PAT, GET /reports         -> 401 unknown or revoked PAT
  CI token (not Asha's), POST /deploy  -> 200 deploying for workload repo:acme/infra:environment:production via hydra token, client infra-ci
  PAT records left: 0
```

### Reading the output

- **Section 1, the client limits the scopes.** The CLI asked for `deploy` too and Hydra refused the whole device request with `invalid_scope`, because `deploy` is not in `examplectl`'s registered scopes. The CLI cannot ask for more than its client allows, whoever logs in. The second request got an eight-character mixed-case user code (Hydra's default `high` preset), a 600-second lifetime and a 5-second interval. Polling before approval returned `authorization_pending`; after Asha's browser approved, the next poll returned an access token (15 minutes) and a refresh token.
- **Section 2, a person cannot deploy.** The same API answered `200` for reports and `403` for the deploy route, because the token came from `examplectl`, which the API maps to a person, and carries no `deploy` scope. The refresh returned a new refresh token: rotation, as in [[05 - Refresh Tokens and Rotation]].
- **Section 3, PATs are narrower than their owner.** The PAT service refused a PAT with `deploy` and one with a year's lifetime, then issued `cron-report` with `reports:read` for 30 days, showed it once and stored only its hash. The PAT worked for reports, could not create another PAT (it lacks `pats:manage`, and the route also rejects any PAT), could not deploy, and a one-character typo was rejected.
- **Section 4, the pipeline is a workload, not a person.** Hydra exchanged the production job's token for a 15-minute access token with scope `deploy` and `sub` equal to the workflow's subject. The API allowed the deploy and refused reports. A pull-request job's token was refused at Hydra because no trust record exists for its subject. Replaying the same workflow token was refused because Hydra remembers each `jti`; note the error code `jti_known`, where RFC 7523 §3.1 says that for an invalid JWT "The value of the "error" parameter MUST be the "invalid_grant" error code". Clients that branch on `invalid_grant` must treat any other error as failure too.
- **Section 5, offboarding has three switches.** Revoking Asha's consent sessions at Hydra killed her CLI's access token (`401`) and its refresh token (`invalid_grant`). Her cron job's PAT kept working (`200`) until the PAT service revoked her PATs. The CI token, which never belonged to Asha, kept working, as it should. In a full deployment there is a fourth switch: disabling the Kratos identity and revoking its sessions, which Hydra does not learn about on its own ([[09 - Hydra and Kratos Together]]).

The second run matched the first except for the user code and token values, which are random, and `expires_in` values that read 599 or 600 and 899 or 900 depending on when the second ticked over.

## Failure modes and fallbacks

| Failure | What users see | Safe fallback | Unsafe fallback to avoid |
|---|---|---|---|
| CLI runs where no browser can open | Loopback login hangs | Fall back to the device grant with a flag (decision 1C) | Asking for the password in the terminal (the password grant, [[11 - Legacy Grants - Implicit and Password]]) |
| Device code phished (Mallory started the flow) | Mallory's device holds Asha's tokens | Verification page shows the client and asks "did you start this on your own device?"; short code lifetime; loopback where possible | Pre-filled codes in emailed links |
| Device-code brute force | None visible | Rate-limit the verification page and the token endpoint yourself; Hydra v26.2.0 does neither | Trusting `interval` to slow attackers; Hydra's polling interval is informational |
| Two processes share one refresh token | One of them suddenly gets `invalid_grant`, and both lose access | One refresh token per process, or a PAT for the script | Copying the CLI's token file to the cron host |
| Person leaves; PATs survive | Their automations keep working (section 5) | Offboarding revokes Kratos sessions, Hydra consent sessions and PATs, in one runbook ([[06 - Offboarding Done Completely]]) | Revoking only the identity provider side |
| CI trust too broad (`allow_any_subject`, prefix logic in the API) | Pull requests or other repositories deploy | Exact subjects that include the environment; API-side checks on immutable claims ([[03 - CI and CD Workload Identity Federation]]) | Trusting the CI issuer alone |
| CI platform rotates its signing key | Exchanges fail with `invalid_grant` | Automation that syncs Hydra trust records with the platform's JWKS; alert on exchange failures | Disabling signature checks |
| Hydra introspection slow or down | All three callers fail except PAT holders | Fail closed with `503`; short cache of positive introspection results keyed by token hash | Accepting unintrospected opaque tokens |
| API mistakes a workload token for a person or the reverse | Deploys by people, or human-only routes open to pipelines | Map kinds by `client_id` explicitly and reject unknown clients (section 4) | Inferring the kind from the shape of `sub` |

## Implementation checklist

- [ ] CLI registered as a public client with `device_code`, `refresh_token` and (for loopback) `authorization_code` grants, redirect `http://127.0.0.1/<path>`, only the scopes the CLI needs.
- [ ] CLI tries loopback with PKCE and `state`, falls back to the device grant; stores tokens in the OS credential store; never accepts tokens on the command line ([[15 - Threat Model - CLI Tools and CI Pipelines]]).
- [ ] Verification page names the client, warns about codes the user did not start, normalises input to the configured character set, and is rate-limited.
- [ ] Hydra `urls.device.verification` and `urls.device.success` point at your pages; `ttl.device_user_code` short; `user_code.character_set` chosen for how users will type it.
- [ ] PAT decision made (decision 2); if built: prefix, checksum, key ID and verifier, SHA-256 at rest, scopes a subset of the owner's, maximum lifetime, `last_used`, created only after an interactive login, listed and revocable by the owner and by admins.
- [ ] CI: trust records with exact subjects that include the environment or the workflow; scopes per trust record; expiry on trust records; key sync automation; `jti` replay protection left on.
- [ ] API: one router per credential format, explicit client-to-kind mapping, unknown clients rejected, scope and kind checked per route, fail closed on introspection errors.
- [ ] Hydra admin API reachable only from the API and your own admin services.
- [ ] Offboarding runbook covers Kratos identity and sessions, Hydra consent and login sessions, PATs, and any CI trust records the person administered.

## Security review checklist

| Check | How to verify | Why |
|---|---|---|
| CLI client cannot get privileged scopes | Request a privileged scope in the device request | Section 1: the client's scope list is the ceiling |
| Tokens never on the command line or in environment variables of long-running processes | Inspect the CLI's code and docs; `ps` while it runs | Threat model 15 captured both leaks |
| PATs cannot mint PATs or exceed their owner | Try both with a PAT | Section 3 |
| PATs revoked on offboarding | Revoke the person at Hydra and Kratos, then call with their PAT | Section 5: it kept working until the PAT store was told |
| Pull requests cannot obtain deploy tokens | Exchange a pull-request token | Section 4 |
| No `allow_any_subject` trust records | `GET /admin/trust/grants/jwt-bearer/issuers` | Any repository on the CI platform could mint tokens |
| Workload tokens refused on human routes and vice versa | Call each route with each credential kind | Section 2 and 4 |
| Device verification page rate-limited | Script repeated wrong codes | Hydra does not limit code entry |
| Introspection unreachable from outside | From a workstation, `POST /admin/oauth2/introspect` must fail | Hydra's admin API is unauthenticated |
| Secret scanning recognises your PAT prefix | Commit a test PAT to a scratch repository | Leaked PATs found quickly ([[15 - API Keys and Service Credentials]]) |

## In the homelab

The homelab's own CLI and CI credentials (a Cloudflare API token used by Pulumi, Access service tokens in another repository's CI secrets, the Flux deploy key) are analysed in [[15 - Threat Model - CLI Tools and CI Pipelines]]. Applying this pattern to tools and APIs you write for the homelab is part of the capstone ([[10 - Securing Your Own Tools, APIs and CLIs]]); whether to offer PATs there, and which CI jobs may exchange tokens at Hydra, are your decisions. Nothing in the homelab was read or changed for this pattern.

## When to use this pattern

| Situation | Use |
|---|---|
| People use a CLI against your API | Decision 1, option C |
| Scripts run on a person's behalf | Decision 2; prefer short-lived options, and offboard PATs |
| CI or CD deploys | Decision 3; never a stored deploy secret where federation is available |
| Services call each other inside your platform | [[06 - Internal Microservices and Service-to-Service Auth]] |
| A partner's server calls your API | Client credentials with private-key JWT ([[06 - Client Credentials]]) |

## Key takeaways

- Separate three callers: a person at a terminal, a script acting for a person, and a workload acting as itself. Give each its own credential.
- A CLI is a public client: loopback with PKCE when a browser is available, the device grant when not, tokens in the OS keychain.
- Open-source Ory issues no PATs; if you offer them, build them narrowly and make offboarding revoke them, because revoking a person's OAuth grants does not.
- CI jobs should prove who they are with the platform's per-job token. Hydra can exchange it through the JWT bearer grant, matching issuer and exact subject only.
- The API decides: it maps each credential to a principal and a kind (person or workload) and checks scopes and kind per route.
- Hydra's client scope list caps what any token for that client can carry.

## Common misconceptions

- **"A PAT is just a password for scripts."** It should be narrower than its owner, expire, and be revocable on its own; and it outlives the owner's OAuth grants unless offboarding revokes it.
- **"Revoking the user at the identity provider stops everything."** Section 5: the PAT kept working.
- **"The device grant is the right way for every CLI."** It is phishable by design; loopback is safer when a browser is available.
- **"Our CI trusts GitHub, so only our repositories can deploy."** The CI issuer signs tokens for every repository on the platform; the subject and other claims decide.
- **"A workload token and a user token are interchangeable if the scope matches."** The API should also know which kind of principal it is talking to.
- **"Storing the CLI's refresh token on a server is a fine PAT."** Rotation and reuse detection make shared refresh tokens break, and the script inherits every scope of the CLI.

## Self-check questions

1. Why did Hydra refuse the first device authorization request in section 1, and what does that tell you about where the ceiling on scopes lives?
2. How does the API decide that a Hydra token belongs to a person rather than a workload? Why not use the format of `sub`?
3. Give two reasons the PAT route refuses requests authenticated with a PAT.
4. In section 5, why did the PAT survive Hydra's revocation, and what must an offboarding runbook do about it?
5. Hydra answered `jti_known` to a replayed workflow token. What does RFC 7523 §3.1 require, and why does it matter to client code?
6. When would you choose the device grant over loopback for a CLI, and what does the verification page need to do in that case?

> [!success]- Answers
> 1. `deploy` is not in the `examplectl` client's registered scopes, so Hydra rejected the request with `invalid_scope`. The client registration is the ceiling; consent can only grant within it, and the API checks scopes on top.
> 2. From `client_id` in the introspection result: `examplectl` is a person through the CLI, `infra-ci` is a workload, anything else is rejected. `sub` formats are not a contract; a user ID could look like anything, and an attacker-controlled workload subject could be made to look like a user.
> 3. A PAT lacks the `pats:manage` scope, and the route explicitly rejects any PAT. Letting PATs mint PATs would let a stolen token extend itself indefinitely.
> 4. The PAT lives in the API's own store, which Hydra knows nothing about. The runbook must revoke the person's PATs (by owner) in addition to Kratos sessions and Hydra consent and login sessions.
> 5. It says the error value MUST be `invalid_grant` when the JWT is not valid. Client code that expects only `invalid_grant` may mishandle `jti_known`; treat any error as failure and do not retry the same assertion.
> 6. When no browser can open on the machine running the CLI (SSH, containers, headless servers). The verification page must name the client, ask whether the user started the request on their own device, accept codes typed in the expected character set, and be rate-limited.

## Exercises

1. Add the loopback flow from [[07 - OAuth for Native Apps and CLIs]] to the demo's CLI and make it the default, with `--device` as the fallback.
2. Give the demo's PATs the full key design from [[15 - API Keys and Service Credentials]] (key ID, checksum) and add a `last_used` listing for Asha.
3. Add a trust record with `allow_any_subject: true` and repeat section 4's pull-request exchange. Then delete it and add an API-side check on `event_name` and `ref` for tokens the API validates directly.
4. Write the offboarding runbook as a script that calls Kratos (disable identity, revoke sessions), Hydra (revoke consent and login sessions) and the PAT service, and verify each with a request.
5. Replace the PAT with option C of decision 2: a confidential Hydra client per automation. Compare what the API can learn about the owner in each case.

## What changed in your mental model?

Before: automation needs an API key, and the identity provider handles people. After: there are three different callers. People at terminals use OAuth like any other client, just without a browser redirect to an app. Scripts acting for people need narrow, expiring, separately revocable tokens that the identity provider does not track. Workloads should not hold secrets at all; their platform vouches for them per job, and your authorization server or API turns that into a short-lived token. The API ties it together by deciding, for every request, what kind of principal it is serving.

## Can you explain this to a teammate?

A teammate wants to give the deploy pipeline "Asha's PAT, since she owns the repository". Using the "Where each decision lives" table and sections 4 and 5 of the run, explain in two minutes why the pipeline should use workload federation instead, what happens to the PAT when Asha leaves, and what the API would no longer be able to tell apart.

## Red-team this design

> The CLI uses the device grant only, and the verification page pre-fills the code from a link the CLI prints. PATs never expire, carry the owner's full role, and are stored in plaintext so the dashboard can show them again. The CI pipeline exchanges tokens at Hydra through a trust record with `allow_any_subject: true` "because subject formats change". The API decides human versus workload by checking whether `sub` starts with `repo:`. Offboarding disables the Kratos identity.

What can go wrong?

> [!success]- Discussion
> - **Device grant only, pre-filled links:** a ready-made phishing kit. Mallory starts a flow and sends Asha the pre-filled link; one click on "Allow" gives Mallory's device Asha's tokens. Prefer loopback; never pre-fill codes from links others can send.
> - **Non-expiring, full-role, plaintext PATs:** a database read or a dashboard screenshot yields working credentials with everything their owners can do, forever.
> - **`allow_any_subject`:** any repository on the CI platform, including forks and pull requests, gets deploy tokens ([[15 - Threat Model - CLI Tools and CI Pipelines]]).
> - **Kind from `sub` prefix:** subjects are not a type system; a user whose ID can be chosen or a workload with an unusual subject breaks the rule. Use `client_id`.
> - **Offboarding only in Kratos:** Hydra grants live on until they expire or are revoked, and PATs live on indefinitely (section 5).

## Common interview and system-design question

*"Design authentication for a developer CLI, for scripts, and for CI against the same API."* A strong answer separates the three callers. For the CLI: a public OAuth client, loopback redirect with PKCE (RFC 8252) and the device grant (RFC 8628) as a fallback, refresh tokens in the OS keychain, and awareness of device-code phishing. For scripts: PATs with prefix, checksum, hashed storage, narrow scopes, expiry and per-token revocation, created only after an interactive login, and part of offboarding. For CI: no stored secrets; trust the platform's per-job OIDC (OpenID Connect) token, either directly at the API with policy on immutable claims or through a token exchange such as the JWT bearer grant, with exact subjects and replay protection. The API maps each credential to a principal and kind and authorizes on scopes and kind. Strong candidates mention the issuer being shared across the CI platform, key rotation for static trust records, and that revoking one credential type does not revoke the others.

## What to build next

Do [[Lab 17 - CLI Login with Device Flow and Loopback PKCE]] for the CLI and [[Lab 18 - Workload Identity]] for the CI and Kubernetes side. Then read [[12 - Self-Hosted Platform SSO]], which puts many internal tools behind one login, the generic version of the capstone.

**Next:** [[12 - Self-Hosted Platform SSO]]
