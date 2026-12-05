#iam-ory #ory-stack #kratos

# Kratos persistence and database model

> [!abstract] What you will learn
> - Which databases Kratos supports, how the `dsn` selects one, and how migrations are applied, checked and (carefully) rolled back.
> - The 26 tables Kratos creates, grouped by what they hold: identities and credentials, sessions, flows, codes, the courier queue and errors.
> - How one user, Asha, is spread across those tables, and which columns are as sensitive as a password.
> - Why a read-only copy of the `sessions` table is enough to log in as every active user.
> - What grows without bound, what `kratos cleanup sql` deletes and what it never touches, and how fast it can go with its defaults.
> - What the `networks` table and the `nid` column on almost every table are for.

## The problem

Kratos keeps all its state in one SQL database: who your users are, their password hashes, their live sessions, every half-finished login, every email it has queued. You never write to those tables, but you back them up, restore them, size them, upgrade them and answer for what is in them. A team that treats the Kratos database as an opaque blob tends to learn three things the hard way: that the backups contain live credentials, that the flow tables grow with every bot that touches the login page, and that "expired" rows stay on disk until someone deletes them.

[[01 - What Kratos Is]] showed that Kratos owns its schema. This chapter opens it, on the same PostgreSQL major and minor version the homelab runs.

## The pieces

### Supported databases and the `dsn`

The `dsn` key (or the `DSN` environment variable) selects the database by URL scheme. The v26.2.0 schema's examples are:

| Scheme | Example from `embedx/config.schema.json` |
|---|---|
| PostgreSQL | `postgres://user:password@postgresd:5432/database?sslmode=disable&max_conns=20&max_idle_conns=4` |
| MySQL | `mysql://user:secret@tcp(mysqld:3306)/database?max_conns=20&max_idle_conns=4` |
| CockroachDB | `cockroach://user@cockroachdb:26257/database?sslmode=disable&max_conns=20&max_idle_conns=4` |
| SQLite | `sqlite:///var/lib/sqlite/db.sqlite?_fk=true&mode=rwc` |

`dsn: memory` is an in-memory SQLite database that Kratos migrates itself at start and loses at exit; the demos in this module use it for speed. SQLite needs a binary built with the `sqlite` tag, which is what `demos/build-ory.sh` does. For anything shared, use PostgreSQL. The connection pool is configured in the query string (`max_conns`, `max_idle_conns`); the Compose deployment in [[14 - Running and Debugging Kratos]] sets both in its DSN.

> [!warning] Trap: use `sslmode=require` or stronger outside a laptop
> The schema's PostgreSQL example uses `sslmode=disable`. Over a real network the database connection carries password hashes and session tokens. Use `sslmode=require` at least, or `verify-full` with the server's CA.

### Migrations

Kratos ships its schema as a numbered list of SQL migrations, one set per dialect, applied with `kratos migrate sql`:

- `kratos migrate sql up -e --yes -c kratos.yml` applies everything pending. `-e` reads the DSN from the `DSN` variable or the config, `--yes` skips the confirmation prompt.
- `kratos migrate sql status -e` lists every migration as `Applied` or `Pending`.
- `kratos migrate sql down -e --steps N` rolls back. Treat it as a last resort; a rollback after the new version has written data in the new shape can lose that data.
- `kratos migrate sql -e --yes`, without a subcommand, also applies migrations, but the `sql` command is marked deprecated with a message that points to itself ("Command "sql" is deprecated, Please use `kratos migrate sql` instead.", `cmd/migrate/sql.go`). The Helm chart's migration job uses this form. The warning is harmless; prefer the `up` subcommand in your own scripts.

The command's help says to run it "on a fresh SQL installation and when you upgrade Ory Kratos to a new minor version", "close to the SQL instance", and "Before running this command on an existing database, create a back up!" (`kratos migrate sql --help`). Migrations take locks and change tables in place; zero-downtime migrations are an Enterprise License feature, so open-source upgrades need either a maintenance window or a careful check that the old version can run against the new schema.

