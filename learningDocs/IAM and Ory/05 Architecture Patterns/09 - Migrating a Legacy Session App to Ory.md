#iam-ory #patterns #kratos

# Migrating a legacy session app to Ory

> [!abstract] What you will learn
> - How to move an existing web application that has its own users table, password hashes and session cookie onto Ory Kratos without a flag day, using a phased plan in which every phase has a rollback point.
> - The interim architecture: a session middleware that accepts both a Kratos session and the old cookie, a stable mapping from Kratos identities to legacy user IDs (`external_id`), and the password migration hook for hashes you cannot export.
> - The choices you must make (import hashes, use the hook, or force a reset; honour old sessions or log everyone out), with pros, cons and trade-offs, including the fact that open-source Kratos cannot turn a legacy session into a Kratos session.
> - Where identity, credential, session and authorization decisions live in each phase, and what is stored where.
> - What a captured run against Kratos v26.2.0 shows: a batch import with a case-only duplicate and junk data rejected per item, hashes upgraded on first login, the hook called once per user, an email changed in the old system that breaks login, and a hook outage that blocks only users who have not migrated.
> - Failure modes with safe fallbacks, an implementation checklist and a security review checklist.

## The problem

The notes application has served users for years. It has a `users` table with email addresses and PBKDF2 hashes, some accounts created through a vendor whose hashes depend on a secret the vendor never handed over, a `sessions` table behind a `legacy_sid` cookie, and code for login, password reset and "remember me" that nobody wants to maintain. The goal is pattern 01: Kratos owns identities, credentials and sessions, and the app asks `whoami` ([[01 - Single Web App with Kratos Only]]).

A flag day (switch everything on Sunday night, force every user to reset their password on Monday) is the riskiest way to get there. It logs everyone out at once, sends every user through a recovery email, fails for every address that bounces, and offers no way back once users have set new passwords. This pattern migrates in phases instead. Users notice at most one extra login.

Pattern 10 covers moving from a hosted identity provider (Auth0, Keycloak, Firebase Auth, Cognito) where the identity system itself is being replaced ([[10 - Migrating from Auth0, Keycloak, Firebase Auth, Cognito or Custom Auth]]). This pattern is about an application that *is* its own identity system.

## Architecture

The interim architecture, during the dual run:

```mermaid
flowchart LR
    subgraph Device["User's device (untrusted)"]
        B["Browser: legacy_sid (old) or ory_kratos_session (new)"]
    end
    subgraph AppZone["Application zone"]
        APP["Legacy app app.example.com: dual-session middleware, Kratos login UI"]
        LDB[("Legacy database: users (id, email, hash), sessions, notes")]
        HOOK["Internal endpoint /internal/migrate: checks a password against the legacy hash"]
    end
    subgraph IdZone["Identity zone"]
        KP["Kratos public API auth.example.com"]
        KA["Kratos admin API, internal only"]
        KDB[("Kratos database: identities with external_id, credentials, sessions")]
    end
    JOB["Migration job (one-off, run by Ravi)"]
    B -->|"HTTPS"| APP
    B -->|"login form posts"| KP
    APP -->|"whoami with the browser's cookies"| KP
    APP --> LDB
    KP -->|"password migration hook (users not yet migrated)"| HOOK
    HOOK --> LDB
    JOB -->|"read users"| LDB
    JOB -->|"PATCH /admin/identities in batches"| KA
    KP --> KDB
    KA --> KDB
```

Three pieces exist only for the migration and are removed at the end: the legacy session check in the middleware, the hook endpoint, and the migration job. The mapping between the two worlds is a single field: each Kratos identity's `external_id` holds the legacy user ID. Kratos enforces uniqueness ("If set, the external ID must be unique across all identities", the `ExternalID` field in `identity/identity.go`, backed by the unique index `identities_nid_external_id_idx`), and the app finds its own row by it, never by email.

### The phases

```mermaid
flowchart LR
    P0["0. Prepare: schema, data clean-up, external_id, hook endpoint"] --> P1["1. Import: batch create identities"]
    P1 --> P2["2. Dual run: new logins via Kratos, old sessions honoured"]
    P2 --> P3["3. Cutover: old sessions rejected, legacy login removed"]
    P3 --> P4["4. Clean up: hook off, legacy hashes and sessions deleted"]
```

| Phase | What changes | Rollback |
|---|---|---|
| 0. Prepare | Identity schema ([[02 - Identity Schemas and Traits]]); clean the users table (case-only duplicates, invalid addresses, unverified addresses); build the hook endpoint and the dual-session middleware behind a switch | Nothing user-visible yet |
| 1. Import | Batch `PATCH /admin/identities` with `external_id`, traits, verified addresses, and either `hashed_password` or `use_password_migration_hook` ([[10 - Admin APIs and Identity Management]]) | Delete the imported identities; the app has not changed |
| 2. Dual run | `/login` goes to Kratos; the middleware accepts a Kratos session first, then a legacy session; legacy login is closed for new sessions | Switch `/login` back; legacy sessions still work. Users who changed their password in Kratos must reset it in the old system |
| 3. Cutover | Legacy sessions no longer accepted; everyone without a Kratos session logs in once | Harder: users who logged in only through Kratos have no fresh legacy session, and any password set in Kratos is unknown to the old system |
| 4. Clean up | Migration hook disabled; legacy hashes, sessions and login code deleted; a decision for users who never logged in | None: this is the point of no return, so it comes last |

