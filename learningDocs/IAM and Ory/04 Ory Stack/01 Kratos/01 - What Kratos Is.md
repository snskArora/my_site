#iam-ory #ory-stack #kratos

# What Kratos is

> [!abstract] What you will learn
> - What Ory Kratos is: a headless identity server that owns identities, credentials, self-service flows and sessions, and leaves every pixel of the user interface to you.
> - Why "a users table with a password column" grows into a system of twenty-odd tables, and which of those problems Kratos takes off your hands.
> - The four building blocks you will meet in every Kratos chapter: identities, credentials, flows and sessions, plus the courier that sends email and SMS.
> - The split between Kratos's public API (for browsers and apps) and its admin API (for your backend), and why the admin API must never be reachable from the internet.
> - What Kratos actually writes to its database after one registration and one login, captured from a real v26.2.0 instance.
> - What Kratos does not do, and when Kratos is the wrong tool.

## The problem

Every application starts with the same table:

```sql
CREATE TABLE users (id SERIAL PRIMARY KEY, email TEXT UNIQUE, password_hash TEXT);
```

Then the requirements arrive. Hash passwords with a slow, salted algorithm and re-hash when the parameters change ([[05 - Passwords Done Right]]). Check new passwords against breach lists. Verify that the email address belongs to the person who typed it. Let people reset forgotten passwords without letting attackers take over accounts ([[06 - Recovery and Verification]]). Add TOTP codes (time-based one-time passwords from an authenticator app), then passkeys, then "Sign in with GitHub" with account linking. Keep sessions, list them, revoke them, expire them ([[04 - Sessions in Depth]]). Protect every form against CSRF ([[06 - CSRF]]) and every error message against account enumeration. Support a mobile app that cannot use cookies. Each of these is a small project with its own security pitfalls, and each one touches the `users` table.

Kratos is Ory's answer: a separate server that owns all of that, exposed as an API. Your application stops storing credentials at all. It asks Kratos "who is this request from?" and gets back an identity, or a 401.

## The mental model

Kratos is **headless**: it has no login page. It implements the logic, the state and the security checks of every account-related interaction, and returns them as JSON (or redirects) for your user interface to render.

```mermaid
flowchart LR
    subgraph Yours["Your code"]
        UI["Login and account UI"]
        BE["Your backend"]
    end
    subgraph Kratos["Ory Kratos"]
        PUB["Public API :4433"]
        ADM["Admin API :4434"]
        DB[("Database: identities, credentials, flows, sessions, courier queue")]
    end
    B["Browser or native app"] -->|"self-service flows, whoami"| PUB
    UI -->|"fetch flow, render nodes"| PUB
    BE -->|"whoami with the user's cookie or token"| PUB
    BE -->|"create, import, update, delete identities and sessions"| ADM
    PUB --- DB
    ADM --- DB
    Kratos -->|"courier: email and SMS"| M["SMTP server or HTTP gateway"]
```

The vocabulary comes from [[03 - Users, Identities, Accounts and Sessions]], and Kratos uses it precisely:

| Kratos concept | What it is | Chapter |
|---|---|---|
| **Identity** | One person (or other subject) known to Kratos: a UUID Kratos chooses, a schema ID, **traits** (profile data the user can edit, validated by a JSON Schema), **metadata** (admin-controlled data), verifiable and recovery addresses, and a state (`active` or `inactive`) | [[02 - Identity Schemas and Traits]] |
| **Credentials** | The ways an identity can authenticate, one entry per method: `password`, `code` (one-time codes by email or SMS), `oidc` (social sign-in), `totp`, `lookup_secret` (recovery codes), `webauthn`, `passkey` | [[04 - Registration and Login]], [[07 - Social Sign-In and Account Linking]], [[08 - MFA, Passkeys and Step-Up in Kratos]] |
| **Self-service flow** | A short-lived, server-side state machine for one interaction (registration, login, settings, recovery, verification, logout) that tells the UI what to render and checks what comes back | [[03 - Self-Service Flows Explained]] |
| **Session** | Proof that an identity authenticated, with an expiry, an assurance level and the methods used; carried by a cookie in browsers and a session token in native apps | [[05 - Sessions, Cookies and Tokens in Kratos]] |
| **Courier** | The outbound message queue that sends verification, recovery and login codes over SMTP (the email delivery protocol) or an HTTP gateway | [[06 - Recovery and Verification]] |