> [!danger] Production-critical: back up before every migration
> There is no automatic undo. Take a backup (with CloudNativePG, a `Backup` resource or a fresh base backup) before `migrate sql up`, and test a restore at least once.

If you start `kratos serve` against a database that has never been migrated, it does not exit. It logs "Unable to determine network, retrying." with the error "Unable to locate the table" and keeps retrying, which in Kubernetes looks like a pod that never becomes ready. This was observed while writing this chapter against an unmigrated SQLite file.

### The tables

After `migrate sql up` the database has 26 tables (the same count [[01 - What Kratos Is]] found on SQLite). Grouped by purpose:

| Group | Tables | What a row is |
|---|---|---|
| Identities | `identities` | One user: `schema_id`, `traits` (JSON), `state` (`active`/`inactive`), `metadata_public`, `metadata_admin`, `available_aal`, `external_id`, `organization_id` |
| Credentials | `identity_credentials`, `identity_credential_identifiers`, `identity_credential_types` | One credential per type per identity, with a JSON `config` (the password hash, time-based one-time password (TOTP) secret, WebAuthn keys, OpenID Connect (OIDC) subject and stored provider tokens); the identifiers used to log in, unique per network and credential type; and the fixed list of credential types |
| Addresses | `identity_verifiable_addresses`, `identity_recovery_addresses` | Each email or phone and its verification status |
| Sessions | `sessions`, `session_devices`, `session_token_exchanges` | A session with its `token`, `logout_token`, `aal`, `authentication_methods`, `expires_at`; the device (IP address, user agent, location) for each session; native-app token exchanges |
| Flows | `selfservice_login_flows`, `…_registration_flows`, `…_settings_flows`, `…_recovery_flows`, `…_verification_flows` | One row per started flow: its `ui` (the whole form as JSON), `csrf_token`, `request_url`, `expires_at`, `state` |
| Codes and tokens | `identity_login_codes`, `identity_registration_codes`, `identity_recovery_codes`, `identity_recovery_tokens`, `identity_verification_codes`, `identity_verification_tokens` | One-time codes and link tokens, stored as an HMAC (hash-based message authentication code) keyed with `secrets.cookie` ([[11 - Kratos Configuration Walkthrough]]) |
| Courier | `courier_messages`, `courier_message_dispatches` | Each queued email or SMS with its `subject`, plaintext `body`, `status` and `send_count`; each delivery attempt |
| Other | `continuity_containers`, `selfservice_errors`, `networks`, `schema_migration` | Short-lived state carried across redirects (for example during social sign-in); stored flow errors that the error UI fetches by ID; the tenant list; the applied migrations |

Foreign keys tie them together with `ON DELETE CASCADE` throughout. Deleting an identity deletes its credentials, addresses, sessions, devices and settings flows; deleting a flow deletes its codes; deleting a session deletes its device rows. The demo does not query this; it was checked for this chapter against a freshly migrated PostgreSQL 18.7 database, where `information_schema.referential_constraints` lists no foreign key with a delete rule other than `CASCADE`.

### `networks` and `nid`

23 of the 26 tables have an `nid` column, and every Kratos query filters on it (for example `WHERE expires_at <= ? and nid = ?` in `DeleteExpiredSessions`, `persistence/sql/persister_session.go`). A network is a tenant. Ory Network runs many projects in one database and separates them by `nid`. A self-hosted Kratos creates exactly one row in `networks` the first time it starts and uses it for everything. You never set it, but you must keep it: a restore that loses the `networks` row, or a second Kratos pointed at the same database with a different network, sees no users. Open-source Kratos does not offer multi-tenancy through this column ([[14 - Extending to Multi-Tenant B2B]] covers the open-source route).

## What each party trusts

| Party | Trusts |
|---|---|
| Kratos | That the database is its own: nobody else writes to it, and the rows it reads back are the rows it wrote |
| Anyone with database read access | Nothing; they hold password hashes, every live session token, stored provider tokens (plaintext under the default `noop` cipher) and queued messages with one-time codes |
| Your backup system | That the backup is as sensitive as the database. It must be encrypted and access-controlled like the primary |