The rollback column is why the phases matter. Up to the end of phase 2 the old system remains complete; after phase 4 it is gone.

### Decision 1: how passwords move

| Option | How | Pros | Cons |
|---|---|---|---|
| A. Import hashes | `hashed_password` in a format Kratos understands (bcrypt, Argon2, PBKDF2, scrypt, Firebase scrypt, `{SSHA}` and others); Kratos re-hashes with its own algorithm on the next login (`migratePasswordHash` in `selfservice/strategy/password/login.go`) | No user action; works while the old system is down; no plaintext password ever leaves Kratos | Only for formats Kratos supports; layouts often need converting (section 1 converts a Django-style PBKDF2 string); weak legacy hashes stay until each user logs in |
| B. Password migration hook | Import with `use_password_migration_hook: true`; on login Kratos sends the typed password to your endpoint, which checks it against the old system; `{"status":"password_match"}` makes Kratos store its own hash (`selfservice/hook/password_migration_hook.go`) | Works for any hash, including peppered or vendor-specific ones | The endpoint receives plaintext passwords, including every wrong guess; login depends on the old system until each user has migrated (section 5) |
| C. Force a reset | Import without a password; users recover by email | Simplest; no legacy credential code at all | Every user must act; fails for unreachable addresses; recovery email volume and phishing look-alikes |

Most migrations use A for whatever formats Kratos accepts, B for the rest, and C only for accounts that never log in during the dual run. Which mix to use is the product owner's decision.

### Decision 2: what happens to existing sessions

| Option | How | Pros | Cons |
|---|---|---|---|
| A. Honour legacy sessions until cutover (this demo) | Middleware accepts `legacy_sid` during the dual run; new logins create only Kratos sessions | Nobody is logged out at switch-over (section 2) | Two session systems to secure, revoke and audit for weeks; "log out everywhere" must hit both |
| B. Log everyone out at switch-over | Drop the sessions table when `/login` moves to Kratos | One session system from day one | Everyone logs in at the same moment: a load spike on Kratos and the hook |
| C. Convert legacy sessions into Kratos sessions | Not available in open-source Kratos v26.2.0 | | The admin session routes are list, get, revoke and extend only (`RegisterAdminRoutes` in `session/handler.go`); there is no admin call that creates a session for an identity. Every user must complete one Kratos login |

## Actors and trust boundaries

| Actor | Role | Trusted for | Not trusted for |
|---|---|---|---|
| Asha, Ravi, Kabir, Priya (users) | Existing accounts in the legacy table | Nothing by default | The identifier they type: the hook resolves the account by `external_id`, not by what was typed ([[10 - Threat Model - LDAP-Connected Enterprises]]) |
| Legacy app | Pages, data, dual-session middleware | Mapping a Kratos identity to its legacy row by `external_id` | Owning credentials once the dual run starts: legacy login is closed |
| Hook endpoint | Checks a password against the legacy hash | Saying "match" or "no match" for one account | Being reachable by anything but Kratos: it is a password oracle ([[10 - Admin APIs and Identity Management]]) |
| Kratos public API | Login flows, sessions | Authentication after import | Knowing the legacy schema: only `external_id` links them |
| Kratos admin API | Import, inspection, revocation | Whatever its caller asks: it has no authentication | Being reachable outside the migration job and the app |
| Migration job | Reads users, writes identities | Doing exactly what the reviewed script says | Running with leftover plaintext passwords or logs of hashes |
| Mallory (attacker) | Credential stuffing, a reused address, a planted cookie | Nothing | |

Five trust boundaries:

1. **Device to app and Kratos.** As in pattern 01, plus one more cookie: the legacy `legacy_sid` is a second bearer credential until cutover. Both must be `HttpOnly`, `Secure` and revocable.
2. **Kratos to the hook endpoint.** Plaintext passwords cross here, wrong ones included, and Kratos retries failed calls (section 5). Internal network only, an API key or mTLS, no request logging, and no lockout counter that Mallory can drive through Kratos ([[10 - Threat Model - LDAP-Connected Enterprises]]).
3. **Migration job to Kratos admin.** The import writes every credential and every verified address. Run it from a controlled host, keep its input files out of logs and tickets, and delete them afterwards.
4. **App to two session stores.** During the dual run the middleware decides between a Kratos session and a legacy session. Kratos must win when both are present, and "log out" must end both.
5. **Legacy database after migration.** Old hashes remain an offline-cracking target until phase 4 deletes them, and an old hash still works in the old system if anyone re-enables it.