The credential method names above are the keys under `selfservice.methods` in the v26.2.0 configuration schema (`embedx/config.schema.json`), which also lists `profile` (the method that edits traits), `link` (magic links) and `b2b`, whose description says "This feature is not available in the open source licensed code."

### Who trusts what

| Actor | Does | Trusts |
|---|---|---|
| Asha's browser or app | Starts flows, submits forms, stores the session cookie or token | Nothing about Kratos except TLS |
| Your UI | Fetches a flow, renders its UI nodes, posts the form to Kratos | Kratos's flow JSON; it never sees password hashes |
| Kratos public API | Runs flows, verifies credentials, issues and checks sessions | Its own database and configuration; treats every request as hostile |
| Your backend | Asks `whoami` with the cookie or token the request carried; uses the admin API for management | Kratos's answer about who the user is |
| Kratos admin API | Manages identities, credentials, sessions, recovery links | **Anyone who can reach it.** It has no authentication of its own in the open-source build |

> [!danger] The admin API is a master key
> `GET /admin/identities/<id>?include_credential=password` returns the password hash, and the same parameter with `oidc` returns the decrypted initial tokens from social sign-in (`WithDeclassifiedCredentials` in `identity/identity.go`). The admin API can also create recovery links, delete sessions and change any identity. In open-source Kratos it accepts unauthenticated requests. Bind it to a private interface, put it on a network only your backend reaches, and never route it through a public ingress.

## How Kratos differs from a users table

| Concern | Hand-rolled `users` table | Kratos v26.2.0 |
|---|---|---|
| Profile fields | Columns, migrations per change | JSON traits validated against a JSON Schema you supply; several schemas side by side |
| Password storage | Your choice of algorithm, your bugs | bcrypt cost 12 by default, Argon2id optional (`hashers` in the configuration schema), hashes never leave Kratos except through the admin API on request |
| Password policy | Whatever you wrote | Minimum length 8, breach check against Have I Been Pwned on by default, similarity to the identifier rejected ([[05 - Passwords Done Right]]) |
| Login forms | You handle CSRF, enumeration, error messages | Flows with built-in CSRF tokens for browsers, uniform "invalid credentials" errors, expiring flows |
| Email verification and recovery | Tokens, emails, expiry, all yours | Built-in flows with codes or links and a courier queue |
| MFA (multi-factor authentication), passkeys, social sign-in | Separate projects | Built-in methods, enabled in configuration |
| Sessions | A cookie and a table you design | Sessions with expiry, assurance level, device records, listing and revocation APIs |
| Mobile apps | Usually a second, weaker login path | Native (API) flows returning session tokens, with checks that stop browsers from using them |
| Database | Yours | Kratos's own schema, managed by `kratos migrate sql`; PostgreSQL, MySQL, CockroachDB or SQLite (the Kratos repository ships `quickstart-postgres.yml`, `quickstart-mysql.yml` and `quickstart-crdb.yml`) |
| Business data (orders, roles, preferences) | Next to the user | **Not in Kratos.** Your application stores it, keyed by the Kratos identity ID |

The last row is the boundary people get wrong. Kratos is not your application database, and it is not an authorization system. It tells you who someone is; what they may do lives in your application or Keto ([[01 - The Ory Ecosystem Map]]).

## Seeing it: what Kratos stores

The demo runs Kratos v26.2.0 against a SQLite file so the tables can be inspected afterwards. It applies the migrations, registers Asha through a native flow, tries to register the same email again, logs in with a wrong and then the right password, and finally prints what is in the database and what the admin API returns.

`kratos.yml`:

```yaml
dsn: sqlite://./kratos.db?_fk=true
serve:
  public: { base_url: "http://127.0.0.1:20920/", host: 127.0.0.1, port: 20920 }
  admin: { host: 127.0.0.1, port: 20921 }
identity:
  default_schema_id: person
  schemas: [{ id: person, url: "file://./identity.schema.json" }]
selfservice:
  default_browser_return_url: http://127.0.0.1:20922/
  flows:
    registration:
      after:
        password: { hooks: [{ hook: session }] }
  methods:
    password: { enabled: true, config: { haveibeenpwned_enabled: false } }
secrets:
  cookie: ["demo-cookie-secret-not-for-production"]
  cipher: ["32-long-secret-not-secure-AT-ALL"]
log: { level: warning, format: json }
```

