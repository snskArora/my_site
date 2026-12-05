#iam-ory #ops #kratos

# Databases, migrations and backups

> [!abstract] What you will learn
> - How Kratos, Hydra and Keto use PostgreSQL, and a database layout (one role, one database, one schema per service) verified to work with all three.
> - What happens to the running old version while the new version's migrations run: Hydra v25.4.0 keeps working on the v26.2.0 schema, Kratos v25.4.0 can no longer log anyone in.
> - Expand and contract: why one Kratos migration breaks rolling upgrades, and how to roll the schema back with the right binary.
> - What two migrators running at once do to a database.
> - Logical backups (`pg_dump`) and continuous physical backups with point-in-time recovery, and what each costs and protects.
> - A restore drill that resurrects revoked sessions, deleted users, revoked tokens and removed permissions, and why every identity restore is a security event.
> - CloudNativePG in the homelab: what exists today (no backups), and validated manifests for databases, scheduled backups and a point-in-time restore.

## The problem

Every Ory service is a stateless process in front of a database ([[09 - Running Ory on Kubernetes]]). The database holds your users, their password hashes, every live session, your OAuth clients and signing keys (encrypted), every grant and token, and every permission. Three operations touch it in ways that can hurt: **migrations**, which change its shape while the old code is still running; **backups**, which copy credentials into another place; and **restores**, which move the whole identity system back in time, including decisions you made since.

The service chapters covered each database on its own: [[12 - Kratos Persistence and Database Model]] (26 tables, cleanup, a read of `sessions` is a login), [[10 - Hydra Configuration, Database and Deployment]] (16 tables, janitor, the shared `secrets.system`) and [[08 - Keto APIs, Deployment and Testing]] (four tables, the model file). This chapter takes the operational view across all three: in what order to migrate, whether the old version survives the new schema, and what a restore really gives back.

## The databases at a glance

Counts from v26.2.0 on PostgreSQL 18.7, captured in this chapter's demos:

| Service | Migrations | Tables | Holds | Grows with | Cleanup |
|---|---|---|---|---|---|
| Kratos | 338 | 26 | Identities, credentials, sessions, flows, codes, courier queue | Every flow started (bots included) and every login | `kratos cleanup sql` (not the courier queue or errors) |
| Hydra | 224 | 16 | Clients, encrypted JWKs, flows, grants, tokens | Every authorization and token | `hydra janitor` |
| Keto | 17 | 4 | Relationship tuples | Every permission written | None; tuples are your permissions |

Each service also has a `networks` table with one row and an `nid` column on its tables ([[12 - Kratos Persistence and Database Model]]). Keep that row intact through restores.

**Layout.** Give each service its own role and database. The homelab already uses that pattern with a schema named after the role, so PostgreSQL's default `search_path` (`"$user", public`) puts each application's tables into its own schema. [[12 - Kratos Persistence and Database Model]] left open whether Ory's migrations, which create unqualified table names, follow it. Part A of the CloudNativePG demo below checks it for all three services.

**Transport.** Use `sslmode=verify-full` (or at least `require`) whenever the database is on another machine; the connection carries password hashes and session tokens.

## Migrations: order, compatibility, rollback

### The order that matters

The three databases are independent: no Ory migration reads another service's database, so there is no cross-service migration order. What matters is the order **within** each service:

```mermaid
flowchart LR
    B["1. Back up the database<br>and the Secret"] --> M["2. Migrate<br>(new binary, migrate up)"]
    M --> R["3. Roll the pods<br>to the new version"]
    R --> C["4. End-to-end check:<br>login, token, permission"]
    C -->|"fails"| X["Roll back: schema down<br>with the NEW binary,<br>or restore the backup"]
```

Between steps 2 and 3 the old version runs against the new schema; during step 3 both versions run at once. Upgrade one service at a time, so a failure has one cause.

### Expand and contract

A schema change is safe for a rolling upgrade only if the old code keeps working against the new schema. The usual technique is **expand and contract**: release N adds the new column as nullable and starts writing it (expand), a backfill fills old rows, and only release N+1, when no old code is left, makes it mandatory or drops the old column (contract). If one release does both, the old pods break the moment the migration runs.

Kratos v26.2.0 does both in one release. Its migrations add `identity_id` to `identity_credential_identifiers` and `session_devices` as `UUID NULL` (`20251104000000000000_identifiers_devices_identity_id.up.sql`), backfill it (`persistence/sql/migrations/go/20251105000000000000_identity_id_not_null_fks.go`), and then set it `NOT NULL` with a foreign key (`20251105000000000003_identity_id_not_null_fks.postgres.up.sql`). Kratos v25.4.0 does not know the column. Hydra's v26.2.0 migrations go the other way: they drop `NOT NULL` constraints and defaults on `hydra_oauth2_flow` (`20251119112639000000_flow_drop_defaults.up.sql`, `20251202130532000000_flow_drop_check.postgres.up.sql`), which old code tolerates. The drill shows what each means.

## Seeing it, part 1: the upgrade drill from v25.4.0 to v26.2.0

`demos/07-ops/10-databases/upgrade-drill.sh` runs PostgreSQL 18.7 and the official `oryd/hydra` and `oryd/kratos` images on the host network (ports 22820 to 22829):