## Request flow

### A first login for a user whose hash could not be exported

```mermaid
sequenceDiagram
    participant B as Browser (Ravi)
    participant A as Legacy app
    participant K as Kratos
    participant H as Hook endpoint
    B->>A: GET /notes (no session)
    A-->>B: 303 /login, then 303 to Kratos login flow
    B->>K: GET /self-service/login/browser
    K-->>B: 303 /login?flow=ID (app renders Kratos's form)
    B->>K: POST /self-service/login?flow=ID (identifier, password)
    Note over K: identity has use_password_migration_hook, no hash
    K->>H: POST /internal/migrate {identifier, password, external_id} (X-Migration-Key)
    H->>H: find user u-1002 by external_id, check the vendor hash
    H-->>K: 200 {"status":"password_match"}
    Note over K: hash and store the password, never call the hook again for Ravi
    K-->>B: 303 /notes, Set-Cookie ory_kratos_session
    B->>A: GET /notes (Cookie ory_kratos_session)
    A->>K: GET /sessions/whoami
    K-->>A: 200 identity with external_id u-1002
    A-->>B: 200 Ravi's notes from the legacy rows
```

The hook body is a Jsonnet template (`hook-body.jsonnet`) so that the endpoint receives `external_id`. Kratos's default body carries only the identifier and the password, because the identity in `PasswordMigrationRequest` is tagged `json:"-"`; with a `body` template Kratos evaluates Jsonnet with `ctx.identity` available ([[10 - Threat Model - LDAP-Connected Enterprises]] shows what goes wrong when the endpoint looks the user up by the typed address instead). That template also sees every request header, because the migration hook does not apply `clients.web_hook.header_allowlist`, and every cookie the browser sent (`PasswordMigration.Execute` in `selfservice/hook/password_migration_hook.go`), so send only the fields the endpoint needs.

### The dual-session middleware

On every protected request, in this order:

1. If the request has an `ory_kratos_session` cookie, call `whoami`. `200`: look up the legacy row by `identity.external_id`; no row means "Kratos identity without a legacy account", answer `403` and alert. `401`: continue. `5xx` or timeout: `503`, fail closed.
2. If the phase is not yet cutover and the request has a valid `legacy_sid`, use the legacy session.
3. Otherwise redirect to `/login`, which now starts a Kratos login flow.

Kratos first means a user who has logged in through Kratos is never served by a stale legacy session that should have been revoked. The middleware tags each request with how it was authenticated ("via kratos session" or "via legacy session" in the run), which is also the metric for deciding when to cut over.

## Where each decision lives

| Decision | Before | Dual run | After cutover |
|---|---|---|---|
| Who is this (identity) | Legacy `users.id` | Kratos `identity.id`, mapped by `external_id`; legacy ID for old sessions | Kratos `identity.id`; `external_id` kept as the join key until data is re-keyed |
| Is this the person (authentication) | Legacy login code | Kratos; for hook-flagged users Kratos asks the legacy check once | Kratos only |
| Which credential store | Legacy hashes | Kratos hashes, plus legacy hashes for users not yet migrated | Kratos only; legacy hashes deleted in phase 4 |
| Is the session valid | Legacy sessions table | Kratos `whoami` first, legacy table second | Kratos only |
| Profile edits (email change) | Legacy profile page | **Frozen in the legacy app, or written to Kratos as well**: section 4 shows what drift does | Kratos settings flow |
| May this person do this (authorization) | App | App, unchanged, keyed by legacy user ID | App, keyed by legacy ID or re-keyed to identity ID later |
| Tokens | None | None | None: this remains a cookie-session app ([[10 - Tokens vs Sessions]]) |

> [!info] Standard versus implementation
> There is no standard for moving users between identity systems. Hash formats are the old system's, the import format and the password migration hook are Kratos's own APIs, and the phases are engineering practice. NIST SP 800-63B's guidance on password storage applies to the new hashes ([[05 - Passwords Done Right]]), not to the migration mechanics.

## Storage

| Store | Contents during the migration | Value to an attacker | Protection |
|---|---|---|---|
| Legacy `users` table | Legacy IDs, emails, old hashes (some weak, some peppered) | Offline cracking of every account that has not changed its password | Restrict access; delete hashes in phase 4 |
| Legacy `sessions` table | Live `legacy_sid` values | Session hijacking until cutover | Drop at cutover; never copy it anywhere |
| Kratos database | Identities with `external_id`, imported hashes (re-hashed on login), hook flags, sessions | Everything, as in pattern 01 ([[12 - Kratos Persistence and Database Model]]) | As in pattern 01 |
| Migration job input | Exported users, hashes, verification flags | The same as the users table | Encrypted at rest, deleted after import, never in tickets or chat |
| Hook endpoint logs | Must contain no passwords; may contain identifiers and outcomes | Plaintext passwords if request bodies are logged | Log outcome and `external_id` only |
| App data | Notes keyed by legacy user ID | Unchanged | Unchanged |