`identity.schema.json` declares a single trait, `email`, and marks it as the password identifier with Kratos's schema extension:

```json
{
  "$id": "https://example.com/schemas/person.schema.json",
  "$schema": "http://json-schema.org/draft-07/schema#",
  "title": "Person",
  "type": "object",
  "properties": {
    "traits": {
      "type": "object",
      "properties": {
        "email": {
          "type": "string",
          "format": "email",
          "ory.sh/kratos": { "credentials": { "password": { "identifier": true } } }
        }
      },
      "required": ["email"],
      "additionalProperties": false
    }
  }
}
```

`run.sh`:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
KRATOS=${ORY_BIN:-../../bin}/kratos
export TZ=UTC
PUB=http://127.0.0.1:20920 ADM=http://127.0.0.1:20921
rm -f kratos.db
echo "== 1. Migrations create the schema"
$KRATOS migrate sql -e --yes -c kratos.yml 2>&1 | grep "Successfully applied"
echo "migrations recorded: $(python3 -c 'import sqlite3; print(sqlite3.connect("kratos.db").execute("select count(*) from schema_migration").fetchone()[0])')"
$KRATOS serve -c kratos.yml --dev > kratos.log 2>&1 &
PID=$!
trap 'kill $PID 2>/dev/null; wait $PID 2>/dev/null' EXIT
for i in $(seq 1 40); do curl -sf $PUB/health/ready >/dev/null && break; sleep 0.5; done
j() { python3 -c "import sys,json; d=json.load(sys.stdin); print($1)"; }
submit() { # flow-type json-body
  local flow; flow=$(curl -s "$PUB/self-service/$1/api" | j 'd["id"]')
  curl -s -H 'Content-Type: application/json' -d "$2" "$PUB/self-service/$1?flow=$flow"
}
messages='"; ".join("%s %s" % (m["id"], m["text"]) for m in d["ui"]["messages"] + [m for n in d["ui"]["nodes"] for m in n["messages"]])'

echo
echo "== 2. Self-service registration (native API flow)"
submit registration '{"method":"password","traits":{"email":"asha@example.com"},"password":"correct-horse-battery-9"}' \
  | j '"identity %s, session %s..., aal %s" % (d["identity"]["id"], d["session_token"][:12], d["session"]["authenticator_assurance_level"])'

echo
echo "== 3. Same email again"
submit registration '{"method":"password","traits":{"email":"asha@example.com"},"password":"another-long-pass-42"}' | j "$messages"

echo
echo "== 4. Login: wrong password, then right password"
submit login '{"method":"password","identifier":"asha@example.com","password":"wrong-password-123"}' | j "$messages"
submit login '{"method":"password","identifier":"asha@example.com","password":"correct-horse-battery-9"}' | j '"new session " + d["session_token"][:12] + "..."'

echo
echo "== 5. What Kratos stored"
python3 inspect.py kratos.db

echo
echo "== 6. The admin API hides credential secrets unless asked"
ID=$(curl -s $ADM/admin/identities | j 'd[0]["id"]')
curl -s "$ADM/admin/identities/$ID" | j '"default:                     credentials=" + str({k: v.get("config") for k, v in d["credentials"].items()}) + " identifiers=" + str(d["credentials"]["password"]["identifiers"])'
curl -s "$ADM/admin/identities/$ID?include_credential=password" | j '"?include_credential=password: credentials=" + str({k: v.get("config") for k, v in d["credentials"].items()})'
```

`inspect.py` (Python 3.13, standard library) lists every table with its row count and prints the interesting rows:

```python
import sqlite3, sys

db = sqlite3.connect(sys.argv[1])
q = lambda sql, *a: db.execute(sql, a).fetchall()

tables = [r[0] for r in q("select name from sqlite_master where type='table' and name != 'schema_migration' order by name")]
print(f"{len(tables)} tables; rows after one registration and one login:")
for t in tables:
    n = q(f"select count(*) from {t}")[0][0]
    if n:
        print(f"  {t:34} {n}")