1. Installs v25.4.0 of both, completes a Hydra authorization code flow (driving the login and consent steps through the admin API), leaves a second login flow half-finished, and registers Asha in Kratos.
2. Applies the v26.2.0 migrations **while v25.4.0 keeps serving**.
3. Exercises v25.4.0 against the new schema.
4. Starts v26.2.0 beside v25.4.0, as during a rolling update, and crosses flows and tokens between versions.
5. Stops v26.2.0 (a rollback of the code) and, for Kratos, rolls the schema back.
6. Races two `migrate sql up` processes against empty databases.

The helpers live in `lib.sh`; a condensed outline of the drill (variables expanded, output handling left out, not runnable as shown):

```bash
ory hydra v25.4.0 hydra migrate sql up -e --yes                         # 1
ory kratos v25.4.0 kratos migrate sql up -e --yes -c /cfg/kratos.yml
hydra_start u23-up-hydra-old v25.4.0 hydra 22821 22822
kratos_start u23-up-kratos-old v25.4.0 kratos 22823 22824
ory hydra v26.2.0 hydra migrate sql up -e --yes                         # 2, old pods still running
ory kratos v26.2.0 kratos migrate sql up -e --yes -c /cfg/kratos.yml
k_login 22823 asha@example.com                                          # 3, old Kratos
hydra_start u23-up-hydra-new v26.2.0 hydra 22825 22826                  # 4
ory kratos v26.2.0 kratos migrate sql down -e --yes --steps 7 -c /cfg/kratos.yml   # 5
( ory hydra v26.2.0 race_hydra migrate sql up -e --yes ) & ( ory hydra v26.2.0 race_hydra migrate sql up -e --yes ) & wait   # 6
```

`ory` runs a one-shot container of the given image with the database's DSN (connection string); `pending` counts `Applied` and `Pending` lines from `migrate sql status` as a given version sees them.

Output (images `oryd/hydra` and `oryd/kratos` at v25.4.0 and v26.2.0, `postgres:18.7-alpine`, rootless Podman 5.4.2, captured 2026-11-29; a second run differed only in tokens, challenges and timings, and in which of the two racing migrators failed and with which error):

```text
== 1. v25.4.0 installed and serving (PostgreSQL 18.7)
  hydra schema as v25.4.0 sees it                            applied 218, pending 0
  kratos schema as v25.4.0 sees it                           applied 331, pending 0
  hydra: authorization code flow at v25.4.0                  access token ory_at_t5m..., refresh token ory_rt_gV_...
  hydra: a login flow started at v25.4.0 and left waiting    challenge QSV_ogxSZbaaQEW7... (1026 chars)
  kratos: Asha registered at v25.4.0                         session token ory_st_hq8...

== 2. v26.2.0 migrations applied while v25.4.0 keeps serving
  hydra schema as v26.2.0 sees it, before                    applied 218, pending 6
  kratos schema as v26.2.0 sees it, before                   applied 331, pending 7
  hydra migrate up: exit 0, 462 ms
  kratos migrate up: exit 0, 539 ms
  hydra schema as v26.2.0 sees it, after                     applied 224, pending 0
  hydra schema as v25.4.0 sees it, after                     applied 218, pending 0
  kratos schema as v25.4.0 sees it, after                    applied 331, pending 0

== 3. v25.4.0 against the v26.2.0 schema
  hydra v25.4.0 /health/ready                                200
  hydra v25.4.0 introspects its own earlier access token     active=true
  hydra v25.4.0 refresh grant                                new access token ory_at_tNI...
  hydra v25.4.0 client_credentials                           ory_at_4of...
  hydra v25.4.0 full authorization code flow                 ory_at_pcPV5qRqYEetzg42jyiMdUgHyWJF2WyZGgjp0wPUfBU.weocTfW8F
  kratos v25.4.0 /health/ready                               200
  kratos v25.4.0 whoami with Asha's earlier session          HTTP 200
  kratos v25.4.0 login as Asha                               ERROR:named insert: ERROR: null value in column "identity_id" of relation "session_devices" violates not-null constraint (SQLSTATE
  kratos v25.4.0 registers Ravi                              ERROR:ERROR: null value in column "identity_id" of relation "identity_credential_identifiers" violates not-null constraint (SQLSTA

== 4. v26.2.0 started beside v25.4.0 (a rolling update in progress)
  hydra v26.2.0 /health/ready                                200
  hydra v26.2.0 introspects the v25.4.0 refresh-grant token  active=true
  hydra v25.4.0-started login flow, finished at v26.2.0      tokens issued
  hydra v26.2.0 full authorization code flow                 access token ory_at_typ...
  hydra v25.4.0 introspects the v26.2.0 access token         active=true
  hydra v25.4.0 redeems the v26.2.0 refresh token            new access token ory_at_0m-...
  hydra v26.2.0-started login flow, finished at v25.4.0      tokens issued
  kratos v26.2.0 whoami with Asha's v25.4.0 session          HTTP 200
  kratos v26.2.0 login as Asha                               ory_st_2Uy...
  kratos v26.2.0 registers Chen                              ory_st_KRb...
  kratos v25.4.0 whoami with a session created at v26.2.0    HTTP 200

== 5. Rolling back: v26.2.0 stopped, v25.4.0 alone again on the migrated schema
  hydra v25.4.0 full authorization code flow                 ory_at_r4QTeRds8tB7jdJSffTT458NTgd_MZcqDoLP3wnelS0.pMIldlGgg
  kratos v25.4.0 login as Chen (registered at v26.2.0)       ERROR:named insert: ERROR: null value in column "identity_id" of relation "session_devices" violates not-null constraint (SQLSTATE
  kratos: v26.2.0 binary runs migrate sql down --steps 7     exit 0; as v26.2.0 sees it: applied 331, pending 7; as v25.4.0: applied 331, pending 0
  kratos v25.4.0 login as Chen after the schema rollback     ory_st_7FG...
  kratos v25.4.0 whoami with Chen's session from v26.2.0     HTTP 200

== 6. Two migrators racing on empty databases (v26.2.0)
  hydra: exit codes of the two migrators                     1 and 0; first error: ERROR: duplicate key value violates unique constraint "pg_type_typname_nsp_index" (SQLSTATE 23505)
  hydra: schema afterwards                                   applied 224, pending 0
  hydra: after one more migrate up                           applied 224, pending 0
  kratos: exit codes of the two migrators                    0 and 1; first error: ERROR: duplicate key value violates unique constraint "pg_type_typname_nsp_index" (SQLSTATE 23505)
  kratos: schema afterwards                                  applied 338, pending 0
  kratos: after one more migrate up                          applied 338, pending 0
```