## Seeing it: one Postgres, two users, and a cleanup

The demo in `demos/04-ory/01-12-persistence/` starts `postgres:18.7-alpine` (the same PostgreSQL version as the homelab's CloudNativePG cluster) on `127.0.0.1:21110`, migrates it, runs Kratos v26.2.0 against it on `127.0.0.1:21111`, and then:

1. Checks migration status before and after.
2. Lists the tables, the `nid` columns and the `networks` row.
3. Registers Asha and Ravi through browser flows, logs Asha in twice through API flows, starts five login flows and abandons them, and triggers one flow error with a `return_to` that is not allowed.
4. Prints Asha's rows across the tables.
5. Copies a session token straight out of the `sessions` table and uses it.
6. Waits for everything to expire, then runs `kratos cleanup sql` twice: first with a batch size of 3, then with the default 100.

The flow and session lifespans are cut to 10 and 20 seconds so the demo can wait for them to expire. `kratos.yml`, the parts that differ from [[11 - Kratos Configuration Walkthrough]]:

```yaml
selfservice:
  flows:
    login:
      ui_url: http://127.0.0.1:21113/login
      lifespan: 10s
    registration:
      ui_url: http://127.0.0.1:21113/registration
      lifespan: 10s
      after:
        password:
          hooks:
            - hook: session
    verification:
      enabled: true
      ui_url: http://127.0.0.1:21113/verification
      lifespan: 10s

session:
  lifespan: 20s

courier:
  smtp:
    connection_uri: smtp://127.0.0.1:21119/?disable_starttls=true

secrets:
  cookie:
    - cookie-secret-A-0123456789abcdef
```

No courier worker runs (`--watch-courier` is not passed), so verification emails stay queued, which is what you would see if the courier were down.

`run.sh`, shortened to the parts that matter (the full script defines `register` as in [[11 - Kratos Configuration Walkthrough]], `api_login`, which does the same through the API login flow, and `counts`, which runs one `count(*)` per table):

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
KRATOS=${ORY_BIN:-../../bin}/kratos
DOCKER=${DOCKER:-docker}
PG=u11-pg
PUB=http://127.0.0.1:21111
export SQA_OPT_OUT=true
export DSN='postgres://kratos:demo-only-password@127.0.0.1:21110/kratos?sslmode=disable'
q() { $DOCKER exec $PG psql -U kratos -d kratos -At -F ' | ' -c "$1"; }

$DOCKER run -d --name $PG -e POSTGRES_USER=kratos -e POSTGRES_PASSWORD=demo-only-password -e POSTGRES_DB=kratos \
  -p 127.0.0.1:21110:5432 docker.io/library/postgres:18.7-alpine >/dev/null
# 1. migrations
"$KRATOS" migrate sql status -e -c kratos.yml | grep -c Pending
"$KRATOS" migrate sql up -e --yes -c kratos.yml
"$KRATOS" migrate sql -e --yes -c kratos.yml          # the spelling the Helm chart uses
# 3. workload
"$KRATOS" serve --dev -c kratos.yml > tmp.kratos.log 2>&1 &
for u in asha@example.com ravi@example.com; do register $u; done
api_login asha@example.com; api_login asha@example.com
for _ in 1 2 3 4 5; do curl -s -o /dev/null $PUB/self-service/login/api; done
curl -s -o /dev/null "$PUB/self-service/login/browser?return_to=https://evil.example/"
# 5. a database read is a login
TOKEN=$(q "select s.token from sessions s join identities i on i.id=s.identity_id
           where i.traits->>'email'='asha@example.com' and s.token like 'ory_st_%' limit 1")
curl -s -H "X-Session-Token: $TOKEN" $PUB/sessions/whoami
# 6. expiry and cleanup
sleep 22
"$KRATOS" cleanup sql -e -c kratos.yml --keep-last 0s -b 3 --database.cleanup.sleep.tables 0s
"$KRATOS" cleanup sql -e -c kratos.yml --keep-last 0s --database.cleanup.sleep.tables 0s
$DOCKER rm -f $PG
```

With Podman, set `DOCKER_HOST` to Podman's socket (or `DOCKER=podman`) and the script runs unchanged.

Output (Kratos built from the v26.2.0 tag with `-tags sqlite`, PostgreSQL 18.7 in `postgres:18.7-alpine` under rootless Podman 5.4.2, captured 2026-11-29; two runs differed only in the random identity ID, password-hash salt and session tokens):

```text
== 1. Migrations
postgres server: 18.7
pending before:  338
pending after:   0
rows in schema_migration: 338
-- the older spelling, as used by the Helm chart's migration job:
   Command "sql" is deprecated, Please use `kratos migrate sql` instead.
   Successfully applied migrations!

== 2. Tables after migration (all in schema public)
continuity_containers courier_message_dispatches courier_messages identities identity_credential_identifiers 
identity_credential_types identity_credentials identity_login_codes identity_recovery_addresses identity_recovery_codes 
identity_recovery_tokens identity_registration_codes identity_verifiable_addresses identity_verification_codes 
identity_verification_tokens networks schema_migration selfservice_errors selfservice_login_flows 
selfservice_recovery_flows selfservice_registration_flows selfservice_settings_flows selfservice_verification_flows 
session_devices session_token_exchanges sessions
networks rows before first start: 0
tables with an nid column: 23
networks rows after first start: 1

== 3. A small workload
register asha@example.com: HTTP 200
register ravi@example.com: HTTP 200
api login asha@example.com: session token ory_st_RT...
api login asha@example.com: session token ory_st_7v...
5 login flows started and abandoned
browser login with a return_to that is not allowed: HTTP 303 to the error UI
identities                        2
identity_credentials              2
identity_verifiable_addresses     2
sessions                          4
session_devices                   4
selfservice_registration_flows    2
selfservice_login_flows           7
selfservice_verification_flows    2
identity_verification_codes       2
courier_messages                  2
selfservice_errors                1

== 4. Asha across the tables (values shortened)
identities | df608379-5b70-46db-9918-3bed352d3c15 | person | {"email": "asha@example.com"} | active
identity_credentials | password | {"hashed_password": "$2a$04$zbGhG0nXX21K...
identity_credential_identifiers | asha@example.com
identity_verifiable_addresses | asha@example.com | email | sent | f
sessions | ory_st_gE... | aal1 | Mozilla/5.0 demo-browser
sessions | ory_st_RT... | aal1 | demo-cli/1.0
sessions | ory_st_7v... | aal1 | demo-cli/1.0
courier_messages | email | queued | asha@example.com | verification_code_valid

== 5. A database read is a login
whoami with a token copied from the sessions table: asha@example.com active = True

== 6. Expiry does not delete anything; cleanup does
rows whose expires_at has passed: sessions=4, login flows=7
whoami with the copied token now: HTTP 401
-- kratos cleanup sql --keep-last 0s -b 3
identities                        2
identity_credentials              2
identity_verifiable_addresses     2
sessions                          1
session_devices                   1
selfservice_registration_flows    0
selfservice_login_flows           4
selfservice_verification_flows    0
identity_verification_codes       0
courier_messages                  2
selfservice_errors                1
-- kratos cleanup sql --keep-last 0s (default batch of 100)
identities                        2
identity_credentials              2
identity_verifiable_addresses     2
sessions                          0
session_devices                   0
selfservice_registration_flows    0
selfservice_login_flows           0
selfservice_verification_flows    0
identity_verification_codes       0
courier_messages                  2
selfservice_errors                1
```

### Reading the output

**Block 1: migrations.** PostgreSQL needed 338 migrations; the same Kratos version applied 686 on SQLite in [[11 - Kratos Configuration Walkthrough]], because the dialects have different migration files. `status` is the quickest way to tell whether a database matches a binary: anything `Pending` after an upgrade means the migration job did not run. Running the deprecated spelling a second time printed its self-referential warning and applied nothing, which also shows that migrations are idempotent.

**Block 2: tables.** Everything lives in the `public` schema of the database named in the DSN. `networks` was empty until Kratos first started, then had one row.

**Block 3: what one small burst of traffic leaves behind.** Two registrations and two logins produced four sessions (each registration logs the user in, through the `session` hook), four device rows, seven login flows (two used, five abandoned), two verification flows with two codes, two queued emails, and one stored error. Five anonymous requests to `/self-service/login/api` created five rows; nothing about them needed a user. Every bot that touches your login endpoint writes to the database.

**Block 4: Asha.** Her identity is one row with her traits as JSON. Her password is a bcrypt hash inside `identity_credentials.config` (cost 4 here: the demo's `kratos.yml` sets it, and `--dev` allows it; outside `--dev` Kratos raises anything below 12 to 12). Her email appears three times: in `traits`, as a login identifier, and as a verifiable address with status `sent`, not yet verified. She has three sessions, and the `session_devices` user agent tells the browser session from the two CLI sessions. Note that the browser session also has an `ory_st_` token: the browser's cookie is an encrypted wrapper around a token stored in the same column ([[05 - Sessions, Cookies and Tokens in Kratos]]). Her verification email is queued, and its row holds the plaintext subject and body, including the code (`QueueEmail` in `courier/smtp.go` stores `Body` and `Subject` as rendered).

**Block 5: the database is a credential store.** A token read out of `sessions` worked as a login immediately. Kratos stores session tokens as they are and looks them up with an equality match ([[04 - Sessions in Depth]]). Anyone who can read this table, or a backup of it, or a replica, can act as every user with a live session, without cracking anything.

> [!danger] Production-critical: protect the database and its backups like a password vault
> Restrict network access to the database to the Kratos pods and the backup job. Encrypt backups. Do not hand out read-only database credentials for "debugging" or analytics; use the admin API or an export with tokens removed. If a dump leaks, revoke every session (`DELETE /admin/identities/{id}/sessions` for each identity) and rotate `secrets.cookie`.

**Block 6: expiry is a filter, not a deletion.** Twenty-two seconds later all four sessions and seven login flows were past `expires_at`, and the copied token now got 401: Kratos compares `expires_at` on every lookup. But the rows were still there. Only `kratos cleanup sql` removes them:
- With `-b 3`, it deleted at most three rows per table: sessions went from 4 to 1, login flows from 7 to 4, and the two registration and verification flows went to 0.
- The verification codes disappeared with their flows (cascade), and the device rows with their sessions.
- `courier_messages` and `selfservice_errors` were untouched by both runs. `CleanupDatabase` in `persistence/sql/persister.go` deletes expired sessions, continuity containers, the five flow tables and session token exchanges, and nothing else.
- Identities, credentials and addresses are never cleaned; they are your users.

## What grows, and how fast cleanup can go

| Table | Grows with | Cleaned by `cleanup sql` |
|---|---|---|
| `selfservice_*_flows` | Every flow started, including by bots and health checks that hit flow endpoints | Yes, once expired (default lifespan 1h) |
| `identity_*_codes`, `*_tokens` | Every code or link sent | Yes, through the cascade from their flow |
| `sessions`, `session_devices` | Every login and registration | Yes, once expired (default lifespan 24h) |
| `continuity_containers` | Social sign-in and similar redirects | Yes |
| `session_token_exchanges` | Native-app login exchanges | Yes |
| `courier_messages`, `courier_message_dispatches` | Every email or SMS, and every delivery attempt | **No.** Plaintext bodies with codes stay forever |
| `selfservice_errors` | Every flow error shown to a browser | **No** |
| `identities` and their children | Real users | No (delete identities through the admin API) |

The cleanup command deletes one batch per table per run, sleeping between tables. With the defaults (`database.cleanup.batch_size` 100, `database.cleanup.sleep.tables` 1m, from the v26.2.0 schema) one run takes at least eight minutes and removes at most 100 rows from each table. The Helm chart's optional cleanup CronJob runs hourly with those values and `--keep-last 6h` ([[14 - Running and Debugging Kratos]]), which caps it at 2,400 rows per table per day. A login page that sees more than 2,400 flows a day, which a single misbehaving crawler can produce, will outgrow it. Raise the batch size, run it more often, or both, and watch the row counts.

> [!info] Standard versus implementation
> `database.cleanup.older_than` appears in the v26.2.0 schema, but no code reads it; only the `--keep-last` flag controls the age cut-off (`cmd/cliclient/cleanup.go`). Set `--keep-last` in the command line or CronJob arguments.

For the two tables cleanup ignores, delete old rows yourself on a schedule, for example courier messages that are `sent` or `abandoned` and older than your retention period, and stored errors older than a few days. Kratos does not read old courier messages or errors again, but test such a job against a copy first, because this is not an Ory-supported procedure.

> [!question] Verify against current documentation
> Which tables `cleanup sql` covers has changed between Kratos versions. Read `CleanupDatabase` in the version you run before relying on this list.

## How it looks in Ory

- **Hydra** has the same pattern: its own migrations (`hydra migrate sql up`), a `networks` table and `nid`, and a `janitor` command that deletes expired tokens and login and consent requests ([[10 - Hydra Configuration, Database and Deployment]]).
- **Keto** stores relation tuples and has its own migrations; its rows are your permissions, never "expired".
- **Ory Network** runs these tables for you, many projects per database separated by `nid`. Its data-domiciling and zero-downtime migration features are not in the open-source build.

## In the homelab

The homelab already runs a CloudNativePG cluster `pg` in the `databases` namespace: two instances of `ghcr.io/cloudnative-pg/postgresql:18.7-minimal-trixie`, 10 GiB of storage each, synchronous replication when the replica is up (`apps/homelab/postgres/cluster.yaml`). Each application gets its own role and a schema named after it, so PostgreSQL's default `search_path` (`"$user", public`) puts the app's tables in its own schema without application settings. The same file also exposes the primary on the LAN as `pg-lan` (a MetalLB address, `postgres.sunny`), restricted to `192.168.0.0/24` and `10.10.0.0/16`.

For the capstone that suggests a `kratos` role and schema in the same cluster, with three cautions drawn from this chapter:

- Kratos's migrations create unqualified table names, so with the role-named schema they should land in schema `kratos`; the demo here only verified the `public` schema. Check the result of the first migration before going further.
- The Kratos database would be reachable from the whole LAN through `pg-lan`. Since a read of `sessions` is a login, decide whether to accept that or to keep the Kratos role from connecting through the LAN service (for example with `pg_hba` rules for that role).
- Plan a scheduled cleanup with a batch size that matches the traffic, plus your own retention job for `courier_messages` and `selfservice_errors`.

These are design inputs for [[06 - Deploying Kratos and Hydra with Flux]]; nothing has been changed in the homelab.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Pod never becomes ready; log repeats "Unable to determine network, retrying" | Migrations never ran against this database |
| Errors about missing columns after an upgrade | New binary, old schema; the migration job failed or was skipped. Check `migrate sql status` |
| All users gone after a restore | The `networks` row is missing or differs, so every `nid` filter matches nothing |
| Database size grows steadily with flat user count | No cleanup job, or a batch size too small for the flow rate |
| Old verification and recovery codes readable in a backup | `courier_messages` keeps plaintext bodies; it is never cleaned |
| A leaked dump lets an attacker into accounts | Session tokens are stored as is; revoke sessions and treat backups as secrets |
| `kratos cleanup sql` seems to do almost nothing | It deletes one batch (default 100) per table per run and waits a minute between tables |
| Connection errors under load | Pool too small (`max_conns`) or the database's `max_connections` exhausted by several replicas |

## Debugging

- **Is the schema current?** `kratos migrate sql status -e | grep -c Pending` should print 0 after an upgrade.
- **What is growing?** Count rows per table, and count expired rows per table (`where expires_at < now()`); the ratio tells you whether cleanup keeps up.
- **Why did a user's session stop working?** Look at the user's `sessions` rows: `active`, `expires_at` and `authenticated_at` explain most cases. Do it with the admin API (`GET /admin/identities/{id}/sessions`) rather than SQL where you can.
- **Why did an email not arrive?** `GET /admin/courier/messages` shows status and `send_count` ([[14 - Running and Debugging Kratos]]); in the table, `status` 1 is queued, 2 sent, 3 processing, 4 abandoned (`courier/message.go`).
- **Never edit rows by hand** to "fix" a user. Use the admin API ([[10 - Admin APIs and Identity Management]]), which keeps the identifiers, addresses and credentials consistent.

## When to use which option

| Situation | Choice |
|---|---|
| Unit tests, demos | `dsn: memory` |
| Single-node tools, experiments | SQLite file with `_fk=true` |
| Anything shared or long-lived | PostgreSQL with TLS, a dedicated role, backups and a tested restore |
| Kubernetes | A managed operator such as CloudNativePG; migrations as a Job before the new pods start |
| Upgrades | Backup, `migrate sql up`, check `status`, then roll the pods |
| Retention | `cleanup sql` on a schedule sized to traffic, plus your own job for courier messages and errors |

## Key takeaways

- Kratos supports PostgreSQL, MySQL, CockroachDB and SQLite; use PostgreSQL with TLS for anything real.
- `kratos migrate sql up` applies migrations (338 on PostgreSQL, 686 on SQLite in v26.2.0); `status` tells you whether the schema matches the binary; back up first, every time.
- 26 tables hold identities, credentials, sessions, flows, codes, the courier queue and errors; foreign keys cascade from identities, flows and sessions.
- Session tokens are stored as they are: a read of `sessions` is a login. Treat the database, replicas and backups as secrets.
- Expired rows stay until `kratos cleanup sql` deletes them, one batch per table per run; with defaults that is at most 100 rows per table per run.
- `courier_messages` (with plaintext bodies and codes) and `selfservice_errors` are never cleaned by Kratos.
- `nid` and the single `networks` row are Kratos's tenancy plumbing; keep them intact through restores.

## Common misconceptions

- **"Expired sessions are deleted."** They are ignored, then deleted only by `cleanup sql`.
- **"Read-only database access is harmless."** It reveals every live session token and, with the default cipher, stored provider tokens.
- **"Cleanup covers everything that expires."** It skips the courier queue and stored errors.
- **"Abandoned logins cost nothing."** Every started flow is a row with the full form as JSON.
- **"Migrations can always be rolled back."** `down` exists, but after the new version writes data, rolling back can lose it.
- **"`nid` is for multi-tenancy, so I can host two Kratos tenants in one database."** Open-source Kratos uses one network; multi-tenancy is an Ory Network feature.

## Self-check questions

1. In the demo, what did five anonymous `GET /self-service/login/api` requests write to the database, and why does that matter?
2. Why did a token copied from `sessions` work, and what does that imply for backups?
3. After the 22-second wait, the copied token got 401 but the row was still there. Explain both facts.
4. The first cleanup run used `-b 3`. Why were there still 4 login flows and 1 session afterwards?
5. Which two growing tables does `cleanup sql` never touch, and what sensitive content does one of them hold?
6. What is the maximum number of rows per table the Helm chart's default cleanup CronJob can remove per day, and how did you calculate it?
7. What happens if you start Kratos against an unmigrated database?

> [!success]- Answers
> 1. Five rows in `selfservice_login_flows`, each with its form as JSON. Anyone, including bots, can create flow rows without an account, so the flow tables grow with traffic, not with users, and need cleanup.
> 2. Kratos stores session tokens unhashed and looks them up by equality, so the stored value is the credential. Any backup or replica containing `sessions` lets the holder act as every user with a live session; backups must be encrypted and access-controlled like the primary.
> 3. Kratos checks `expires_at` on every lookup, so the expired session is rejected; but expiry does not delete anything, so the row remains until `kratos cleanup sql` removes it.
> 4. Cleanup deletes at most one batch (here 3) per table per run, oldest first. Seven login flows minus three left four; four sessions minus three left one.
> 5. `courier_messages` (and its `courier_message_dispatches`) and `selfservice_errors`. `courier_messages` stores the rendered subject and plaintext body of every email, including one-time verification and recovery codes and the recipient address.
> 6. 2,400: the CronJob runs hourly (`0 */1 * * *`) with `batch_size` 100, and each run deletes at most one batch per table, so 24 × 100.
> 7. `kratos serve` does not exit; it logs "Unable to determine network, retrying" with "Unable to locate the table" and never becomes ready.

## Exercises

1. Rerun the demo with `-b 3` three times in a row and record the counts after each run. Then set `--database.cleanup.sleep.tables 1m` and time one run.
2. Write a SQL query that reports, for every table with an `expires_at` column, the total rows and the expired rows. Run it before and after cleanup.
3. Design a retention job for `courier_messages` and `selfservice_errors`: what age, which statuses, and how you would test it safely.
4. Using the admin API, delete Ravi's identity and confirm with SQL that his credentials, addresses, sessions and devices disappeared through the cascade.
5. Run `kratos migrate sql status -e` with an older Kratos binary (for example v25.4.0) against the migrated database and describe what it reports.

## What changed in your mental model?

Before: Kratos's database is an implementation detail that holds users. After: it holds users, every live session in replayable form, every half-finished flow including those started by bots, and a permanent log of every message sent with its codes. Expiry is a query filter, not a deletion; cleanup is a job you must size and schedule; and the backup is a credential store.

## Can you explain this to a teammate?

A teammate proposes giving the analytics team a nightly read-only replica of the Kratos database. Using blocks 4 and 5, explain in two minutes what that replica would contain, why it is equivalent to handing over active logins, and what you would offer instead.

## Red-team this design

> Kratos runs on PostgreSQL with `sslmode=disable` across the cluster network. Nightly `pg_dump` files go to an unencrypted bucket that the whole engineering team can read. There is no cleanup job "because sessions expire". Support staff have read-only SQL access to investigate login problems. When a user reports a lost account, support edits `identities.traits` directly. The login page is public and often crawled.

What can go wrong?

> [!success]- Discussion
> - **`sslmode=disable`:** anyone who can sniff the cluster network sees password hashes and session tokens in transit.
> - **Readable dumps:** every engineer can log in as any user with a live session, read stored provider tokens if the cipher is `noop`, and read old verification and recovery emails. Encrypt dumps and restrict access to the backup role.
> - **No cleanup:** flow and session tables grow with crawler traffic indefinitely; queries and backups slow down; `courier_messages` and errors grow regardless.
> - **Support SQL access:** same exposure as the dumps, with live data. Give support admin-API-backed tooling that never shows tokens.
> - **Editing traits directly:** the email in `traits` diverges from `identity_credential_identifiers` and `identity_verifiable_addresses`, so the user may log in with the old address, or recovery goes to the wrong one. Use the admin API.

## Common interview and system-design question

*"What would you check before putting an identity service's database into production?"* A strong answer covers transport encryption and a dedicated role; backups that are encrypted, access-controlled and restore-tested; a migration procedure tied to upgrades with a backup step; retention for transient data (flows, sessions, codes, message queues, errors) with a job sized to traffic; and the realisation that session tokens and message bodies in the database are credentials, so read access is privileged. For Kratos specifically: `migrate sql status`, `cleanup sql` batch sizes and the tables it skips, and the single `networks` row.

## What to build next

Run [[Lab 07 - Kratos End to End]] against PostgreSQL instead of `memory`, and keep the row-count query from exercise 2 open while you work through it. Then read [[13 - Building a Frontend for Kratos]], which creates the flows you have just watched pile up, and [[10 - Databases, Migrations and Backups]] for the operational side across all Ory services.

**Next:** [[13 - Building a Frontend for Kratos]]