print("empty:", ", ".join(t for t in tables if not q(f"select count(*) from {t}")[0][0]))

print("\nidentities:")
for r in q("select id, schema_id, state, traits from identities"):
    print("  id=%s schema_id=%s state=%s traits=%s" % r)
print("identity_credentials (type, config):")
for t, cfg in q("select t.name, c.config from identity_credentials c join identity_credential_types t on t.id = c.identity_credential_type_id"):
    print(f"  {t}: {cfg[:44]}...")
print("identity_credential_identifiers:")
for (i,) in q("select identifier from identity_credential_identifiers"):
    print(f"  {i}")
print("sessions (token column, aal, active):")
for tok, aal, act in q("select token, aal, active from sessions"):
    print(f"  {tok[:12]}... (length {len(tok)}) {aal} active={act}")
```

Output (Kratos built from the v26.2.0 tag with `go build -tags sqlite`, Python 3.13, captured 2026-11-29; a second run produced the same output apart from the random identity ID, session tokens and bcrypt salt):

```text
== 1. Migrations create the schema
Successfully applied migrations!
migrations recorded: 686

== 2. Self-service registration (native API flow)
identity 7a4a6511-6bad-44b1-bfe4-773f93f04990, session ory_st_qFXiN..., aal aal1

== 3. Same email again
4000007 An account with the same identifier (email, phone, username, ...) exists already.

== 4. Login: wrong password, then right password
4000006 The provided credentials are invalid, check for spelling mistakes in your password or username, email address, or phone number.
new session ory_st_P1a3f...

== 5. What Kratos stored
25 tables; rows after one registration and one login:
  identities                         1
  identity_credential_identifiers    1
  identity_credential_types          8
  identity_credentials               1
  networks                           1
  selfservice_login_flows            2
  selfservice_registration_flows     2
  session_devices                    2
  sessions                           2
empty: continuity_containers, courier_message_dispatches, courier_messages, identity_login_codes, identity_recovery_addresses, identity_recovery_codes, identity_recovery_tokens, identity_registration_codes, identity_verifiable_addresses, identity_verification_codes, identity_verification_tokens, selfservice_errors, selfservice_recovery_flows, selfservice_settings_flows, selfservice_verification_flows, session_token_exchanges

identities:
  id=7a4a6511-6bad-44b1-bfe4-773f93f04990 schema_id=person state=active traits={"email":"asha@example.com"}