### Reading the output

**Blocks 1 and 2: the size of the upgrade.** v25.4.0 to v26.2.0 is 6 Hydra migrations and 7 Kratos migrations, each set applied in about half a second in total on this tiny database (the backfill step scales with the number of credentials and sessions, so expect longer on a real one). After the migration, the old binaries report "pending 0": they only know their own migrations, so `migrate sql status` with the old binary cannot tell you the schema has moved on.

**Block 3: Hydra survives, Kratos half-survives.** Hydra v25.4.0 did everything on the new schema: readiness, introspection of earlier tokens, refresh, `client_credentials` and a complete authorization code flow. Kratos v25.4.0 reported ready and still validated Asha's existing session, but **every login and every registration failed**: the old code inserts rows into `session_devices` and `identity_credential_identifiers` without the `identity_id` column that the v26.2.0 migration has just made `NOT NULL`. In a rolling upgrade, every request that lands on an old Kratos pod after the migration Job finishes and before that pod is replaced fails. `/health/ready` stayed 200 throughout, because it checks the database connection and the migrations the old binary knows about.

> [!danger] Production-critical: Kratos v25.4.0 to v26.2.0 is not a zero-downtime upgrade
> From the moment the v26.2.0 migrations run until the last v25.4.0 Kratos pod is gone, logins and registrations on old pods fail with a `NOT NULL` violation; existing sessions keep working. Plan a short maintenance window: scale Kratos to zero (or put the login UI into maintenance), back up, migrate, start v26.2.0. Ory's zero-downtime migrations are an Enterprise License feature ([[03 - Ory Network vs Self-Hosted vs Enterprise License]]). For each future upgrade, run this drill against a copy of production before deciding.

**Block 4: mixed versions.** Hydra crossed every boundary: a login flow started at v25.4.0 finished at v26.2.0 and the other way round, tokens and refresh tokens were accepted by both. Hydra v25.4.0 to v26.2.0 can be rolled. Kratos v26.2.0 accepted Asha's old session and registered Chen, and the old Kratos accepted Chen's new session: reading is compatible, only the old writers break.

**Block 5: rolling back.** Stopping v26.2.0 does not bring Kratos back, because the schema stays migrated. The schema has to be rolled back too, and only the **new** binary can do it: it knows the 7 migrations and their `down` files, while the old one does not even see them. After `kratos migrate sql down --steps 7` with v26.2.0, v25.4.0 logged Chen in again and kept Chen's session. This rollback was harmless because the dropped columns hold derived data. A `down` that drops columns holding data the new version wrote loses that data; the backup from step 1 of the procedure is the real rollback.

**Block 6: two migrators.** Both services had one migrator fail with a PostgreSQL error and the other succeed, and the schema ended complete. Across runs the error changed (`duplicate key value violates unique constraint "pg_type_typname_nsp_index"`, `relation "identities" already exists`, and in other runs `deadlock detected` and `column ... already exists`): the two processes collided on the same migration, one transaction lost, and its process exited 1. In Kubernetes that is an init container restarting or a Job retrying, which then finds nothing pending. It worked here, on an empty database where every migration runs in a transaction. Migrations marked `autocommit` (several exist, for example `20250523000001000000_rm_oauth2_trusted_jwt_bearer_issuer_unefficient_uq_idx.postgres.autocommit.up.sql`) do not run in a transaction, so a collision there could leave a half-applied step. Run one migrator: the chart's hook Job, not init containers on several replicas ([[09 - Running Ory on Kubernetes]]).

## Backups: logical and physical

Two kinds of PostgreSQL backup exist, and they answer different questions:

| | Logical (`pg_dump`) | Physical with WAL archiving (CloudNativePG and Barman Cloud) |
|---|---|---|
| What it copies | SQL objects and rows of one database | The data directory, plus every write-ahead log (WAL) segment, the log of changes PostgreSQL writes before applying them |
| Restore to | The moment the dump started | Any moment since the base backup (point-in-time recovery) |
| Data lost on failure (RPO, recovery point objective) | Everything since the last dump | Seconds to minutes (the last unarchived WAL) |
| Time to restore (RTO, recovery time objective) | Grows with data size; re-creates indexes | Grows with base backup size plus the WAL to replay |
| Granularity | Per database: can restore Kratos alone | Per PostgreSQL cluster: all databases on it move back together |
| Good for | Drills, copies, migrations between versions, small databases | Production disaster recovery |

