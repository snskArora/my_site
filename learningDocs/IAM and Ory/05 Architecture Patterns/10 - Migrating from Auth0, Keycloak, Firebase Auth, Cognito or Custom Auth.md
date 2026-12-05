#iam-ory #patterns #kratos

# Migrating from Auth0, Keycloak, Firebase Auth, Cognito or custom auth

> [!abstract] What you will learn
> - Why leaving a hosted or self-run identity provider is a different job from migrating an app's own users table: four things move (identities and credentials, social links, OAuth clients and the issuer they trust, and the user identifier other systems have stored), and only the first is a data copy.
> - What each source actually lets you take with you, checked against the vendor's documentation on 2026-11-29: Auth0's bulk export and its support-ticket hash export, Keycloak's `kc.sh export`, Firebase's `auth:export` with project hash parameters, and Cognito, which exports no password hashes at all.
> - What Kratos v26.2.0 can import, read from its source: `password`, `oidc` and `saml` credentials only, thirteen hash families, and three conversion traps found while verifying this pattern (padded base64, `pbkdf2-sha384` meaning SHA-3, and imported bcrypt hashes that are never upgraded).
> - The decisions that belong to you, each with options, pros and cons: cutover style, what happens to the `sub` that downstream apps stored, what to do about second factors, and how APIs trust two issuers during the move.
> - A captured run: a real Keycloak 26.8.2 export, Firebase's own published sample hash, an Auth0-style bcrypt hash and a Cognito-style migration hook, all imported into Kratos and logged in; a TOTP (time-based one-time password) secret carried over through an undocumented side door; and an OAuth client moved to Hydra with its old `client_id` and secret.
> - Failure modes with safe fallbacks, an implementation checklist and a security review checklist.

## The problem

[[09 - Migrating a Legacy Session App to Ory]] moved an application that was its own identity system. This pattern moves away from an *identity provider*: Auth0, Keycloak, Firebase Authentication, Amazon Cognito, or a home-grown login service that several apps already depend on. The old system is not just a users table. Other systems trust it:

1. **Identities and credentials.** Profiles, verified addresses, password hashes, second factors. This is the part that is a data copy, when the vendor lets you copy it.
2. **Federation links.** "Asha signs in with Google" is stored as a link between her account and Google's subject identifier. Lose the link and Asha gets a second, empty account the next time she clicks "Sign in with Google".
3. **OAuth clients and the issuer.** Every app that uses the old system for single sign-on (SSO) holds a `client_id`, a secret, redirect URIs and an issuer URL. Every API that validates the old system's access tokens trusts its issuer and signing keys ([[03 - Discovery, JWKS and Key Rotation]]).
4. **The user identifier downstream.** Apps that received ID tokens stored the old `sub` claim (the subject, the user's ID at the issuer) as their foreign key. A new identity provider issues new subjects unless you decide otherwise.

The target is the Ory stack: Kratos owns identities, credentials and sessions ([[01 - What Kratos Is]]), and Hydra takes over the OAuth 2.0 and OpenID Connect (OIDC) role for apps that speak it ([[09 - Hydra and Kratos Together]]). OAuth 2.0 is the protocol by which an app gets permission to call an API; OpenID Connect adds a signed ID token that tells the app who logged in.

## What each source lets you take

Read on 2026-11-29. Vendor export policies change without notice; each row links the page it comes from.

| Source | Profiles | Password hashes | Hash algorithm | Second factors | User ID to keep as `external_id` |
|---|---|---|---|---|---|
| **Auth0** | Bulk export job (`POST /api/v2/jobs/users-exports`), NDJSON (one JSON object per line) or CSV; "not available on the Free plan"; job data deleted after 24 hours ([Bulk Export User Data](https://auth0.com/docs/manage-users/user-migration/bulk-user-exports)) | Not through any API: "The only information which is not available through the API (for security reasons) are the password hashes of your Auth0-hosted database users and private keys" ([Export Data](https://auth0.com/docs/troubleshoot/customer-support/manage-subscriptions/export-data)). A support case can produce a PGP-encrypted file after an eligibility review, a second admin's confirmation and a form signed by a CISO, CSO or VP; the download link expires after 3 days ([Export Password Hashes and MFA Secrets](https://auth0.com/docs/manage-users/user-migration/export-password-hashes-and-mfa-secrets)) | bcrypt ("hashed with **bcrypt**", [Database Connections](https://auth0.com/docs/authenticate/database-connections)); Auth0's import schema asks for "bcrypt `$2a$` or `$2b$` and have 10 saltRounds" ([Bulk Import JSON Schema](https://auth0.com/docs/manage-users/user-migration/bulk-user-import-schema)) | MFA (multi-factor authentication) secrets through the same support case | `user_id`, for example `auth0|65f0…`; social users have `identities[]` with provider and provider user ID |
| **Keycloak** (self-run) | `kc.sh export --dir <dir> --realm <realm> --users realm_file`, with every Keycloak node stopped ([Importing and exporting realms](https://www.keycloak.org/server/importExport)) | In the export, per user: `secretData` (hash and salt) and `credentialData` (algorithm and parameters) | `argon2` "default for non-FIPS deployments", `pbkdf2-sha512` "default for FIPS deployments" with 210,000 iterations; `pbkdf2-sha256` and `pbkdf2` (SHA-1) also possible ([Server Administration Guide, password policies](https://www.keycloak.org/docs/latest/server_admin/index.html)). FIPS is the US federal cryptography standard (FIPS 140), which some deployments must run in | TOTP secrets in the export, in plaintext | User `id` (UUID); social links in `federatedIdentities[]` |
| **Firebase Authentication** | `firebase auth:export users.json` (JSON or CSV) ([auth:import and auth:export](https://firebase.google.com/docs/cli/auth), last updated 2026-11-19) | `passwordHash` and `salt`, base64; these fields require the Editor or Owner role. "The `auth:export` command only exports passwords hashed using the scrypt algorithm"; accounts hashed otherwise come out with empty fields | Firebase's "modified version of the scrypt hashing algorithm", with per-project parameters (`base64_signer_key`, `base64_salt_separator`, `rounds`, `mem_cost`) shown in the console | Not in the documented file format | `localId` (the UID); `providerUserInfo[]` with `providerId` and `rawId` |
| **Amazon Cognito** | `ListUsers` / `AdminGetUser` return attributes, status and MFA options ([UserType](https://docs.aws.amazon.com/cognito-user-identity-pools/latest/APIReference/API_UserType.html)) | None: the user object has no hash field, and no other API returns one | Unknown to you | Not exportable | The `sub` attribute (an immutable UUID); the `Username` |
| **Custom auth** | Whatever your database holds | Yours | Whatever you chose years ago | Yours | Your primary key |

> [!question] Verify against current documentation
> Auth0 does not publish the layout of the hash export file. The import schema's "10 saltRounds" describes what Auth0 accepts, not necessarily what every tenant's export contains; inspect a sample before writing the converter. Firebase's hash parameters are per project and secret; Cognito's lack of an export is the absence of an API, so re-check the API reference before planning around it.

## What Kratos can import

Everything here is read from the Kratos source at v26.2.0.

**The import body.** `POST /admin/identities` and the batch `PATCH /admin/identities` accept `credentials` with exactly three keys: `password`, `oidc` and `saml` (`IdentityWithCredentials` in `identity/handler.go`). `importCredentials` in `identity/handler_import.go` handles those three and says so: "This method only support password and OIDC import at the moment." The body is decoded strictly, so `credentials.totp` or an `id` field fails with `400 json: unknown field` (section 3 of the run). Consequences:

- **Identity IDs are always new.** You cannot keep the old user ID as the Kratos `id`. Keep it in `external_id`, which Kratos keeps unique ([[09 - Migrating a Legacy Session App to Ory]]).
- **Passwords:** `hashed_password` (a hash in one of the formats below), `password` (plaintext, hashed on import), or `use_password_migration_hook: true` ([[10 - Admin APIs and Identity Management]]). The handler's documentation allows 1,000 identities per batch with hashes, 200 with plaintext.
- **Social links:** `oidc.config.providers[]` with `provider` (the `id` of a provider in your Kratos configuration, such as `github`) and `subject`. Kratos stores the identifier as `<provider>:<subject>` (`github:583231` in the run), exactly what its OIDC strategy looks up on login ([[07 - Social Sign-In and Account Linking]]).
- **SAML links** (SAML: Security Assertion Markup Language) are stored, but open-source Kratos cannot log anyone in with them: `selfservice/strategy/saml/` contains only API type definitions. Enterprise SAML in this book goes through Polis as an OIDC provider ([[01 - Ory Polis - Enterprise SSO as OAuth]]), so import those users as `oidc` links to the Polis provider.
- **No second factors, passkeys or recovery codes** in the import body.

**Hash formats.** `hash.Compare` in `hash/hash_comparator.go` picks a comparator by prefix:

| Prefix | Algorithm | Typical source |
|---|---|---|
| `$2$`, `$2a$`, `$2b$`, `$2y$`, `$2z$` | bcrypt | Auth0, many frameworks |
| `$argon2id$`, `$argon2i$` | Argon2 | Keycloak (non-FIPS default), modern apps |
| `$pbkdf2-sha1$`, `$pbkdf2-sha256$`, `$pbkdf2-sha512$` | PBKDF2 | Keycloak FIPS and older defaults, Django |
| `$scrypt$` | Standard scrypt | Custom systems |
| `$firescrypt$` | Firebase's modified scrypt | Firebase Authentication |
| `{SSHA}`, `{SSHA256}`, `{SSHA512}` | Salted SHA (LDAP style) | OpenLDAP, old directories |
| `$sha1$`, `$sha256$`, `$sha512$` with `pf=` salting template | Salted SHA | Custom systems |
| `$md5$` | MD5, optionally salted | Very old systems |
| `$md5-crypt$`, `$sha256-crypt$`, `$sha512-crypt$` | Unix crypt | `/etc/shadow`, old PHP |
| `$hmac-<md4…sha512>$` | HMAC with a key | Systems with a pepper you still hold |

Anything else is refused at import with "The imported password does not match any known hash format" (`importPasswordCredentials`). Three traps sit in the decoders:

> [!danger] Production-critical: three conversion traps
> 1. **Base64 flavour differs per format.** `decodeArgon2idHash` and `decodePbkdf2Hash` use unpadded base64 (`RawStdEncoding.Strict()`); `decodeScryptHash`, `decodeFirebaseScryptHash` and the SHA and HMAC decoders use padded base64. Keycloak exports padded base64. The import only checks the prefix, so a hash with the wrong padding imports with `201` and then rejects the right password with the generic "credentials are invalid" message (section 4, `padded@example.com`).
> 2. **`pbkdf2-sha224` and `pbkdf2-sha384` mean SHA-3.** `getPseudorandomFunctionForPbkdf2` in `hash/hasher_pbkdf2.go` maps `sha224` to `sha3.New224` and `sha384` to `sha3.New384`, and any unknown digest name to SHA-256. A PBKDF2-HMAC-SHA-384 hash from another system never verifies; the same password hashed with SHA3-384 does (section 4, `dev@` versus `dev3@`). SHA-384 sources must go through the migration hook.
> 3. **Imported bcrypt hashes are never upgraded.** After a successful login Kratos re-hashes only if the configured hasher does not "understand" the stored hash (`Strategy.Login` in `selfservice/strategy/password/login.go`), and `Bcrypt.Understands` checks only the `$2` prefix. An Auth0 hash at cost 10 stays at cost 10 forever (section 4, `neel@`), even though Kratos's own default is cost 12. The same holds for Keycloak's Argon2 parameters if you set Kratos's hasher to `argon2`. Forcing an upgrade needs a password change.

Bcrypt also has a hard limit: `CompareBcrypt` rejects passwords longer than 72 bytes before comparing.

## Architecture

The interim architecture while both systems run:

```mermaid
flowchart LR
    subgraph Device["User's device (untrusted)"]
        B["Browser or app"]
    end
    subgraph Old["Old identity provider (being retired)"]
        OLD["Auth0 / Keycloak / Firebase / Cognito: issuer, users, clients"]
    end
    subgraph Apps["Relying parties"]
        A1["App already moved: client_id unchanged, issuer = Hydra"]
        A2["App not yet moved: issuer = old provider"]
        API["APIs: trust both issuers until the last app moves"]
    end
    subgraph Ory["Identity zone"]
        H["Hydra: OAuth 2.0 and OIDC issuer"]
        UI["Login and consent UI"]
        KP["Kratos public API"]
        KA["Kratos admin API, internal only"]
        HOOK["Password migration hook (sources without hash export)"]
    end
    JOB["Migration job: export, convert, import"]
    B --> A1
    B --> A2
    A1 -->|"authorize"| H
    A2 -->|"authorize"| OLD
    H --> UI
    UI --> KP
    KP -->|"users flagged for the hook"| HOOK
    HOOK -->|"check password"| OLD
    JOB -->|"export"| OLD
    JOB -->|"PATCH /admin/identities"| KA
    A1 --> API
    A2 --> API
```

The migration job, the hook and the dual-issuer trust in the APIs are temporary. When the last app has moved and the hook has had its deadline, the old provider is switched off.

### Decision 1: how apps cut over

| Option | How | Pros | Cons |
|---|---|---|---|
| A. Per app (recommended starting point) | Import all users once; then switch apps one at a time to Hydra's issuer, keeping each app's `client_id` and secret (section 6) | Small blast radius; each app can roll back to the old issuer by configuration; the hook spreads load over weeks | Two issuers live at once; APIs must trust both; profile edits must be frozen or synchronised during the overlap |
| B. All apps at once | One maintenance window: import, switch every app, turn on the hook | One issuer at any moment; shortest overlap | Every user logs in again at the same time; a converter bug hits everyone; rollback means switching every app back |
| C. Lazy, user by user, with the old provider as the backend | Leave users in the old provider and authenticate through the hook only, importing profiles without hashes | No hash export needed at all | Login depends on the old provider for as long as anyone has not logged in; you pay for both; for Auth0 and Cognito this is the only route to keep passwords without a support case |

### Decision 2: what happens to `sub`

Downstream apps stored the old provider's subject. Kratos gives every imported identity a new UUID, and Hydra's `sub` is whatever the login UI passes as `subject` when it accepts the login request ([[03 - The Login and Consent Challenge Flow]]); in this book that is the Kratos identity ID ([[09 - Hydra and Kratos Together]]).

| Option | How | Pros | Cons |
|---|---|---|---|
| A. New subject, re-key downstream | Hydra `sub` = Kratos identity ID; each app maps old to new once, using `external_id` from the admin API or a mapping file | Clean model from day one; matches every other chapter | Every app needs a one-off data migration before it switches issuer |
| B. Keep the old subject | The login UI accepts the Hydra login with `subject` = the identity's `external_id` (`auth0|…`, the Cognito `sub`) | No downstream change; apps cannot tell the issuer changed except for `iss` | The subject is a string from a vendor you left; identities created after the migration need a made-up `external_id` in the same shape; everything else in Ory (Keto tuples, logs) uses the Kratos ID, so two IDs circulate forever |
| C. New subject plus the old one as a claim | `sub` = Kratos ID; the consent UI adds `legacy_sub` to the ID token session data | Apps re-key at their own pace; new and old both available | A custom claim to document and later remove; apps must not trust it for anything but the re-key |

Whatever you choose, remember that `iss` changes in every case. An app that keys users by `sub` alone, without `iss`, is about to mix two namespaces ([[02 - ID Tokens and Their Validation]]).

### Decision 3: second factors

| Option | How | Pros | Cons |
|---|---|---|---|
| A. Re-enrol at first login | Import password only; the app requires users who had a second factor in the old system to enrol one in Kratos's settings flow before reaching anything sensitive | Supported path; new secrets, so a leaked export's TOTP seeds become worthless | Until enrolment the account is single-factor; the app must enforce it, since Kratos has no "must enrol" switch ([[08 - MFA, Passkeys and Step-Up in Kratos]]) |
| B. Carry TOTP secrets over through JSON Patch | `PATCH /admin/identities/{id}` with `{"op":"add","path":"/credentials/totp",…}` (section 3 and 5) | Users keep their authenticator app entry; no downgrade window | Undocumented: among credential paths the patch handler denies only `/credentials` itself and `/credentials/oidc/**` (besides `/id` and `/stateChangedAt`; `patch` in `identity/handler.go`), so this works by omission and may stop working in a later release; you must handle TOTP seeds in plaintext; WebAuthn and passkeys were not tested and are bound to the old relying party ID anyway |
| C. Accept single-factor accounts for a while | Import passwords, plan enrolment later | Fastest | A security downgrade for exactly the accounts that had chosen more protection |

WebAuthn credentials and passkeys are bound to the relying party ID, the domain they were registered for ([[07 - Passkeys and WebAuthn]]). If the domain users log in on stays the same, a migrated credential could in principle keep working; open-source Kratos offers no import for them, so plan on re-registration.

### Decision 4: sessions and tokens

Nothing moves. Sessions in the old provider, refresh tokens held by apps and devices, and access tokens signed with the old keys all stay with the old provider. Auth0 says plainly that private keys are not available through its API. Plan for:

- **One login per user per app** when that app switches issuer; apps holding refresh tokens from the old provider must go through authorization again.
- **APIs that trust both issuers** during the overlap: two entries in the validator's issuer list, each with its own JWKS (JSON Web Key Set) URL and its own audience rules ([[10 - Calling APIs with Access Tokens]]). Remove the old one on a date, not "when traffic stops".
- **Logout that ends both** sessions while a user can have one in each system ([[06 - Logout and Why It Is Hard]]).

## Actors and trust boundaries

| Actor | Role | Trusted for | Not trusted for |
|---|---|---|---|
| Old identity provider | Source of users; issuer for apps not yet moved; password oracle for the hook | Its own users' passwords until each has migrated | Anything after its switch-off date; continued availability (vendors retire tenants) |
| Migration job | Export, convert, import | Doing exactly what the reviewed script says | Keeping export files: they hold every hash and, for Keycloak and Auth0, TOTP seeds |
| Kratos admin API | Import, inspection, side-door patches | Whatever its caller asks; it has no authentication ([[10 - Admin APIs and Identity Management]]) | Being reachable from anything but the job and the admin console |
| Hook endpoint | Checks a password against the old provider | "Match" or "no match" for one account, resolved by `external_id` | Being reachable by anything but Kratos; it sees plaintext passwords, wrong ones included |
| Hydra | The new issuer | Issuing tokens for moved apps with unchanged `client_id`s | Validating tokens from the old issuer: that is the API's job |
| Apps and APIs | Relying parties | Choosing when to switch | Assuming `sub` stays the same without a decision |
| Mallory (attacker) | Credential stuffing, a stolen export, a lookalike login page during the switch | Nothing | |

Five trust boundaries matter:

1. **Old provider to migration job.** The export file is the most valuable artefact in the project: hashes, verified addresses and, from Keycloak, TOTP seeds in plaintext (section 1 shows priya's seed in the export). Encrypt it, keep it off laptops and tickets, delete it after import. Auth0's PGP requirement exists for this reason.
2. **Job to Kratos admin.** The import writes every credential and vouches for every "verified" address ([[04 - JIT Provisioning, Account Linking and Domain Claiming]]).
3. **Kratos to hook to old provider.** Plaintext passwords cross twice. For Cognito the hook calls `AdminInitiateAuth` with `ADMIN_USER_PASSWORD_AUTH` (or `InitiateAuth` with `USER_PASSWORD_AUTH`, "the password sent directly in the request", [InitiateAuth](https://docs.aws.amazon.com/cognito-user-identity-pools/latest/APIReference/API_InitiateAuth.html)), which needs that flow enabled on an app client. Every wrong guess reaches the old provider and counts towards its lockout ([[10 - Threat Model - LDAP-Connected Enterprises]]).
4. **Apps to two issuers.** An app moved to Hydra must stop accepting tokens from the old issuer for its own login. APIs accept both, deliberately and temporarily.
5. **Users to two login pages.** For weeks, two legitimate login pages exist. Mallory benefits from the confusion; announce the new hostname and keep the old provider's branding off the new page.

## Request flow

### An app switches issuer

```mermaid
sequenceDiagram
    participant B as Browser (Asha)
    participant A as App grafana.example.com
    participant H as Hydra auth.example.com
    participant U as Login UI
    participant K as Kratos
    B->>A: GET / (old session from the old provider expired or cleared)
    A-->>B: 302 to auth.example.com/oauth2/auth?client_id=grafana (same client_id as before)
    B->>H: GET /oauth2/auth?client_id=grafana&...
    H-->>B: 302 to login UI with login_challenge
    B->>U: GET /login?login_challenge=...
    U-->>B: 303 to a Kratos login flow
    B->>K: POST /self-service/login (identifier, password)
    Note over K: imported hash verified, re-hashed if Kratos does not understand it
    K-->>B: 303 back to the login UI with ory_kratos_session
    U->>H: PUT /admin/oauth2/auth/requests/login/accept (subject per decision 2)
    H-->>B: 302 to consent, then to grafana callback with code
    A->>H: POST /oauth2/token (client_id grafana, old secret)
    H-->>A: ID token with iss = auth.example.com, sub per decision 2
```

If `client_id`, secret and redirect URI moved with it, the app's configuration changes only where it names the provider: the issuer URL, or its authorization, token and JWKS URLs. Hydra's admin API accepts a chosen `client_id` and `client_secret` on `POST /admin/clients` (`CreateClient` in `client/handler.go` keeps a supplied ID and secret; only dynamic registration refuses them), and stores the secret hashed (`CreateClient` in `persistence/sql/persister_client.go`). You therefore need the old secret in plaintext. Hosted providers usually let administrators read client secrets; check yours, and if it does not, rotate the secret in the app at switch time.

### A user whose password could not be exported

As in [[09 - Migrating a Legacy Session App to Ory]]: Kratos finds `use_password_migration_hook: true`, posts the typed password and the `external_id` (through a Jsonnet body template, which sees all request headers, unfiltered by `header_allowlist`, and all cookies) to the hook, and stores its own hash after `{"status":"password_match"}`. For Cognito the hook resolves the user by the `sub` it stored as `external_id` and asks Cognito to authenticate.

> [!question] Verify against current documentation
> If a Cognito user has MFA enabled, `InitiateAuth` answers with an MFA challenge instead of tokens. Whether a challenge implies that the password was correct is Cognito's behaviour to confirm in a test pool before you treat it as `password_match`. The hook must never complete the MFA step on the user's behalf.

## Where each decision lives

| Decision | Before | During the overlap | After |
|---|---|---|---|
| Who is this (identity) | Old provider's user ID | Kratos `identity.id`; old ID in `external_id` | Kratos `identity.id` |
| Is this the person (authentication) | Old provider | Kratos; for hook-flagged users Kratos asks the old provider once | Kratos only |
| Which credential store | Old provider | Kratos hashes (some imported, some upgraded), old provider for users not yet migrated | Kratos only |
| Second factor | Old provider | Kratos after re-enrolment or a carried-over TOTP secret (decision 3) | Kratos |
| Which issuer an app trusts | Old provider | Per app: old or Hydra | Hydra |
| Which issuers an API trusts | Old provider | Both, explicitly | Hydra |
| `sub` in ID tokens | Old provider's ID | Decision 2 | Decision 2 |
| May this person do this (authorization) | App, often from the old provider's roles or claims | App; roles re-created in Kratos `metadata_public` or Keto ([[07 - Fine-Grained Permissions with Keto]]) | App |

> [!info] Standard versus implementation
> No standard covers moving users between identity providers. The export formats are each vendor's own; the import body, the hash prefixes, the password migration hook and the JSON Patch behaviour are Kratos's. The standards involved are the ones the apps already speak: OIDC discovery and ID token validation for the issuer switch, and RFC 6749 client authentication for the moved clients ([[02 - Roles, Clients and Client Authentication]]).

## Storage

| Store | Contents | Value to an attacker | Protection |
|---|---|---|---|
| Export files | Profiles, hashes, verified flags, for Keycloak and Auth0 TOTP seeds; Firebase's signer key alongside | Offline cracking of every password; live second factors | Encrypted at rest, one controlled host, deleted after import and after the TOTP decision |
| Firebase project hash parameters | Signer key and salt separator | Required to crack Firebase hashes; Firebase calls them sensitive | Treat as a secret; they end up inside every `$firescrypt$` string, so Kratos's database now holds them too |
| Kratos database | Identities with `external_id`, imported hashes until each user logs in, hook flags, carried-over TOTP secrets | As in pattern 01 ([[12 - Kratos Persistence and Database Model]]) | As in pattern 01; imported hashes of users who never log in stay at the old strength |
| Hydra database | Moved clients (secrets hashed), new signing keys | Client impersonation if secrets leak elsewhere | [[10 - Hydra Configuration, Database and Deployment]] |
| Old provider | Everything, until deleted | Everything | Delete the tenant or realm at the end, after confirming the export is no longer needed |
| Mapping file (old ID to Kratos ID) | IDs only | Low | Keep it: it is how apps re-key under decision 2A |

## Verifying the pattern

The verification script (`demos/05-patterns/10-vendor-migration/`, Python 3.13 standard library) does this:

1. Starts a real **Keycloak 26.8.2** (`quay.io/keycloak/keycloak:26.8.2`, port 23500) and creates realm `acme`: Asha with the default hashing, then a realm password policy `hashAlgorithm(pbkdf2-sha512)` and Ravi, Kabir with only a GitHub link, and Priya with a password and a TOTP credential. It stops Keycloak and runs `kc.sh export` in a second container against the same data volume, as Keycloak's guide requires.
2. Adds three samples from other sources: **Firebase**'s own published example from the `firebase/scrypt` repository README (project parameters, salt `42xEC+ixf3L2lw==`, hash and password `user1password`; only the email address is ours), an **Auth0**-style bcrypt hash at cost 10 generated with `htpasswd` (which writes `$2y$`; relabelled `$2b$`, the same algorithm), and a **Cognito** user without a hash, served by a toy hook (`cognito_stub.py`, port 23505) that stands in for `AdminInitiateAuth`. Two control records test the SHA-384 trap and one deliberately keeps Keycloak's padded base64.
3. Converts and imports everything into **Kratos v26.2.0** (ports 23501 and 23502) in one batch, tries the unsupported imports, logs each user in through the API flow with a wrong and a right password, and prints the stored hash before and after.
4. Moves an OAuth client called `grafana` to **Hydra v26.2.0** (ports 23503 and 23504) with its old secret.

The conversion for Keycloak, from `drive.py` (its docstring omitted):

```python
def keycloak_to_phc(cred):
    secret, data = json.loads(cred["secretData"]), json.loads(cred["credentialData"])
    alg, it = data["algorithm"], data["hashIterations"]
    if alg == "argon2":
        p = {k: v[0] for k, v in data["additionalParameters"].items()}
        if p["type"] != "id" or p["version"] != "1.3":
            raise ValueError(f"unsupported argon2 variant {p}")
        return (f"$argon2id$v=19$m={p['memory']},t={it},p={p['parallelism']}"
                f"${unpad(secret['salt'])}${unpad(secret['value'])}")
    if alg in ("pbkdf2-sha512", "pbkdf2-sha256", "pbkdf2"):
        digest = {"pbkdf2-sha512": "sha512", "pbkdf2-sha256": "sha256", "pbkdf2": "sha1"}[alg]
        dk = base64.b64decode(secret["value"])
        return f"$pbkdf2-{digest}$i={it},l={len(dk)}${unpad(secret['salt'])}${unpad(secret['value'])}"
    raise ValueError(f"unsupported Keycloak algorithm {alg}")
```

Argon2 version `1.3` is `0x13`, which is the `v=19` Kratos expects (`decodeArgon2idHash` rejects any other version). Firebase needs no decoding: `$firescrypt$ln=<mem_cost>,r=<rounds>,p=1$<salt>$<hash>$<salt separator>$<signer key>`, all as exported, in padded base64.

> [!warning] Toy code
> The Cognito hook keeps one user in memory, the hook key and Hydra secret are constants, Keycloak runs in `start-dev` mode with the admin password `admin`, and Kratos and Hydra run with `--dev`. The script shows the joints of the migration, not production code.

Run it with `demos/05-patterns/10-vendor-migration/run.sh` (Docker or Podman; Podman users set `DOCKER_HOST` to the Podman socket; `ORY_BIN` points at the Kratos and Hydra binaries). Captured on 2026-11-29 with Keycloak 26.8.2, Kratos and Hydra v26.2.0 and Python 3.13.5:

```text
run on 2026-11-29 with quay.io/keycloak/keycloak:26.8.2, kratos and hydra built from the v26.2.0 tag, Python 3.13.5
== 0. A source system: Keycloak with realm acme
  keycloak: create realm acme: HTTP 201
  keycloak: add GitHub identity provider (dummy credentials): HTTP 201
  keycloak: user asha, password, default hashing: HTTP 201
  keycloak: realm password policy hashAlgorithm(pbkdf2-sha512): HTTP 204
  keycloak: user ravi, password: HTTP 201
  keycloak: user kabir, GitHub link only, email unverified: HTTP 201
  keycloak: user priya, password and TOTP (partial import): HTTP 200
  kc.sh export --dir /export --realm acme --users realm_file -> acme-realm.json
== 1. Source records and their conversion
  keycloak     asha@example.com     verified=True  argon2 i=5 {"hashLength": "32", "memory": "7168", "type": "id", "version": "1.3", "parallelism": "1"}-> argon2id$v=19$m=7168,t=5,p=1$...
  keycloak     kabir@example.com    verified=False federated github userId=583231 -> oidc credential
  keycloak     priya@example.com    verified=True  otp credential (totp, secret in export: JBSW...) -> not in the import body (section 3); pbkdf2-sha512 i=210000 -> pbkdf2-sha512$i=210000,l=64$aQDgMwTkO3JbOgIVkvoCBQ$...
  keycloak     ravi@example.com     verified=True  pbkdf2-sha512 i=210000 -> pbkdf2-sha512$i=210000,l=64$kMJWsKTrN/MTFh9sqWM+pw$...
  firebase     meera@example.com    verified=False SCRYPT rounds=8 mem_cost=14 + project signer key -> $firescrypt$ln=14,r=8,p=...
  auth0        neel@example.com     verified=True  bcrypt cost 10 -> imported as is
  cognito      lata@example.com     verified=True  no hash export -> use_password_migration_hook
  custom       dev@example.com      verified=True  PBKDF2-HMAC-SHA-384 (SHA-2) from a custom system -> $pbkdf2-sha384$
  control      dev3@example.com     verified=True  control: the same password hashed with PBKDF2-HMAC-SHA3-384, labelled $pbkdf2-sha384$
  keycloak-bug padded@example.com   verified=True  asha's argon2 hash converted WITHOUT stripping base64 padding

== 2. Import: one batch PATCH /admin/identities
  HTTP 200
    asha@example.com     -> created  external_id=4d86771a-113e-4e75-b090-a03077fad031
    kabir@example.com    -> created  external_id=86deeb92-8a32-4ef5-8b2d-4499b4a29891
    priya@example.com    -> created  external_id=f1592c2f-cb93-4392-b110-3b8ac3eaa2d4
    ravi@example.com     -> created  external_id=07ba7bcd-8a95-4385-abdd-648c54adc457
    meera@example.com    -> created  external_id=kYi4EvWQlQTKSfnJ3dRSP6IH3ed2
    neel@example.com     -> created  external_id=auth0|65f0c1d2e3a4b5c6d7e8f901
    lata@example.com     -> created  external_id=3c1d9a52-7f0e-4b6a-9d2e-5a8b1c0f4e77
    dev@example.com      -> created  external_id=c-42
    dev3@example.com     -> created  external_id=c-43
    padded@example.com   -> created  external_id=bug-1
  kabir's oidc identifiers: ['github:583231']

== 3. What the import body does not accept, and one side door
  POST /admin/identities with credentials.totp: HTTP 400 json: unknown field "totp"
  POST /admin/identities with the old user's id: HTTP 400 json: unknown field "id"
  JSON Patch add /credentials/totp (priya's Keycloak TOTP secret): HTTP 200 credentials now: ['password', 'totp']
  JSON Patch remove /credentials: HTTP 400 patch includes denied path: /credentials

== 4. First login through Kratos (API flow), then the stored hash
  asha@example.com     wrong=400 right=200 session issued
                       stored before: $argon2id$v=19$m=7168,t=...  after: $2a$12$YQVCVP9t//Kc7FoWc...
  ravi@example.com     wrong=400 right=200 session issued
                       stored before: $pbkdf2-sha512$i=210000,...  after: $2a$12$0gdrts5EpooFck7GD...
  priya@example.com    wrong=400 right=200 session issued
                       stored before: $pbkdf2-sha512$i=210000,...  after: $2a$12$7fkG355E32Sx9yPhf...
  meera@example.com    wrong=400 right=200 session issued
                       stored before: $firescrypt$ln=14,r=8,p=...  after: $2a$12$Lgzvv6TI87kv/F.Np...
  neel@example.com     wrong=400 right=200 session issued
                       stored before: $2b$10$cD866k6EB5.2ECB9F...  after: $2b$10$cD866k6EB5.2ECB9F...
  lata@example.com     wrong=400 right=200 session issued
                       stored before: no hash, use_password_migration_hook=true  after: $2a$12$ypcBQVXZhRyxztvrH...
  dev@example.com      wrong=400 right=400 The provided credentials are invalid, check for spelling mistakes in your password or username, email address,
                       stored before: $pbkdf2-sha384$i=10000,l...  after: $pbkdf2-sha384$i=10000,l...
  dev3@example.com     wrong=400 right=200 session issued
                       stored before: $pbkdf2-sha384$i=10000,l...  after: $2a$12$.GHrE2I9HufyTIoYU...
  padded@example.com   wrong=400 right=400 The provided credentials are invalid, check for spelling mistakes in your password or username, email address,
                       stored before: $argon2id$v=19$m=7168,t=...  after: $argon2id$v=19$m=7168,t=...

== 5. Second login: no more hook calls; priya now needs her migrated TOTP for AAL2
  lata@example.com     right=200 session issued  stored: $2a$12$ypcBQVXZhRyxztvrH...
  asha@example.com     right=200 session issued  stored: $2a$12$YQVCVP9t//Kc7FoWc...
  priya after password: session aal=aal1, whoami -> session_aal2_required
  priya submits a code from her existing authenticator app: HTTP 200 aal=aal2

== 6. OAuth clients: keep client_id and secret, change the issuer
  POST /admin/clients client_id=grafana with the old secret: HTTP 201 client_id=grafana
  token request with the old secret: HTTP 200 token_type=bearer
  new issuer: http://127.0.0.1:23503 (the old one was http://127.0.0.1:23500/realms/acme)

== 7. Calls the password migration hook received
  [hook] external_id=3c1d9a52-7f0e-4b6a-9d2e-5a8b1c0f4e77 identifier=lata@example.com -> AdminInitiateAuth(username=lata) -> no match
  [hook] external_id=3c1d9a52-7f0e-4b6a-9d2e-5a8b1c0f4e77 identifier=lata@example.com -> AdminInitiateAuth(username=lata) -> password_match
```

### Reading the output

- **Section 0 and 1, a real Keycloak export.** Keycloak 26.8.2 hashed Asha with `argon2`: Argon2id, 5 iterations, 7,168 KiB of memory, parallelism 1, a 32-byte hash. After the policy change it hashed Ravi and Priya with `pbkdf2-sha512` at 210,000 iterations, the documented FIPS default. Existing hashes did not change when the policy changed, so one realm export can hold several algorithms; the converter must branch per credential, not per realm. Priya's TOTP seed sits in the export file in plaintext. Kabir's GitHub link became an `oidc` credential.
- **Section 2, one batch, ten records, four sources.** All ten were created and each kept its old ID as `external_id`. Kabir's link is stored as `github:583231`, the identifier Kratos's GitHub provider will look up when he signs in, provided the subject Keycloak stored is the same value Kratos's provider uses (Kratos's GitHub provider uses GitHub's numeric user ID, [[07 - Social Sign-In and Account Linking]]).
- **Section 3, the edges of the import API.** A `totp` credential and an `id` field were refused by the strict decoder. A JSON Patch that adds `/credentials/totp` was accepted, while one that touches `/credentials` itself was refused: the deny list is exact, not a prefix.
- **Section 4, first logins.** Keycloak's Argon2 and PBKDF2 hashes, Firebase's modified scrypt and the hook all verified the right password, rejected a wrong one, and were replaced with Kratos's bcrypt at cost 12 (`$2a$12$`). The Auth0 hash verified too, but stayed `$2b$10$`: Kratos understands bcrypt, so it never upgrades it. `dev@` shows the SHA-384 trap: a correct password, rejected, because Kratos computed PBKDF2 with SHA3-384; `dev3@`, hashed with SHA3-384 under the same label, logged in. `padded@` holds Asha's real hash with base64 padding left in: imported fine, never verifies. Both failures look exactly like a user typing the wrong password.
- **Section 5, after migration.** Lata's second login made no hook call (section 7 shows exactly two calls, both from section 4). Priya's password session was `aal1` and `whoami` answered `session_aal2_required`, because she now has a TOTP credential and `session.whoami.required_aal` defaults to `highest_available`; a code computed from her old Keycloak seed raised the session to `aal2`. Her authenticator app entry still works.
- **Section 6, the client moves, the issuer changes.** Hydra accepted `client_id=grafana` with the old secret and issued a token for it. The app's configuration change is the issuer URL.
- **Section 7, the hook saw a wrong password too.** The first call was the wrong-password attempt from section 4. Every wrong guess reaches the old provider.

The second run matched the first except for the Keycloak user IDs, salts and hashes, the Auth0-style bcrypt hash (generated with a fresh salt on each run) and Kratos's bcrypt hashes, which are random.

## Failure modes and fallbacks

| Failure | What users see | Safe fallback | Unsafe fallback to avoid |
|---|---|---|---|
| Converter produces a well-formed but wrong hash (padding, digest, parameter order) | "Credentials are invalid" for the right password; indistinguishable from typos (section 4) | Test-login a sample of real accounts per source format before the bulk import (a test account per format with a known password); watch the failed-login rate per `metadata_admin.migrated_from` after go-live | Telling users to reset; widening lockout thresholds |
| A source format Kratos does not support or mislabels (SHA-384 PBKDF2, a vendor pepper) | Same as above | Route those users through the migration hook against the old system | Inventing a prefix that "looks right" |
| No hash export (Cognito, Auth0 without a support case) | Users not yet migrated depend on the old provider | Hook with a deadline; recovery for the remainder after it | Answering `password_match` without checking, or importing a random password and emailing it |
| Old provider rate-limits or locks accounts because of hook traffic | Logins fail in bursts | Spread cutovers (decision 1A); a circuit breaker in the hook that answers `503` quickly | Retrying harder |
| Social logins create duplicate accounts | Users see an empty account after "Sign in with Google" | Import `oidc` links with subjects; check whether the provider issues pairwise subjects per client (Microsoft's `sub` "is unique to an application ID", [ID token claims reference](https://learn.microsoft.com/en-us/entra/identity-platform/id-token-claims-reference)), and use the same client registration or a stable claim | Linking by email automatically ([[04 - JIT Provisioning, Account Linking and Domain Claiming]]) |
| An app switched issuer but keys users by `sub` alone | New empty profiles, or worse, collisions | Decision 2, chosen and tested per app before its switch | Switching first and reconciling later |
| An API trusts only one issuer during the overlap | `401` for half the clients | Two issuers configured, each with its own JWKS and audience | Disabling validation "for the migration" |
| Second factors dropped at import | Accounts silently single-factor | Decision 3 A or B, enforced before sensitive actions | Leaving it to users |
| TOTP side door stops working after an upgrade | Patch returns `400`, or patched credentials ignored | Re-test section 3 on every Kratos upgrade before relying on it; fall back to re-enrolment | Assuming undocumented behaviour is stable |
| Imported weak hashes stay weak (bcrypt cost 10 forever, users who never log in) | Nothing visible | Track identities by hash prefix; force a password change or recovery for old prefixes after a deadline | Assuming "Kratos re-hashes on login" covers every case |
| Export file leaks | Nothing visible | Rotate: deadline for password change, TOTP re-enrolment for anyone whose seed was exported | Keeping the export "in case" |

## Implementation checklist

- [ ] Inventory per source: user count, credential types, hash algorithms present (per credential, not per tenant), social providers and their subject format, second-factor types, OAuth clients with redirect URIs and secrets, APIs that validate the old issuer's tokens.
- [ ] Export obtained by the vendor's supported route (Auth0 support case or bulk export, `kc.sh export` with nodes stopped, `firebase auth:export` with the Editor or Owner role, Cognito `ListUsers`), stored encrypted on one host.
- [ ] Converter per format with unit tests against known passwords, including Kratos's base64 flavour per prefix; SHA-384 PBKDF2, peppered and unknown formats routed to the hook.
- [ ] Every identity imported with `external_id` = old user ID and `metadata_admin.migrated_from` = source; batches of at most 1,000; every per-item result read ([[10 - Admin APIs and Identity Management]]).
- [ ] Verified addresses imported only where the source had verified them.
- [ ] Social links imported as `oidc` credentials with provider IDs that match Kratos's configuration.
- [ ] Decision 2 (`sub`) made and written down; each app's re-key plan tested before its switch.
- [ ] Decision 3 (second factors) made; if TOTP is carried over, the side door re-tested on the exact Kratos version, and the seeds deleted afterwards.
- [ ] Hydra clients created with the old `client_id`s, secrets and redirect URIs; per-app switch is an issuer change only.
- [ ] APIs configured for both issuers with an end date.
- [ ] Hook (if any): internal only, API key or mutual TLS, resolves by `external_id`, logs no bodies, fails fast, has a removal date.
- [ ] Cutover order and rollback per app written down; logout ends both sessions during the overlap.
- [ ] End: hook disabled, remaining flagged identities sent to recovery, export files destroyed, old issuer removed from APIs, old tenant or realm deleted.

## Security review checklist

| Check | How to verify | Why |
|---|---|---|
| Export files destroyed | Check the job host, buckets and tickets after import | Hashes and TOTP seeds in one file |
| Converter correctness per format | Test-login one known account per format; compare failed-login rates by `migrated_from` | Section 4: wrong conversions look like typos |
| No SHA-2-384 or SHA-2-224 PBKDF2 imported under Kratos's labels | Search imported hashes for `$pbkdf2-sha384$` and `$pbkdf2-sha224$` | They mean SHA-3 in Kratos |
| Weak imported hashes tracked | Count identities by hash prefix and bcrypt cost | Kratos does not upgrade bcrypt cost |
| Second factors not silently dropped | Compare MFA-enrolled users in the source with Kratos identities that have `totp` or `webauthn` | Decision 3 |
| Hook unreachable except from Kratos; resolves by `external_id` | Connect from an unrelated pod; test with a reused address | Password oracle and takeover path |
| Moved apps reject the old issuer for login | Present an ID token from the old issuer to a moved app | An app accepting both issuers lets the old system log users in after switch-off |
| APIs' dual trust has an end date | Read the validator configuration | Old keys stay trusted forever otherwise |
| Social links resolve to the right identity | Sign in with each linked provider for a test user | Duplicate accounts, or links to the wrong identity |
| Admin API unreachable from outside | As in pattern 01 | The import path writes every credential |

## In the homelab

The homelab does not run a hosted identity provider today: Grafana and Airflow keep their own local users, and vmui has no login. Those tools move to single sign-on, not through a user import ([[09 - Grafana and Airflow via OIDC]]), and whether any local accounts are recreated in Kratos is a capstone decision ([[03 - Capstone Identity Schema and Data Model]]). The Keycloak used in Module 06's labs is local and disposable. Nothing in the homelab was read or changed for this pattern.

## When to use this pattern

| Situation | Use |
|---|---|
| Users and OAuth clients live in Auth0, Keycloak, Firebase Authentication, Cognito or an in-house login service | This pattern |
| Your own app has its own users table and session cookie | [[09 - Migrating a Legacy Session App to Ory]] |
| Users live in a directory that stays authoritative | Federation or sync ([[09 - Sync vs Federation vs Authenticating Against LDAP]]) |
| The old provider will keep running as a corporate IdP | Federate it into Kratos as an OIDC provider instead of migrating users ([[05 - Enterprise SSO with SAML and OIDC]]) |
| A handful of users | Recreate accounts and let users set passwords through recovery |

## Key takeaways

- Leaving an identity provider moves four things: identities and credentials, social links, OAuth clients with their issuer, and the `sub` other systems stored. Only the first is a data copy.
- What you can take depends on the vendor: Keycloak and Firebase export hashes you can convert; Auth0 exports hashes only through a gated support case; Cognito exports none, so its users go through the password migration hook.
- Open-source Kratos v26.2.0 imports `password`, `oidc` and `saml` credentials, never your old IDs; keep those in `external_id`.
- Wrong conversions fail silently: padded base64 and SHA-2-384 PBKDF2 both import with `201` and then reject the right password. Test a known account per format.
- Kratos upgrades imported hashes only when its hasher does not understand them; bcrypt from Auth0 keeps its cost.
- TOTP secrets can be carried over through an undocumented JSON Patch path; re-enrolment is the supported route.
- Hydra can keep each app's `client_id` and secret, so a per-app cutover is an issuer change; APIs trust both issuers for a fixed period.

## Common misconceptions

- **"Kratos re-hashes every imported password on first login."** Only when its configured hasher does not understand the format. Bcrypt at cost 10 stays at cost 10 (section 4).
- **"If the import returned 201, the hash is right."** The import checks the prefix only. Section 4 shows two hashes that imported and never verify.
- **"We can keep our users' IDs."** Not as Kratos IDs. You can keep them as `external_id`, and as Hydra's `sub` if you choose decision 2B.
- **"Cognito will give us the hashes if we ask."** Its API has no field for them; plan for the hook.
- **"Social users will just sign in again and be linked."** Only if their links were imported with the subject the new provider configuration will see; pairwise subjects change per client.
- **"MFA cannot be migrated to open-source Kratos."** Not through the import body, but section 3 and 5 carried a TOTP secret over through JSON Patch. Whether to rely on undocumented behaviour is a decision, not a given.
- **"Switching issuer is a DNS change."** Every relying party validates `iss`, every API pins JWKS, and every refresh token dies.

## Self-check questions

1. Name the four things that move when you leave an identity provider, and say which one is a pure data copy.
2. Why did `padded@example.com` import successfully and still fail to log in, and how would you have caught it before go-live?
3. A custom system stored PBKDF2-HMAC-SHA-384 hashes. What happens if you import them as `$pbkdf2-sha384$`, and what should you do instead?
4. After migration, Neel's hash is still `$2b$10$`. Why, and what would make it cost 12?
5. Which source in the table forces the password migration hook, and what does the hook call?
6. A Grafana instance stored users by `sub`. Describe two ways to switch it to Hydra without creating duplicate profiles.
7. Why must APIs trust two issuers during a per-app cutover, and what goes wrong if the moved app itself keeps trusting the old issuer for login?

> [!success]- Answers
> 1. Identities and credentials; social links; OAuth clients and the issuer they trust; the `sub` downstream systems stored. Only identities and credentials are a data copy, and only when the vendor allows it.
> 2. Kratos checks the prefix at import time but decodes Argon2 hashes with unpadded strict base64 at login, so the padded value never matches. A test login with one known account per source format, before the bulk import, would have shown the right password failing.
> 3. Kratos computes PBKDF2 with SHA3-384 for that label, so the right password never verifies (section 4, `dev@`). Route those users through the password migration hook against the old system, which can check SHA-2-384.
> 4. Kratos re-hashes after login only when the configured hasher does not understand the stored hash; the bcrypt hasher understands any `$2` hash regardless of cost. A password change through the settings or recovery flow writes a new hash at Kratos's cost.
> 5. Amazon Cognito, because its API returns no password hashes. The hook resolves the user from the `sub` stored as `external_id` and calls `AdminInitiateAuth` (`ADMIN_USER_PASSWORD_AUTH`) or `InitiateAuth` (`USER_PASSWORD_AUTH`).
> 6. Re-key Grafana's users from old `sub` to Kratos identity ID using the mapping (decision 2A), or have the login UI use `external_id` as Hydra's subject so Grafana sees the old `sub` (decision 2B). Option C adds the old ID as a claim and lets the app re-key itself.
> 7. Clients and APIs move at different times, so tokens from both issuers are legitimately in flight. A moved app that still accepts the old issuer for login can be logged into through the old system after it was meant to be retired, including by accounts disabled only in Kratos.

## Exercises

1. Extend `drive.py` to read an Auth0-style NDJSON export with an `identities[]` array and turn `google-oauth2|…` entries into `oidc` links for a provider with ID `google`.
2. Add a check to the import job that refuses `$pbkdf2-sha224$` and `$pbkdf2-sha384$` hashes unless they were produced with SHA-3, and routes them to the hook.
3. Write a report query against the Kratos admin API that lists identities by hash prefix and bcrypt cost, and plan the forced password change for the weakest group.
4. Change the demo's Hydra client to an authorization-code client and add a login UI that implements decision 2B (subject = `external_id`); compare the ID token's `sub` with the Keycloak user ID.
5. Repeat section 3's JSON Patch with a WebAuthn credential exported from Keycloak and record what Kratos does. Do not rely on the result without a browser test.

## What changed in your mental model?

Before: migrating identity providers means exporting users and importing them. After: users are one of four things that move, and the hardest ones are the trust relationships: links to social providers, clients that trust an issuer, APIs that pin its keys, and subjects stored all over your systems. The data copy has traps of its own, because a hash that imports is not a hash that verifies. Each vendor decides what you may take, and Cognito decides you may take nothing but profiles.

## Can you explain this to a teammate?

Your team plans to leave Auth0 "next sprint, it's just an export". In two minutes, using the source table, decision 2 and section 4 of the run, explain what the export does and does not contain, what the support case requires, what happens to `sub` and to refresh tokens, and why a test login per hash format comes before the bulk import.

## Red-team this design

> The team exports Keycloak with `kc.sh export` while the cluster keeps serving, copies the JSON to a shared drive, and converts every hash by concatenating Keycloak's fields with `$` separators. They import 40,000 users in one request with plaintext initial passwords for users whose hash failed to convert. Social links are skipped "because users can link again by email". Hydra gets new client IDs for every app. APIs are switched to Hydra's issuer on day one. TOTP is dropped and the old realm is deleted the same evening.

What can go wrong?

> [!success]- Discussion
> - **Export while serving:** Keycloak's guide says consistency is not guaranteed unless all nodes are stopped; users changed during the export are imported in an old state.
> - **Shared drive:** hashes and plaintext TOTP seeds for every user in a file many people can read.
> - **Naive concatenation:** padded base64 and Keycloak's parameter layout produce hashes that import and never verify; nobody test-logged a known account.
> - **One request, plaintext passwords:** the handler allows 1,000 identities with hashes and 200 with plaintext per batch, and warns about timeouts; plaintext initial passwords must reach users somehow, usually by email.
> - **No social links, linking by email:** duplicate accounts for everyone who used GitHub, or automatic linking by an unverified email, which is an account takeover path.
> - **New client IDs:** every app needs a configuration change at the same moment, so the per-app cutover becomes a big bang.
> - **APIs switched on day one:** every app still on Keycloak gets `401` from every API.
> - **TOTP dropped and realm deleted:** users who relied on a second factor are single-factor, with no way back and no export left to re-plan from.

## Common interview and system-design question

*"We need to move 2 million users off a hosted identity provider without forcing a password reset. How?"* A strong answer starts with an inventory per source format and the vendor's export policy, and splits users into those with importable hashes, those needing a just-in-time check against the old provider, and leftovers who will recover by email. It names the stable join key (the old user ID kept as an external ID), batch imports with per-item error handling, and a test login per hash format. It then covers what is not a data copy: social provider links and their subject formats, OAuth clients (keep `client_id`s if the new server allows it), the `sub` change for relying parties with a chosen mapping strategy, APIs trusting both issuers for a fixed window, and the loss of sessions and refresh tokens. Strong candidates raise second factors (re-enrol or carry over, and the security cost of each), hash strength after import, the danger of the export file, and a decommissioning plan with dates.

## What to build next

Read [[11 - CLI and Automation Access]] for the clients this pattern did not cover: command-line tools and CI (continuous integration) pipelines. For the Kratos side, the import and hook mechanics are in [[10 - Admin APIs and Identity Management]]; for Hydra clients, [[02 - Clients, Redirect URIs, Scopes and Lifetimes]]. The threat model behind the hook is [[10 - Threat Model - LDAP-Connected Enterprises]].

**Next:** [[11 - CLI and Automation Access]]