identity_credentials (type, config):
  password: {"hashed_password":"$2a$12$fKnB/LpU6/Ci38txl...
identity_credential_identifiers:
  asha@example.com
sessions (token column, aal, active):
  ory_st_qFXiN... (length 39) aal1 active=1
  ory_st_P1a3f... (length 39) aal1 active=1

== 6. The admin API hides credential secrets unless asked
default:                     credentials={'password': None} identifiers=['asha@example.com']
?include_credential=password: credentials={'password': {'hashed_password': '$2a$12$fKnB/LpU6/Ci38txlB9hPujwmY3ISDWiUejRzuQ4jNKeU04jAajcK'}}
```

### Reading the output

**Block 1: Kratos owns its schema.** `kratos migrate sql` created 26 tables (25 plus `schema_migration`) and recorded 686 migrations. You never write to these tables yourself, and you upgrade them with the same command when you upgrade Kratos ([[12 - Kratos Persistence and Database Model]]).

**Blocks 2 to 4: the application never touched a password.** Registration and login went through Kratos's flows. The client sent the password once, to Kratos, and received an identity ID and a session token. The duplicate registration was refused with message `4000007`, and the wrong password with `4000006`. These numeric IDs are stable and documented, so a UI can translate them ([[03 - Self-Service Flows Explained]]).

> [!warning] Registration reveals which emails exist
> Message `4000007` tells anyone that `asha@example.com` has an account, even though the login error `4000006` is deliberately the same for unknown users and wrong passwords ([[04 - Registration and Login]] shows both). That is a trade-off every registration form faces: either tell the person the account exists, or switch to a flow that sends an email instead. Kratos's code-based registration and [[06 - Recovery and Verification]] discuss the options. Kratos's `security.account_enumeration.mitigate` setting (default `false`, `driver/config/config.go` and `embedx/config.schema.json` at v26.2.0) does not change this: the duplicate-identifier error is returned unconditionally, and the setting is read only by the identifier-first login style and the two-step profile registration form, where it stops Kratos from answering "this account does not exist" (message `4000037`) and from showing only the methods the account has.

**Block 5: one registration and one login touched nine tables.** The identity row holds only `schema_id`, `state` and the traits JSON. The password lives in `identity_credentials` as a bcrypt hash with cost 12 (`$2a$12$`), and the login lookup uses `identity_credential_identifiers`, which holds the lower-cased identifier. Every flow was persisted (`selfservice_registration_flows`, `selfservice_login_flows`), every session has a device record, and `identity_credential_types` is a lookup table of the eight credential types. A `users` table with three columns has become a small database, and none of it is yours to maintain.

> [!danger] Session tokens are stored as they are
> The `sessions.token` column holds the same `ory_st_…` value the client received, 39 characters, not a hash of it (Kratos looks sessions up with `WHERE token = ?`, as [[04 - Sessions in Depth]] showed). Anyone who can read Kratos's database or a backup of it can impersonate every logged-in user until their sessions expire. Encrypt backups, restrict database access to Kratos alone, and treat a database leak as a reason to revoke all sessions.

**Block 6: the admin API is a privileged view.** By default the admin API returns each credential's type and identifiers but an empty `config`. With `?include_credential=password` it returns the full hash, the same value block 5 found in the database. That is useful for exporting identities to another system and dangerous in every other respect. It is one more reason the admin API must be private.

## How it looks in Ory

Kratos's source tree at v26.2.0 maps directly onto the concepts above, which helps when you want to check a behaviour instead of trusting a blog post:

| Directory | Contains |
|---|---|
| `identity/` | The `Identity` struct, credentials, schema extensions, the admin identity API (`handler.go`) |
| `selfservice/flow/` | One package per flow type (`login`, `registration`, `settings`, `recovery`, `verification`, `logout`), plus `request.go` with the CSRF and API-flow checks |
| `selfservice/strategy/` | One package per method: `password`, `code`, `oidc`, `totp`, `lookup`, `webauthn`, `passkey`, `profile`, `link`, `saml`, plus `idfirst` for the identifier-first login style |
| `session/` | Sessions, the `whoami` handler, cookie and token handling (`manager_http.go`) |
| `courier/` | The email and SMS queue and its templates |
| `embedx/config.schema.json` | The configuration schema: every key and default, the reference this book checks against |

The configuration file has a handful of top-level sections you will see in every demo: `dsn` (database), `serve` (public and admin listeners and the public `base_url`), `identity` (schemas), `selfservice` (flows, their UI URLs and hooks, and methods), `session`, `cookies`, `secrets` (keys for cookies and encryption), `courier` and `log`. [[11 - Kratos Configuration Walkthrough]] goes through them one by one.

> [!info] Standard versus implementation
> Nothing in Kratos's self-service API is a standard. Login with OIDC (OpenID Connect) providers, WebAuthn and TOTP follow their standards inside Kratos, but the flow objects, UI nodes, message IDs and `whoami` endpoint are Ory's design. Code written against them is code written for Kratos.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Registration succeeds but the user is not logged in | No `session` hook in `selfservice.flows.registration.after.<method>.hooks`; without it registration creates the identity but no session |
| Every browser form fails with a CSRF error | The UI does not forward cookies to Kratos, or mixes hostnames ([[03 - Self-Service Flows Explained]]) |
| The application "can't find the user's role" | Roles were expected in Kratos. Store authorization data in your app, `metadata_admin` or Keto |
| A security scan reports the admin API | Admin listener reachable from outside; it has no authentication in open source |
| Kratos refuses to start after an upgrade | Migrations not applied; run `kratos migrate sql` for the new version first |
| Users see `ory.sh` fallback pages | `ui_url` for a flow is not configured; the schema's defaults point at Ory's documentation (`https://www.ory.sh/kratos/docs/fallback/login` and so on) |

## Debugging

- **Start from `whoami`.** `curl -H "X-Session-Token: …" https://auth.example.com/sessions/whoami` (or with the browser's `Cookie` header) answers "is this session valid and whose is it?" before you debug anything else.
- **Read the flow.** Every self-service interaction has a flow ID. `GET /self-service/<type>/flows?id=…` (with the browser's cookies, for browser flows) shows its state, its UI nodes and any messages, including errors that your UI might have failed to render.
- **Look up errors by ID.** Browser errors redirect to your error UI with `?id=`; `GET /self-service/errors?id=…` returns the full error.
- **Use JSON logs** at `info` while developing; Kratos logs each failed login and flow error with a reason ([[14 - Running and Debugging Kratos]]).
- **Inspect the database read-only** in development, as the demo does. Never modify Kratos's tables by hand; use the admin API.

## When to use Kratos

| Situation | Kratos? |
|---|---|
| Your own web or mobile app needs sign-up, login, recovery, MFA and sessions, and you want full control of the UI | Yes |
| You need an OAuth 2.0 / OIDC provider for other applications or third parties | Kratos for the users, plus Hydra for the tokens ([[01 - What Hydra Is]]) |
| You want a ready-made login UI and admin console out of the box, configured by clicking | Consider Keycloak or a hosted service; Kratos expects you to build or adopt a UI ([[13 - Building a Frontend for Kratos]]) |
| Each enterprise customer brings its own SAML (Security Assertion Markup Language) identity provider, with per-tenant configuration | Kratos organizations are not in open source; add Polis ([[01 - Ory Polis - Enterprise SSO as OAuth]]) |
| Users are already in a corporate directory and must stay there | Federate (Kratos OIDC to the corporate IdP) or use the directory's own IdP; Kratos would be a second user store ([[09 - Sync vs Federation vs Authenticating Against LDAP]]) |
| A single internal tool with five users | Possibly overkill; an existing IdP in front of the tool may be simpler |

## Key takeaways

- Kratos is a headless identity server: it owns identities, credentials, self-service flows, sessions and the courier, and renders no UI.
- Your application stops storing credentials. It asks Kratos `whoami` with the request's cookie or token and keys its own data by the Kratos identity ID.
- One registration and one login wrote to nine of Kratos's 25 tables; password hashes (bcrypt cost 12 by default) never leave Kratos except through the admin API on request.
- The public API is for browsers and apps; the admin API is for your backend and has no authentication in open source. It can export password hashes.
- Session tokens are stored verbatim in the `sessions` table, so Kratos's database and backups are as sensitive as live sessions.
- Kratos is not an OAuth server and not an authorization system; pair it with Hydra and Keto when you need those.

## Common misconceptions

- **"Kratos gives me a login page."** It gives you the logic behind one. You render the UI, or run Ory's reference UI.
- **"Kratos is a user database I can put anything in."** Traits are for profile data the user may edit. Business data and authorization data belong elsewhere.
- **"The admin API is protected because it is called admin."** It is protected only by where you expose it.
- **"Kratos does OAuth, so my API can accept Kratos tokens as OAuth access tokens."** Kratos session tokens are opaque session credentials checked through `whoami`. OAuth access tokens come from Hydra.
- **"Kratos hashes session tokens like passwords."** It stores them as they are and compares them directly.

## Self-check questions

1. Name the four building blocks of Kratos plus the component that sends email, and say which table holds each of the first two.
2. In the demo, why did the second registration fail, and what does that reveal to an attacker?
3. What does `?include_credential=password` do on the admin API, and why does it matter for deployment?
4. Your backend receives a request with Kratos's session cookie. How does it learn who the user is?
5. A teammate wants to add a `role` trait so the frontend can hide admin menus. What is wrong with that?
6. Why are Kratos database backups as sensitive as the live system, beyond containing personal data?

> [!success]- Answers
> 1. Identities (`identities`), credentials (`identity_credentials`, with lookups in `identity_credential_identifiers`), self-service flows and sessions; the courier sends email and SMS.
> 2. The email already belonged to an identity, so Kratos returned message `4000007` ("An account with the same identifier ... exists already"). It reveals that the address has an account: registration is an enumeration oracle unless the design avoids it.
> 3. It returns the credential's secret configuration, here the bcrypt hash (for OIDC credentials, the decrypted initial tokens). Anyone who can reach the admin API can export every hash, so the admin API must be on a private network.
> 4. It forwards the request's `Cookie` header to Kratos's `GET /sessions/whoami` (or sends a session token as `X-Session-Token`) and reads the identity from the 200 response; a 401 means no valid session.
> 5. Traits are user-editable through the settings flow, so any user could set `role` to `admin`. Hiding menus is cosmetic, but the same trait will soon be trusted by an API. Store roles in `metadata_admin`, Keto or the app's database.
> 6. The `sessions` table holds session tokens verbatim. Whoever restores a backup can present those tokens and be logged in as those users until the sessions expire.

## Exercises

1. Rerun the demo with `haveibeenpwned_enabled: true` (it needs internet access) and register with the password `password1234`. Record the message ID Kratos returns.
2. Switch the demo's hasher to Argon2id (`hashers.algorithm: argon2`), register a second user, and compare the two `hashed_password` prefixes. Then log in as the first user and check whether Kratos re-hashed the bcrypt password.
3. Find, in `selfservice/flow/registration/`, where the `session` hook is applied after registration, and explain what happens to a browser registration without it.
4. Write down every place your current application stores or checks credentials, and mark which ones Kratos would replace.

## What changed in your mental model?

Before: user management was a table plus some login code. After: it is a set of security-critical processes (hashing, flows, CSRF, verification, recovery, MFA, sessions, enumeration resistance) that Kratos implements as a server, while your code keeps the UI and the business data. The boundary between them is an API call, `whoami` on the public side and identity management on the admin side, and the admin side is a master key.

## Can you explain this to a teammate?

Explain in two minutes why your team should not add a `password_hash` column to the new service and should run Kratos instead. A good explanation lists three or four concrete problems Kratos solves (hashing and rehashing, flows with CSRF protection, recovery and verification, sessions and native apps), says what the application still owns (UI, business data, authorization), and warns that the admin API must stay private.

## Red-team this design

> A startup runs Kratos v26.2.0 with its public and admin APIs on one Kubernetes Service, exposed through the ingress at `auth.example.com` "so the support dashboard can call the admin API from the browser". The identity schema has traits `email`, `name`, `plan` and `is_staff`; the API grants staff features when `is_staff` is true. Nightly database dumps go to an object storage bucket shared with the analytics team. The frontend calls `/self-service/login/api` from the browser because "the API flow is simpler".

What can go wrong?

> [!success]- Discussion
> - **Public admin API:** anyone on the internet can list identities, export password hashes, create recovery links and delete sessions. Run the admin API on its own listener, reachable only from backend services; give the support dashboard a backend.
> - **`plan` and `is_staff` as traits:** users can change their own traits through the settings flow, so anyone can upgrade their plan or grant themselves staff access. Use `metadata_admin` (or Keto, or the app database) for anything the user must not change.
> - **Dumps shared with analytics:** the dumps contain session tokens in clear and password hashes. Everyone with bucket access can log in as any active user. Restrict and encrypt backups; give analytics a sanitised export.
> - **API flows from the browser:** Kratos refuses API-flow submissions that carry an `Origin` or `Cookie` header, so this either fails or tempts the team to strip those headers in a proxy, which removes the CSRF protection that browser flows provide. Use browser flows in browsers.

## Common interview and system-design question

*"Should we build our own user management or use an identity server?"* A strong answer lists what user management really includes (hashing and migration of hashes, breach checks, verification, recovery, MFA, social sign-in and linking, sessions and revocation, CSRF and enumeration resistance, native-app login, audit), argues that most of it is security-critical and undifferentiated, and then names the costs of an identity server: another service to run and patch, a UI to build for headless servers, data now split between two databases, and an admin API that must be locked down. It ends with a clear recommendation tied to the team's situation, for example Kratos with a custom UI for a product team that cares about UX, or a hosted IdP for a small team that does not want to operate identity infrastructure.

## What to build next

Run `demos/04-ory/01-01-what-kratos-is/` and open `kratos.db` with any SQLite browser to look around. Then read [[02 - Identity Schemas and Traits]] to design the identity your application really needs. When you have read the first five Kratos chapters, do [[Lab 07 - Kratos End to End]].

**Next:** [[02 - Identity Schemas and Traits]]