## Verifying the pattern

The verification program (`demos/05-patterns/09-legacy-migration/main.go`, Go 1.27.4, standard library only) contains a toy legacy notes app with its own users table, two hash formats and a `legacy_sid` session cookie, the hook endpoint, the migration job, and scripted browsers with cookie jars that follow every redirect and fill in whichever login form appears. Kratos v26.2.0 runs from a binary built from the tag, in-memory SQLite, `--dev` so that cookies work over plain HTTP on 127.0.0.1 (public 23440, admin 23441; the app on 23442).

The legacy users:

| Legacy ID | Email | Hash | Notes |
|---|---|---|---|
| u-1001 | asha@example.com | `pbkdf2_sha256$100000$salt$hash` (Django-style layout) | Verified |
| u-1002 | ravi@example.com | `vendor$salt$hmac` (HMAC-SHA256 with a pepper the vendor kept) | Verified |
| u-1003 | kabir@example.com | PBKDF2 | Unverified |
| u-1004 | priya@example.com | vendor | Verified |
| u-1005 | KABIR@example.com | PBKDF2 | An old duplicate account, case-only difference |
| u-1006 | not-an-email | PBKDF2 | Junk from an old import |

The migration job converts PBKDF2 strings to Kratos's layout `$pbkdf2-sha256$i=<iterations>,l=<length>$<salt>$<hash>` with unpadded base64, imports vendor accounts with `use_password_migration_hook: true`, sets `external_id` to the legacy ID, and marks addresses verified only where the old system had verified them. Kratos's hook configuration (excerpt of the demo's `kratos.yml`; `...` marks elided lines):

```yaml
selfservice:
  ...
  methods:
    password:
      ...
      config:
        ...
        migrate_hook:
          enabled: true
          config:
            url: http://127.0.0.1:23442/internal/migrate
            method: POST
            body: file://./hook-body.jsonnet
            auth:
              type: api_key
              config: { name: X-Migration-Key, value: demo-migration-key, in: header }
```

> [!warning] Toy code
> The legacy app keeps everything in memory, the hook key is a constant in the file, and Kratos runs with `--dev`. The program demonstrates the joints of the migration, not production code.

Run it with `demos/05-patterns/09-legacy-migration/run.sh` (`ORY_BIN` points at the directory with the `kratos` binary). Captured on 2026-11-29 with Kratos v26.2.0 and Go 1.27.4:

```text
run on 2026-11-29 with kratos built from the v26.2.0 tag, go1.27.4
== 0. Before: the legacy app with its own login and session cookie
    app /notes 303 > app /login 200 > POST app /legacy-login 303 > app /notes 200
  Asha: 200 "notes of asha@example.com (legacy id u-1001, via legacy session): 2"
  Asha's browser has legacy_sid: true

== 1. Import: one batch, hashes where they can be exported, the migration hook where they cannot
  u-1001 asha@example.com     verified=true  hashed_password $pbkdf2-sha256$i=100000,l=32$...
  u-1002 ravi@example.com     verified=true  migration hook (vendor hash cannot be exported)
  u-1003 kabir@example.com    verified=false hashed_password $pbkdf2-sha256$i=100000,l=32$...
  u-1004 priya@example.com    verified=true  migration hook (vendor hash cannot be exported)
  u-1005 KABIR@example.com    verified=false hashed_password $pbkdf2-sha256$i=100000,l=32$...
  u-1006 not-an-email         verified=false hashed_password $pbkdf2-sha256$i=100000,l=32$...
  PATCH /admin/identities (one batch of 6) -> HTTP 200
    u-1001 -> created
    u-1002 -> created
    u-1003 -> created
    u-1004 -> created
    u-1005 -> error 409: Unable to insert or update resource because a resource with that value exists already
    u-1006 -> error 400: I[#/traits/email] S[#/properties/traits/properties/email] validation failed I[#/traits/email] S[#/properties/t
  stored for u-1001: $pbkdf2-sha256$i... | for u-1002: no hash, use_password_migration_hook=true

== 2. Dual run: new logins go to Kratos, existing legacy sessions keep working
    app /notes 200
  Asha, same browser, old legacy session: 200 "notes of asha@example.com (legacy id u-1001, via legacy session): 2"
    app /notes 303 > app /login 303 > kratos /self-service/login/browser?return_to 303 > app /login?flow 200 > POST kratos /self-service/login?flow 303 > app /notes 200
  Asha, new browser, logs in through Kratos: 200 "notes of asha@example.com (legacy id u-1001, via kratos session, external_id u-1001): 2"
    [legacy auth] no migration hook calls
  stored for u-1001 after her Kratos login: $2a$12$qHy/e7sSe...
  POST /legacy-login during the dual run -> 410

== 3. A user whose hash could not be exported: the migration hook, once
    app /notes 303 > app /login 303 > kratos /self-service/login/browser?return_to 303 > app /login?flow 200 > POST kratos /self-service/login?flow 303 > app /notes 200
  Ravi, first Kratos login: 200 "notes of ravi@example.com (legacy id u-1002, via kratos session, external_id u-1002): 1"
    [legacy auth] hook call: identifier="ravi@example.com" external_id="u-1002" -> 200 password_match
  stored for u-1002 now: $2a$12$NqmpMY2ZE...
    app /notes 303 > app /login 303 > kratos /self-service/login/browser?return_to 303 > app /login?flow 200 > POST kratos /self-service/login?flow 303 > app /notes 200
  Ravi, second login in another browser: 200 "notes of ravi@example.com (legacy id u-1002, via kratos session, external_id u-1002): 1"
    [legacy auth] no migration hook calls

== 4. Drift: Kabir changes his email in the legacy profile after the import
    app /notes 303 > app /login 303 > kratos /self-service/login/browser?return_to 303 > app /login?flow 200 > POST kratos /self-service/login?flow 303 > app /login?flow 200
  Kabir logs in with his new address: 200 "login form again: The provided credentials are invalid, check for spelling mistakes in your password or username, email address, or phone number."
    app /notes 303 > app /login 303 > kratos /self-service/login/browser?return_to 303 > app /login?flow 200 > POST kratos /self-service/login?flow 303 > app /notes 200
  Kabir logs in with the address Kratos has: 200 "notes of kabir.shah@example.com (legacy id u-1003, via kratos session, external_id u-1003): 4"

== 5. The legacy password check is down while some users have not migrated
    app /notes 303 > app /login 303 > kratos /self-service/login/browser?return_to 303 > app /login?flow 200 > POST kratos /self-service/login?flow 303 > app /error?id 200
  Priya (not migrated yet): 200 "error page: kratos error 502: A third-party upstream service could not be reached. Please try again later."
  her login took at least 2 s: true
    [legacy auth] hook call: identifier="priya@example.com" external_id="u-1004" -> 503 (legacy auth down)
    [legacy auth] hook call: identifier="priya@example.com" external_id="u-1004" -> 503 (legacy auth down)
    [legacy auth] hook call: identifier="priya@example.com" external_id="u-1004" -> 503 (legacy auth down)
    app /notes 303 > app /login 303 > kratos /self-service/login/browser?return_to 303 > app /login?flow 200 > POST kratos /self-service/login?flow 303 > app /notes 200
  Asha (migrated in section 2): 200 "notes of asha@example.com (legacy id u-1001, via kratos session, external_id u-1001): 2"
    [legacy auth] no migration hook calls

== 6. Cutover: legacy sessions are no longer accepted
  legacy sessions dropped: 1
    app /notes 303 > app /login 303 > kratos /self-service/login/browser?return_to 303 > app /login?flow 200 > POST kratos /self-service/login?flow 303 > app /notes 200
  Asha, the browser that still holds legacy_sid: 200 "notes of asha@example.com (legacy id u-1001, via kratos session, external_id u-1001): 2"
    app /notes 200
  Asha, the browser with a Kratos session: 200 "notes of asha@example.com (legacy id u-1001, via kratos session, external_id u-1001): 2"
```

### Reading the output

- **Section 0, the baseline.** The old login chain: `/notes` → legacy form → `POST /legacy-login` → `/notes`, with a `legacy_sid` cookie.
- **Section 1, the import is a data-quality report.** One batch, six results. Four identities were created. `KABIR@example.com` failed with `409` because Kratos lower-cases password identifiers before storing them (`setIdentifier` in `identity/extension_credentials.go`), so it collided with `kabir@example.com`; the legacy system had treated them as two accounts. `not-an-email` failed schema validation. The batch as a whole answered `200`: only per-item results reveal failures, so the job must read every item ([[10 - Admin APIs and Identity Management]]). Asha's converted PBKDF2 hash was stored as given; Ravi's identity has no hash and the hook flag.
- **Section 2, nobody is logged out at switch-over.** Asha's existing browser kept working on its legacy session. A new browser went through Kratos, and the app found the same legacy row (her two notes) through `external_id`. Kratos accepted the imported PBKDF2 hash without calling the hook and replaced it with its own bcrypt hash (`$2a$12$`, the default hasher). The legacy login endpoint now answers `410 Gone`.
- **Section 3, the hook runs once per user.** Ravi's first Kratos login made exactly one hook call, resolved by `external_id` `u-1002`, which matched the vendor hash; Kratos stored a bcrypt hash. His second login, in another browser, made no hook call.
- **Section 4, drift.** Kabir changed his address in the legacy profile page after the import. Kratos still had the old address, so his new address failed with the generic "credentials are invalid" message, and the old one worked. The app mapped the session correctly in both worlds because it joins on `external_id`; a join on email would have found no row at all. During the dual run, profile edits must be frozen in the legacy app or written to Kratos too.
- **Section 5, the hook is a dependency for users who have not migrated.** With the legacy check answering `503`, Priya's login ended on the app's error page with Kratos error `502` "A third-party upstream service could not be reached". The hook log shows **three** calls for one login attempt: Kratos's HTTP client retries server errors (`HTTPClient` in `driver/registry_default.go` sets `ResilientClientWithMaxRetry(2)` and a 30-second timeout), and the login took at least two seconds. Asha, already migrated, logged in without any hook call. Each retry is another password check against the old system, which matters if it counts failures towards a lockout ([[10 - Threat Model - LDAP-Connected Enterprises]]).
- **Section 6, cutover.** The app dropped the legacy sessions. Asha's old browser, still holding `legacy_sid`, was sent through one Kratos login, the only extra login she sees in the whole migration. The browser that already had a Kratos session was unaffected.

The second run matched the first except for the bcrypt hashes in sections 2 and 3, which contain random salts.

## Failure modes and fallbacks

| Failure | What users see | Safe fallback | Unsafe fallback to avoid |
|---|---|---|---|
| Per-item import errors (`409` case collision, `400` schema) | Affected users cannot log in | Read every item; resolve duplicates with the account owners; fix data and re-import those items | Treating the batch's `200` as success |
| Hook endpoint down or slow | Users not yet migrated cannot log in (section 5); migrated users unaffected | Keep the endpoint highly available until most users have migrated; show a clear retry message | Answering `200` without checking, or switching such users to "no password" |
| Hook resolves the account by typed identifier | A reused or changed address logs one person into another's identity ([[10 - Threat Model - LDAP-Connected Enterprises]]) | Resolve by `external_id` through the Jsonnet body | Searching the legacy table by the identifier |
| Profile drift during the dual run | Users locked out with "credentials are invalid" (section 4) | Freeze identifier edits in the legacy app, or write them to Kratos through the admin API in the same request | Letting both systems edit emails independently |
| Legacy session revoked in one system only | A stolen `legacy_sid` keeps working | "Log out everywhere" revokes Kratos sessions and legacy sessions | Revoking only Kratos sessions |
| Kratos identity without a legacy row | `403` from the middleware | Alert; investigate imports and registrations; disable self-service registration until cutover if the app needs a legacy row per user | Creating a legacy row on the fly from Kratos traits without review |
| Rollback after users changed passwords in Kratos | Those users cannot log in to the old system | Plan rollback only up to phase 2; after that, roll forward | Promising a rollback after cutover |
| Users who never log in during the dual run | Hook-flagged identities depend on the old check forever | After a deadline, disable the hook and require recovery for remaining flagged identities | Leaving the hook enabled indefinitely |
| Hook endpoint used as a password oracle | Mallory tests passwords directly | Internal network, API key, rate limit, no logging of bodies ([[10 - Admin APIs and Identity Management]]) | A public endpoint "because Kratos calls it" |

## Implementation checklist

- [ ] Identity schema decided: identifier trait, verification and recovery addresses ([[02 - Identity Schemas and Traits]]); self-service registration settings for the dual run decided.
- [ ] Users table cleaned before import: case-only duplicates resolved, invalid addresses fixed or excluded, verification state recorded honestly.
- [ ] Every identity imported with `external_id` = legacy user ID; the app joins on it, never on email.
- [ ] Hash formats mapped: each format either converted to a Kratos layout and tested on a sample (wrong password rejected, right password accepted, hash upgraded), or routed to the migration hook.
- [ ] Hook endpoint: internal only, `auth` configured, Jsonnet body passing `external_id`, resolves by `external_id`, returns `200 {"status":"password_match"}` or `403`, logs no request bodies, and handles Kratos's retries without amplifying lockouts.
- [ ] Batch import in chunks of at most 1,000, every item's result read, failures re-run, a mapping of legacy ID to Kratos ID kept.
- [ ] Dual-session middleware: Kratos first, legacy second, outage fails closed, each request tagged with how it was authenticated.
- [ ] Legacy login closed when the dual run starts; legacy password reset closed too, with its links pointing at Kratos recovery.
- [ ] Profile and email edits frozen in the legacy app or mirrored to Kratos during the dual run.
- [ ] "Log out everywhere" and account disable revoke both session kinds until cutover.
- [ ] Cutover criteria written down (for example, the share of requests via Kratos sessions and a date); legacy sessions dropped at cutover.
- [ ] Phase 4 scheduled: hook disabled, remaining flagged identities sent to recovery, legacy hashes, sessions and login code deleted.

## Security review checklist

| Check | How to verify | Why |
|---|---|---|
| Hook unreachable except from Kratos | From an unrelated host or pod, `POST /internal/migrate` must not connect | It answers "right or wrong password" for any account |
| Hook resolves by `external_id` | Test: change a legacy address to another user's old address, log in with it | Account takeover through reused addresses |
| Hook logs contain no passwords | Read the endpoint's access and debug logs after a test login | Plaintext passwords cross this boundary |
| Imports read per-item results | Re-run the job against a deliberately bad record | A batch `200` hides failures (section 1) |
| Verified flags are honest | Compare imported `verified: true` with the legacy verification data | An admin import vouches for the address; recovery relies on it |
| Kratos wins over legacy sessions | Present both cookies for different users; the Kratos identity must be used | Stale or planted legacy sessions |
| Both session kinds revoked on "log out everywhere" | Revoke, then replay a copied `legacy_sid` and Kratos cookie | Section 6 drops legacy sessions only at cutover |
| Admin API unreachable from outside | As in pattern 01 | The import path writes every credential |
| Migration input deleted | Check the job host and any shared storage after the run | It is a copy of the users table |
| Legacy hashes deleted in phase 4 | Query the legacy table | Offline cracking target |

## In the homelab

The homelab's applications are off-the-shelf tools with their own user stores (Grafana, Airflow) or no login (vmui). They are not migrated with this pattern: they move to single sign-on through OpenID Connect with Hydra and Kratos, and their local users stay as break-glass accounts ([[09 - Grafana and Airflow via OIDC]]). This pattern applies if you write your own application first with built-in login and later move it onto Kratos. Nothing has been changed in the homelab.

## When to use this pattern

| Situation | Use |
|---|---|
| Your own app with its own users table and session cookie | This pattern |
| Users live in a hosted identity provider (Auth0, Cognito, Firebase Auth) or Keycloak | [[10 - Migrating from Auth0, Keycloak, Firebase Auth, Cognito or Custom Auth]] |
| Users live in an LDAP directory that stays the source of truth | Federation or sync instead ([[09 - Sync vs Federation vs Authenticating Against LDAP]]) |
| A handful of users and a maintenance window is acceptable | Import with plaintext initial passwords or force a reset; skip the dual run |
| Off-the-shelf tools that support OpenID Connect | Hydra plus Kratos ([[02 - Web App and APIs with Hydra Tokens]]) |
| The app cannot be changed at all | Put a gateway in front that calls `whoami` ([[08 - API Gateway Authorization]]), then migrate credentials as here |

## Key takeaways

- Migrate in phases with a rollback point in each: prepare, import, dual run, cutover, clean up. Rollback is realistic only until the end of the dual run.
- `external_id` is the bridge: unique in Kratos, set to the legacy user ID, and the only key the app and the hook use to find the legacy row.
- Import hashes where Kratos understands them, use the password migration hook where it does not, and force a reset only for the rest. Kratos upgrades imported hashes on the first login and calls the hook once per user.
- Open-source Kratos cannot turn a legacy session into a Kratos session; plan for one Kratos login per user, at the user's own pace during the dual run or at cutover.
- The import is also a data-quality report: Kratos lower-cases identifiers, so case-only duplicates collide, and invalid addresses fail validation, each reported per item.
- During the dual run the hook endpoint is a critical dependency and a password oracle; Kratos retries it on server errors.

## Common misconceptions

- **"We have to make everyone reset their password."** Kratos accepts many existing hash formats, and the migration hook covers the rest; nobody needs to reset unless they never log in during the dual run.
- **"We can carry existing sessions over."** Not in open-source Kratos v26.2.0: there is no admin call that creates a session.
- **"The import succeeded, it returned 200."** The batch returns `200` with per-item errors inside (section 1).
- **"Email is a fine join key between the systems."** Users change it, and section 4 broke login exactly that way. Join on `external_id`.
- **"The hook is called on every login."** Only until the user has migrated; after one successful check Kratos stores its own hash (section 3).
- **"If the old system is down, Kratos takes over."** Not for users who have not migrated yet: their logins fail with `502` (section 5).

## Self-check questions

1. Why does the dual-session middleware check the Kratos session before the legacy session?
2. In section 1, why did `KABIR@example.com` fail to import, and what should the migration team do about it?
3. What makes the hook endpoint send `external_id`, and why must it resolve the account by that rather than by the identifier?
4. Section 5 shows three hook calls for one login. Where do the extra calls come from, and why might they matter for the old system?
5. Until which phase is a rollback realistic, and why does it get harder afterwards?
6. Why does every user have to complete one Kratos login, and when does that login happen in option A of decision 2?

> [!success]- Answers
> 1. A user who has logged in through Kratos has moved to the new system; serving them from a legacy session would bypass Kratos's revocation and any stale or planted legacy cookie would win. Kratos first also makes the "via" metric meaningful for cutover.
> 2. Kratos lower-cases password identifiers before storing them, so `KABIR@example.com` collided with `kabir@example.com` (`409`). The legacy system had two accounts; the team must decide with the owner which account survives, merge the data if needed, and re-import that item.
> 3. A Jsonnet `body` template in the hook configuration, which Kratos evaluates with `ctx.identity`; the default body has only identifier and password. Resolving by the typed identifier lets a reused or changed address check one person's password against another person's legacy record and log them into the wrong identity.
> 4. Kratos's HTTP client retries server errors (two retries, three attempts in total). Each attempt is a password check against the old system; if the old system counts failures towards a lockout, one user attempt counts several times.
> 5. Until the end of the dual run. Before that the old login, sessions and hashes are intact. After cutover, users who only logged in through Kratos have no legacy session, and any password set or changed in Kratos is unknown to the old system.
> 6. Kratos has no admin API to create a session from a legacy one, so a Kratos session only comes from a Kratos login. In option A, users with a legacy session keep it during the dual run; their Kratos login happens whenever they next log in, or at cutover when legacy sessions stop being accepted (section 6).

## Exercises

1. Extend the migration job to read the batch results, write a CSV of legacy ID to Kratos ID, and re-import only the failed items after you fix the data.
2. Make the legacy profile page write email changes to Kratos with `PATCH /admin/identities/{id}` (JSON Patch on `/traits/email`) during the dual run, and rerun section 4.
3. Add "log out everywhere" to the demo app that revokes the Kratos sessions (`DELETE /admin/identities/{id}/sessions`) and the user's legacy sessions, and test it with copies of both cookies.
4. Add a phase-4 job: list identities that still have `use_password_migration_hook: true`, disable the hook in `kratos.yml`, and issue recovery links to those identities through the admin API ([[06 - Recovery and Verification]]).

## What changed in your mental model?

Before: moving to Kratos means a big switch and a password reset for everyone. After: it is a staged migration with one stable join key. Most users never notice: their hashes are imported and upgraded on the next login, or checked once by the old system through the hook. The work is in the joints: a middleware that accepts two session kinds in the right order, a hook endpoint protected like a password store, honest data clean-up before import, frozen profile edits during the dual run, and a cutover and clean-up that end the old system for good.

## Can you explain this to a teammate?

A teammate proposes a Sunday-night switch: import all users without passwords and email everyone a reset link on Monday. Using the phases table and sections 2, 3 and 5 of the run, explain in two minutes what the phased approach does instead, what it costs, and which risk it adds that the flag day does not have.

## Red-team this design

> The team imports users with a script that sends each identity in its own `POST /admin/identities` and logs the full request on error. Addresses are imported as verified "because users have been using them for years". The migration hook endpoint is public, looks users up by the email in the request, and logs request bodies at debug level, which is on. The dual-session middleware checks the legacy cookie first, "because most users still have one". The legacy profile page still lets users change their email. Nobody has scheduled the hook's removal.

What can go wrong?

> [!success]- Discussion
> - **Logging full requests on error:** imported hashes (and any plaintext initial passwords) land in logs and tickets.
> - **Everything verified:** recovery and verified-address trust now extend to addresses the old system never confirmed, including typos and other people's addresses.
> - **Public hook, lookup by email, bodies logged:** a password oracle on the internet, a takeover path through reused or changed addresses ([[10 - Threat Model - LDAP-Connected Enterprises]]), and plaintext passwords in debug logs.
> - **Legacy cookie first:** a stale, stolen or planted `legacy_sid` overrides a user's Kratos session, and revocations in Kratos do not take effect.
> - **Email edits in the legacy app:** users lock themselves out of Kratos (section 4), or worse, an address freed in one system is claimed by someone else.
> - **No removal date for the hook:** the oracle and the old hash store live on indefinitely, and logins keep depending on the old system.

## Common interview and system-design question

*"How would you migrate an existing application's users to a new identity provider without forcing password resets?"* A strong answer inventories the hash formats and plans per format: import those the new system supports (and let it re-hash on login), verify the rest just in time against the old system with a protected endpoint, and force recovery only for leftovers after a deadline. It keeps a stable join key (the old user ID as an external ID), cleans data before import, imports in batches with per-item error handling, and runs both session systems side by side with the new one taking precedence. It covers profile freezes, revocation across both systems, observability of which path authenticated each request, cutover criteria, rollback limits, and final deletion of old hashes and endpoints. Strong candidates point out that session conversion depends on the new system's APIs; open-source Kratos has none, so every user logs in once.

## What to build next

Read [[10 - Migrating from Auth0, Keycloak, Firebase Auth, Cognito or Custom Auth]] for migrations away from hosted identity providers, and do [[Lab 07 - Kratos End to End]] to practise the Kratos side of this pattern. The attacks on the hook and on directory-backed migrations are in [[10 - Threat Model - LDAP-Connected Enterprises]].

**Next:** [[10 - Migrating from Auth0, Keycloak, Firebase Auth, Cognito or Custom Auth]]