PostgreSQL's own documentation says both things you need to know about `pg_dump`: "It makes consistent exports even if the database is being used concurrently", and "except in simple cases, pg_dump is generally not the right choice for taking regular backups of production databases" ([pg_dump](https://www.postgresql.org/docs/18/app-pgdump.html), read 2026-11-29). It also dumps one database only: roles are global objects that need `pg_dumpall` or, on CloudNativePG, the declarative role list. Continuous archiving is what enables point-in-time recovery: "it is possible to restore the database to its state at any time since your base backup was taken" ([Continuous Archiving and Point-in-Time Recovery](https://www.postgresql.org/docs/18/continuous-archiving.html), read 2026-11-29).

**What a complete Ory backup contains:**

- The three databases (or the cluster).
- The secrets: Kratos `secrets.cookie` and `secrets.cipher`, Hydra `secrets.system` and `secrets.cookie`, Keto `secrets.pagination`. Without Hydra's system secret a restored Hydra cannot read its own signing keys (demo part 2, block 6).
- The configuration and models that live outside the database: identity schemas, Keto's OPL file, email templates, Helm values.

**A replica is not a backup.** A synchronous replica copies a `DROP DATABASE` or a bad migration within milliseconds.

**A backup is a credential store.** It contains password hashes, every live session token in replayable form, Hydra's encrypted keys (readable by whoever also has the secret) and the courier queue with one-time codes ([[12 - Kratos Persistence and Database Model]]). Encrypt it, store the secrets separately from it, and restrict who can read either.

## Seeing it, part 2: the restore drill

`demos/07-ops/10-databases/restore-drill.sh` runs Kratos, Hydra and Keto v26.2.0 on PostgreSQL 18.7 (ports 22830 to 22844) and tracks five facts: whether Asha's session token works, whether Ravi's and Chen's identities exist, whether a Hydra access token is active, and whether Keto lets Asha view `Doc:q3-plan`. It takes a `pg_dump` of each database, then makes changes that a real team would make after a backup, drops the databases, restores them, and finally re-applies the lost changes. A condensed outline (variables expanded, output handling left out, not runnable as shown):

```bash
for db in kratos hydra keto; do
  docker exec u23-rs-pg pg_dump -Fc -h 127.0.0.1 -p 22830 -U postgres $db > tmp.$db.dump          # backup
done
curl -X DELETE http://127.0.0.1:22834/admin/identities/$AID/sessions                          # after the backup
curl -X DELETE http://127.0.0.1:22834/admin/identities/<ravi>
curl http://127.0.0.1:22831/oauth2/revoke -d token=$AT -d client_id=$CID -d client_secret=$CSEC
curl -X DELETE "http://127.0.0.1:22842/admin/relation-tuples?namespace=Doc&object=q3-plan&relation=viewers&subject_id=asha"
k_register 22833 chen@example.com
psql -c "drop database kratos" ...                                                            # disaster
psql -c "create database kratos"; docker exec -i u23-rs-pg pg_restore -d kratos --no-owner < tmp.kratos.dump   # restore
hydra_start u23-rs-hydra-wrong v26.2.0 hydra 22835 22836 "$(openssl rand -hex 16)"            # wrong secret
curl -X DELETE "http://127.0.0.1:22832/admin/oauth2/tokens?client_id=$CID"                    # re-apply
```

Output (images `oryd/kratos`, `oryd/hydra` and `oryd/keto` at v26.2.0, `postgres:18.7-alpine`, rootless Podman 5.4.2, captured 2026-11-29; a second run differed only in identity IDs, key IDs, dump sizes by a few bytes and timings):

```text
== 1. Before the backup
  Asha's session token (whoami)                            HTTP 200
  Ravi's identity                                          de515c73
  Chen's identity                                          none
  the client_credentials access token (introspection)      active=true
  Keto: may Asha view Doc:q3-plan?                         true

== 2. Logical backup with pg_dump (custom format), one file per database
  kratos.dump                                              97868 bytes, 181 ms
  hydra.dump                                               72393 bytes, 168 ms
  keto.dump                                                9356 bytes, 182 ms
  inside kratos.dump: session tokens / bcrypt hashes       2 / 2

== 3. After the backup: Ravi revokes Asha's sessions, deletes his own test account, revokes the token,
      removes Asha's permission; Chen signs up
  Asha's session token (whoami)                            HTTP 401
  Ravi's identity                                          none
  Chen's identity                                          59a689fa
  the client_credentials access token (introspection)      active=false
  Keto: may Asha view Doc:q3-plan?                         false

== 4. Disaster: the three databases are dropped
  databases left                                           postgres

== 5. Restore from the dumps, check the schema, start the same versions with the same secrets
  pg_restore kratos                                        exit 0, 866 ms
  pg_restore hydra                                         exit 0, 746 ms
  pg_restore keto                                          exit 0, 482 ms
  kratos schema                                            applied 338, pending 0
  hydra schema                                             applied 224, pending 0
  keto schema                                              applied 17, pending 0
  networks rows (kratos, hydra, keto)                      1 1 1
  JWKS key IDs before / after                              848a6555,ca04ab90 / 848a6555,ca04ab90
  Asha's session token (whoami)                            HTTP 200
  Ravi's identity                                          de515c73
  Chen's identity                                          none
  the client_credentials access token (introspection)      active=true
  Keto: may Asha view Doc:q3-plan?                         true

== 6. The same restore started with a different secrets.system
  JWKS from the instance with the wrong secret             HTTP 500
  the restored token, introspected there                   active=false

== 7. Re-applying what happened after the backup (from your audit trail)
  Asha's session token (whoami)                            HTTP 401
  Ravi's identity                                          none
  Chen's identity                                          none
  the client_credentials access token (introspection)      active=false
  Keto: may Asha view Doc:q3-plan?                         false
```

### Reading the output

**Block 2: the backup is a login database.** The Kratos dump holds both session tokens and both password hashes in readable form (the hashes are bcrypt cost 4 only because the demo configures it). Anyone with this file can act as both users until their sessions expire, exactly as [[12 - Kratos Persistence and Database Model]] showed for the live table.

**Block 5: the restore worked, and moved everything back in time.** All three schemas matched the binaries, each `networks` row survived, and Hydra published the same two signing keys, because the restore used the same `secrets.system`. Then the five facts reverted to block 1:

- **Asha's revoked session works again.** If those sessions were revoked because her laptop was stolen, the thief is back in.
- **Ravi's deleted identity is back**, with its credentials.
- **The revoked access token is active again**, so every resource server that introspects accepts it.
- **Asha's removed permission is back** in Keto.
- **Chen, who signed up after the backup, is gone.** His account, password and sessions no longer exist, and he will see "account not found".

This is what restoring an identity system means: every security decision made after the backup is undone, and every legitimate change since is lost. With point-in-time recovery the window shrinks to minutes, but it is never zero, and if you restore to a point *before* an attack on purpose, everything after that point is gone too.

> [!danger] Production-critical: treat every identity restore as a security incident
> After a restore, before reopening traffic: re-apply every revocation, deletion and permission change made since the restore point (from Kratos and Hydra logs, your admin tooling's audit trail, or [[11 - Observability for Identity]]); if you cannot reconstruct them, revoke all sessions and all tokens and let everyone log in again; and tell users who registered or changed credentials in the lost window. [[12 - Incident Response for Identity]] has the full procedure.

**Block 6: the secret is part of the backup.** The same restored database, served by a Hydra with a different `secrets.system`, returned 500 for the JWKS (JSON Web Key Set, its published signing keys) and reported the restored token inactive. Without the original secret, a restore of Hydra loses every signing key and every token, and every relying party that cached the old keys has to fetch new ones ([[07 - Hydra JWKS and Key Rotation]]).

**Block 7: re-applying the lost decisions.** Revoking Asha's sessions, deleting Ravi again, revoking every token of the client (`DELETE /admin/oauth2/tokens?client_id=…`) and deleting the tuple brought the security state back to block 3. Chen stays lost: a restore cannot recreate data it never had.

## Seeing it, part 3: the CloudNativePG shape

`demos/07-ops/10-databases/cnpg-shape.sh` checks the homelab's database pattern and validates CloudNativePG (CNPG, a Kubernetes operator that runs PostgreSQL clusters) manifests for Ory, without touching any real cluster:

- **Part A** creates, for each service, a role, a database owned by it and a schema named after it, runs the v26.2.0 migrations as that role, and counts tables per schema. Then a second role tries to read `kratos.sessions`.
- **Part B** starts a throwaway k3s API server on `127.0.0.1:22801` (own kubeconfig, address checked before use), installs only the CustomResourceDefinitions from CloudNativePG 1.30.2 (the operator version the homelab runs) and the Barman Cloud Plugin 0.16.0, both checked by SHA-256, and runs `kubectl apply --dry-run=server` on the three manifests in `cnpg/`.

`cnpg/backups.yaml`, the part the homelab does not have yet:

```yaml
apiVersion: barmancloud.cnpg.io/v1
kind: ObjectStore
metadata:
  name: pg-backups
  namespace: databases
spec:
  retentionPolicy: "30d"
  configuration:
    destinationPath: s3://homelab-pg-backups/
    endpointURL: https://s3.example.com
    s3Credentials:
      accessKeyId: {name: pg-backups-s3, key: ACCESS_KEY_ID}
      secretAccessKey: {name: pg-backups-s3, key: ACCESS_SECRET_KEY}
    wal:
      compression: gzip
    data:
      compression: gzip
---
apiVersion: postgresql.cnpg.io/v1
kind: ScheduledBackup
metadata:
  name: pg-daily
  namespace: databases
spec:
  schedule: "0 30 2 * * *"   # six fields, seconds first: 02:30:00 every day
  backupOwnerReference: self
  immediate: true
  cluster: {name: pg}
  method: plugin
  pluginConfiguration:
    name: barman-cloud.cloudnative-pg.io
```

`cnpg/identity-databases.yaml` adds `plugins: [{name: barman-cloud.cloudnative-pg.io, isWALArchiver: true, parameters: {barmanObjectName: pg-backups}}]` and managed roles `kratos`, `hydra` and `keto` to a stand-in for the homelab's `pg` Cluster, plus one `Database` resource per service in the homelab's style (`name`, `owner` and a `schemas` entry with the same name). `cnpg/restore-pitr.yaml` bootstraps a **new** cluster `pg-restore` from the bucket with `recoveryTarget.targetTime`, because "recovery is not performed in-place on an existing cluster. Instead, it is used to bootstrap a new cluster from a physical backup" ([CloudNativePG 1.30, Recovery](https://cloudnative-pg.io/docs/1.30/recovery/), read 2026-11-29). The `ObjectStore`, `isWALArchiver`, `method: plugin` and `externalClusters[].plugin` shapes follow the plugin's usage page ([Using the Barman Cloud Plugin](https://cloudnative-pg.io/plugin-barman-cloud/docs/usage/), version 0.16.0, read 2026-11-29).

Output (PostgreSQL 18.7, Ory v26.2.0 images, k3s v1.35.10+k3s1, CloudNativePG 1.30.2 and Barman Cloud Plugin 0.16.0 CRDs, captured 2026-11-29; a second run was identical):

```text
== A. Role-named schemas on PostgreSQL 18.7
  kratos  applied 338, pending 0 | tables per schema: kratos=26 | public schema owner: pg_database_owner
  hydra   applied 224, pending 0 | tables per schema: hydra=16 | public schema owner: pg_database_owner
  keto    applied 17, pending 0 | tables per schema: keto=4 | public schema owner: pg_database_owner
  role 'intruder' reading kratos.sessions: ERROR:  permission denied for schema kratos

== B. CloudNativePG manifests, server-side dry run
  API server https://127.0.0.1:22801; CRDs installed: 12
  cnpg/identity-databases.yaml: cluster.postgresql.cnpg.io/pg created (server dry run)
  cnpg/identity-databases.yaml: database.postgresql.cnpg.io/pg-kratos created (server dry run)
  cnpg/identity-databases.yaml: database.postgresql.cnpg.io/pg-hydra created (server dry run)
  cnpg/identity-databases.yaml: database.postgresql.cnpg.io/pg-keto created (server dry run)
  cnpg/backups.yaml: objectstore.barmancloud.cnpg.io/pg-backups created (server dry run)
  cnpg/backups.yaml: scheduledbackup.postgresql.cnpg.io/pg-daily created (server dry run)
  cnpg/restore-pitr.yaml: cluster.postgresql.cnpg.io/pg-restore created (server dry run)
  a typo, for contrast (retentionPolicy: 30 days):
    The ObjectStore "pg-backups" is invalid: spec.retentionPolicy: Invalid value: "30 days": spec.retentionPolicy in body should match '^[1-9][0-9]*[dwm]$'
```

### Reading the output

**Part A: the homelab pattern works for Ory.** All three services migrated completely as their own role, and every table landed in the role-named schema (26, 16 and 4, the same counts as in the `public` schema elsewhere in this book). No configuration change was needed: the default `search_path` did it. Another role could connect to the `kratos` database (PostgreSQL grants `CONNECT` to everyone by default) but could not read `kratos.sessions`, because the schema belongs to `kratos`. This settles the open point in [[12 - Kratos Persistence and Database Model]].

**Part B: the manifests match the operator's schemas.** All seven objects passed server-side validation against the real CRDs. The deliberate typo shows what that catches: the plugin's CRD requires `retentionPolicy` to match `^[1-9][0-9]*[dwm]$`. A dry run proves the shape, not the behaviour: it did not run the operator, reach a bucket or take a backup. Note the six-field schedule: CloudNativePG's cron "includes a seconds field as the first entry" ([CloudNativePG 1.30, Backup](https://cloudnative-pg.io/docs/1.30/backup/), read 2026-11-29), so `0 30 2 * * *` is 02:30:00, and a five-field crontab line would mean something else.

> [!info] Standard versus implementation
> CloudNativePG 1.30 still has a built-in `barmanObjectStore` backup method, but its documentation marks it "deprecated from 1.26 in favor of the Barman Cloud Plugin; 1.31 is the last minor release with native support, which is removed starting from 1.32.0" ([Backup](https://cloudnative-pg.io/docs/1.30/backup/)). New setups should use the plugin, as above. Volume-snapshot backups are the other option, "if supported by the underlying storage class".

## How it looks in Ory

- **Commands.** `kratos migrate sql up|down|status -e`, `hydra migrate sql up|down|status -e`, `keto migrate up|down|status`. `down` takes `--steps N` and its help warns: "Before running this command, create a backup of your database. This command can be destructive" (`kratos migrate sql down --help`, v26.2.0).
- **Which binary.** Status and `down` are only meaningful with the binary whose migrations you want to see or undo. The old binary reports "pending 0" on a newer schema.
- **No cross-service order.** Each service owns one database; migrate and roll one service at a time.
- **Restores.** Ory has no restore command; it is PostgreSQL's job. After a restore, check `migrate status` with the running binary, the `networks` row, and the JWKS, then re-apply revocations.
- **Commercial.** Zero-downtime migrations are an Ory Enterprise License feature ([[03 - Ory Network vs Self-Hosted vs Enterprise License]]); Ory Network runs and backs up the databases for you.

## In the homelab

Read from `~/github/lab` without changing anything:

- The CNPG cluster `pg` in namespace `databases` runs two instances of PostgreSQL 18.7 with synchronous replication while the replica is up (`dataDurability: preferred`), 10 GiB each, on the default storage class `local-path` (local-path-provisioner v0.0.37, `reclaimPolicy: Retain`), managed by CNPG operator 1.30.2 (`apps/homelab/postgres/cluster.yaml`, `infrastructure/controllers/cnpg.yaml`, `infrastructure/controllers/local-path.yaml`).
- **There are no PostgreSQL backups today.** `cluster.yaml` has no `plugins`, `backup` or `ScheduledBackup`, and `todo.md` lists "Postgres backups, waiting on a bucket or the SSDs". The replica protects against a node failure, not against a bad migration or a dropped database.
- local-path-provisioner is not a CSI driver, so CNPG's volume-snapshot backups are not available; WAL archiving to an object store through the Barman Cloud Plugin is the route.
- Applications get a role, a `Database` resource and a role-named schema (`pg-airflow`, `pg-goatcounter`). Part A shows Kratos, Hydra and Keto fit that pattern unchanged.
- The primary is also exposed on the LAN as `pg-lan` (`postgres.sunny`), so the Kratos role could connect from any LAN machine with its password. Since a read of `sessions` is a login, consider a `pg_hba` rule that limits the identity roles to the pod network.

Nothing here has been applied. Decisions for you:

| Decision | Options | Pros | Cons |
|---|---|---|---|
| Where WAL and base backups go | A cloud S3-compatible bucket (off site); an S3-compatible server on the planned 2 TB SSDs; both | Cloud: survives losing the house. Local: fast, no egress cost, no third party holds credential-bearing backups | Cloud: a third party stores your users' hashes and tokens (encrypt), monthly cost. Local: same building as the cluster |
| Backups before Ory goes live | Set up the ObjectStore and ScheduledBackup first; or launch Ory and add backups later | First: a restore is possible from day one | Later: until then, losing the cluster loses every identity, client and key |
| Restore drill cadence | After setup and after every Ory upgrade; or monthly | A drill is the only proof a backup restores | Each drill needs a scratch cluster and an hour |
| Identity roles on `pg-lan` | Leave as is; restrict with `pg_hba` to the pod network | Restricting removes a LAN path to credentials | Debugging from a laptop then needs `kubectl port-forward` |

## Failure modes

| Symptom | Likely cause |
|---|---|
| After the migration Job, logins and registrations fail with `null value in column "identity_id"` | Kratos v25.4.0 pods still running against the v26.2.0 schema |
| Old pods report ready but fail requests during an upgrade | `/health/ready` only checks the migrations the old binary knows |
| `migrate sql status` says nothing is pending, yet the schema is newer | Status run with the old binary |
| A migration init container or Job fails once with `duplicate key`, `already exists` or `deadlock detected`, then succeeds | Two migrators ran at once |
| After a restore, revoked sessions or tokens work again, deleted users are back | Expected: the restore undid them. Re-apply from the audit trail, or revoke everything |
| After a restore, users who signed up recently cannot log in | Their rows were created after the restore point |
| Restored Hydra returns 500 on JWKS, all tokens inactive | Restored without the original `secrets.system` |
| Restored Kratos or Hydra sees no users or clients | The `networks` row is missing or different |
| Restore impossible: no backup | Replication mistaken for backup |

## Debugging

- **Which migrations does the new version add?** Run `migrate sql status` with the new binary against a copy of production; the `Pending` lines are the upgrade.
- **Will the old version survive them?** Read the pending `up` files for `SET NOT NULL`, `DROP COLUMN`, renamed columns and new mandatory foreign keys, then run this chapter's drill against a copy.
- **What failed in the migration?** The Job's or init container's log ends with the PostgreSQL error and `SQLSTATE`; compare with the migration file it names.
- **Does a backup restore?** Only a restore answers that. Restore into a scratch database, run `migrate status`, start the service, check login, a token and a permission.
- **What did the restore undo?** Compare the restore point with Kratos and Hydra admin actions in your logs since then ([[06 - Reading Ory Logs and Errors]]).

## When to use which approach

| Situation | Approach |
|---|---|
| Lab, demo, small single-node tool | `pg_dump` per database on a schedule, plus the secrets, stored encrypted |
| Production on Kubernetes | CNPG with WAL archiving and scheduled base backups through the Barman Cloud Plugin; restore drills into a new cluster |
| Upgrade where the old version survives the new schema (Hydra v25.4.0 to v26.2.0) | Backup, migration Job, rolling update |
| Upgrade where it does not (Kratos v25.4.0 to v26.2.0) | Backup, maintenance window: stop old pods, migrate, start new |
| Rolling back after a migration | Schema `down` with the new binary if the dropped data is derived; otherwise restore the backup |
| Restoring identity data | Restore into a new database or cluster, verify, re-apply revocations, then switch traffic |

## Key takeaways

- Kratos, Hydra and Keto each own one database; there is no cross-service migration order, but within each service it is always backup, migrate, roll, check.
- Kratos's role-named-schema layout works for all three services unchanged, and keeps other roles out.
- Hydra v25.4.0 runs fine on the v26.2.0 schema; Kratos v25.4.0 cannot log in or register on it, because one release adds, backfills and enforces `identity_id`. Old pods still report ready.
- Only the new binary can see or undo the new migrations; the old binary reports "pending 0".
- Two concurrent migrators collide; one fails and the other finishes. Run one.
- `pg_dump` is consistent and per database; production needs continuous WAL archiving for point-in-time recovery. Back up the secrets with the data, and treat both as credential stores.
- A restore brings back revoked sessions, deleted users, revoked tokens and removed permissions, and loses everything after the restore point. Every identity restore is a security incident.
- The homelab has no PostgreSQL backups today.

## Common misconceptions

- **"Our replica is our backup."** It replicates the mistake too.
- **"If the old pods pass readiness, the upgrade is compatible."** Readiness checked only the old binary's migrations while every Kratos login failed.
- **"Rolling back means deploying the old image."** The schema stays migrated; roll it back with the new binary or restore.
- **"Restoring the database restores the service."** Without `secrets.system`, Hydra's keys and tokens are unreadable.
- **"A restore only loses recent data."** It also resurrects everything you revoked or deleted since.
- **"Migrations are serialized by the database."** Two Ory migrators collided in every run.

## Self-check questions

1. Why did Kratos v25.4.0 still validate Asha's session but fail to log her in after the v26.2.0 migration?
2. Which binary must run `migrate sql down` to undo the v26.2.0 migrations, and why?
3. What is expand and contract, and which half did the Kratos v26.2.0 release skip?
4. Name four things that came back after the restore in part 2, and one that was lost.
5. Why did a Hydra started with a different `secrets.system` return 500 for the JWKS on a correct restore?
6. What does point-in-time recovery need that `pg_dump` does not provide?
7. Why is a dry run of the CNPG manifests not proof that backups work?

> [!success]- Answers
> 1. Validating a session only reads `sessions`; logging in inserts a `session_devices` row and registering inserts an `identity_credential_identifiers` row. v26.2.0 made `identity_id` `NOT NULL` on both, and v25.4.0 does not set it.
> 2. The new one (v26.2.0). Only it contains those migrations and their `down` files; the old binary does not know they exist and reports "pending 0".
> 3. Expand adds new structures in a way old code tolerates (nullable column, old code ignores it); contract removes or enforces only after no old code runs. v26.2.0 added, backfilled and enforced `NOT NULL` in one release, so it contracted while v25.4.0 could still be running.
> 4. Asha's revoked session, Ravi's deleted identity, the revoked access token, Asha's removed Keto permission; Chen's account, created after the backup, was lost.
> 5. Hydra's signing keys are stored encrypted with `secrets.system`. A different secret cannot decrypt them, so the JWKS endpoint fails, and opaque tokens signed with the original secret do not verify.
> 6. A continuous archive of write-ahead log segments since a base backup, so PostgreSQL can replay changes up to a chosen moment. A dump is one snapshot.
> 7. The API server validated the objects against the CRD schemas only. No operator ran, no bucket was reached, no WAL was archived and nothing was restored.

## Exercises

1. Rerun the upgrade drill with Kratos scaled to zero during the migration (stop the old container before step 2) and record what users would see.
2. Write a script that lists the `up` files between two Ory versions and flags `SET NOT NULL`, `DROP COLUMN` and `RENAME`. Run it for Hydra, Kratos and Keto from v25.4.0 to v26.2.0.
3. Extend the restore drill with a second dump taken after block 3, restore that one instead, and compare.
4. Add Keto to the upgrade drill. Does Keto v25.4.0 survive the v26.2.0 schema?
5. On the [[Lab 00 - Environment Setup]] cluster, install CloudNativePG 1.30.2 and the Barman Cloud Plugin with a local S3-compatible server, apply `cnpg/`, take a backup, write data, and restore `pg-restore` to a time between the two.
6. Design the audit trail you would need to re-apply block 3's changes automatically after a restore.

## What changed in your mental model?

Before: the database is where Ory keeps its data, migrations are a step in the deploy, and backups are insurance. After: a migration changes the ground under running code, and whether the old version survives decides between a rolling upgrade and a maintenance window (here, yes for Hydra, no for Kratos). A backup is a second credential store that must travel with its secrets. A restore is time travel that undoes your security decisions, so it is an incident to manage, not just a recovery to run.

## Can you explain this to a teammate?

A teammate wants to upgrade Kratos from v25.4.0 to v26.2.0 "with a normal rolling update, since the chart runs migrations first". Using block 3 of the upgrade drill, explain in two minutes what users will see and what to do instead.

## Red-team this design

> The identity databases live on a two-instance PostgreSQL cluster with synchronous replication, "so we don't need backups yet". A nightly `pg_dump` of the Kratos database is planned and will go to a shared bucket that the whole team can read; Hydra is not backed up "because tokens are short-lived". Secrets are in the cluster only. Upgrades use init-container migrations on three replicas and a rolling update. If something goes wrong, the plan is to redeploy the previous image.

What can go wrong?

> [!success]- Discussion
> - **No backups:** a bad migration or `DROP` replicates to the standby instantly; every identity, client and key is lost.
> - **Readable dumps:** everyone with bucket access can log in as any user with a live session and attack the hashes. Encrypt and restrict.
> - **No Hydra backup:** losing it loses every client registration and signing key; every relying party must re-register and refetch keys. Back it up, with `secrets.system`.
> - **Secrets only in the cluster:** losing the cluster loses the secrets, so even a database backup cannot restore Hydra's keys.
> - **Three init-container migrators:** they collide; and for Kratos v25.4.0 to v26.2.0 the rolling update breaks logins on old pods until they are gone.
> - **Rollback by redeploying the image:** the schema stays migrated, so old Kratos keeps failing; the new binary's `down` or a restore is needed.
> - **No restore plan:** nobody has thought about the revocations a restore undoes.

## Common interview and system-design question

*"How do you upgrade and back up a self-hosted identity provider without losing users or reopening revoked access?"* A strong answer migrates per service with a backup first and one migrator; tests whether the old version survives the new schema (expand and contract) and chooses a rolling upgrade or a maintenance window accordingly; knows that rollback needs the new binary's down migrations or a restore; uses continuous WAL archiving for point-in-time recovery and backs up secrets and configuration with the data; treats backups as credential stores; restores into a new cluster and verifies before switching; and, the part most candidates miss, re-applies revocations and deletions after a restore or revokes everything.

## What to build next

Do exercise 5 to turn the dry-run manifests into a real backup and restore on the Lab 00 cluster. Then read [[11 - Observability for Identity]]: the audit trail that block 7 of the restore drill depends on comes from there.

**Next:** [[11 - Observability for Identity]]
