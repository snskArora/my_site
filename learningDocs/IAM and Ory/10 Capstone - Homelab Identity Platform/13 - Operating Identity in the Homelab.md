#iam-ory #capstone

# Operating identity in the homelab

> [!abstract] What you will learn
> - What "day 2" means for the capstone: the recurring work (upgrades, image rebuilds, secret and key rotation, backups and restore drills, monitoring, log hygiene) and the work you hope never to do (incidents, offboarding under pressure, break-glass access, recovery after a disaster).
> - How to upgrade Ory in this homelab: why the next Kratos upgrade needs a short maintenance window (as v25.4.0 to v26.2.0 did), why Hydra can roll, and what open source's lack of patch releases means for images.
> - Every secret and key the capstone holds, how each one rotates, what each rotation logs out, and the ory/hydra#3573 caveat that turns a Hydra signing-key rotation into a forced re-login.
> - A captured day-2 drill against Kratos and Hydra v26.2.0 on PostgreSQL 18.7: a backup, incident containment, offboarding, a disaster restore that brings every revoked credential and the offboarded person back, two post-restore runbooks, a key rotation that reproduces #3573 and its fix, and a log audit.
> - The monitoring and identity-event pipeline options, the log filters that must exist before Kratos logs anything, and the alerts that tell you about an incident before a user does.
> - Break-glass access, load, failure and recovery on a two-node cluster where "msi down = everything down", and a production checklist that collects the go-live blockers of chapters 01 to 06.
> - The operating decisions that remain yours, each with options and trade-offs.

## The problem

Chapters 01 to 12 build the platform. The day it goes live, a different kind of work starts, and identity makes it unforgiving in four ways that earlier modules measured one at a time:

- **Every recovery is also a security event.** Restoring the Kratos and Hydra databases brings back sessions you revoked, tokens you revoked and people you offboarded ([[10 - Databases, Migrations and Backups]]). In a homelab with no backups today (gap G8 of [[01 - Capstone Requirements and Inventory]]), that sounds like a problem for later. It is a problem for the runbook you write before the first backup.
- **Rotation has costs Ory does not hide.** A Kratos cookie-secret rotation done in one step logs everyone out ([[08 - Session Loss After Deployment and Other Production Surprises]]); a Hydra signing-key rotation on v26.2.0 leaves every refresh chain signing ID tokens with a key ID that no longer exists ([[07 - Hydra JWKS and Key Rotation]]).
- **Upgrades are not always rolling.** Kratos v25.4.0 could not log anyone in on the v26.2.0 schema; Hydra could ([[10 - Databases, Migrations and Backups]]). There are no open-source patch releases between versions ([[09 - Running Ory on Kubernetes]]).
- **The evidence is thin unless you collect it.** Kratos and Hydra emit identity events only as OpenTelemetry span events; admin calls carry no actor; Kratos logs session cookies on some cross-site request forgery (CSRF) failures ([[11 - Observability for Identity]]).

This chapter turns those findings into the capstone's operating model: a calendar of recurring work, runbooks as scripts you can test, a drill that runs them against real Kratos and Hydra, and the decisions that are yours. It reuses the Module 07 chapters and their demos for the mechanisms, and adds what is specific to running all of it together in this homelab.

> [!info] Where the facts come from
> Homelab facts were read on 2026-12-03 from `~/github/lab` at commit `f5cfc71`, tracked files plus the gitignored `todo.md`, `pad.md` and `decision.md`. The secrets file `passwords.json` was never opened. No `kubectl`, `helm` or `flux` command was run against the cluster.

## Day 2 at a glance

| Cadence | Work | Runbook or check | Chapter it builds on |
|---|---|---|---|
| Continuous | Alerts on failed logins, 5xx, the event stream itself | Alert rules below | [[11 - Observability for Identity]] |
| Daily | Physical database backups and WAL (write-ahead log) archiving (once set up) | CloudNativePG `ScheduledBackup` | [[10 - Databases, Migrations and Backups]] |
| Weekly | Read the backup and alert status; scan the log store for known credential patterns | `drill.py` block 9 as a query | This chapter |
| Monthly | Image advisories (`govulncheck`, Go's vulnerability scanner, on the running images), Ory and chart release notes, MicroK8s snap refresh (lab `todo.md`) | Rebuild decision (06 D6) | [[09 - Running Ory on Kubernetes]] |
| Per Ory release | Upgrade drill against a copy of production, then the real upgrade | Upgrade runbook below | [[10 - Databases, Migrations and Backups]] |
| Per schedule you choose (D3) | Secret and key rotation | Rotation table below | [[08 - Session Loss After Deployment and Other Production Surprises]], [[07 - Hydra JWKS and Key Rotation]] |
| After setup, after every upgrade, or monthly (D4) | Restore drill into a scratch database or cluster | Drill blocks 5 to 7 | [[10 - Databases, Migrations and Backups]] |
| Per event | Incident containment, offboarding, post-restore re-revocation | `ops.py contain`, `offboard`, `replay`, `revoke-all` | [[12 - Incident Response for Identity]], [[06 - Offboarding Done Completely]] |

## Upgrades

Open-source Ory publishes versions (v25.4.0 on 2025-11-07, v26.2.0 on 2026-03-20) and no patch releases in between; Ory's commercial builds receive patches ([[03 - Ory Network vs Self-Hosted vs Enterprise License]]). The capstone starts on v26.2.0, so its first real upgrade is whatever comes next. That upgrade is the one to plan for, using the evidence from the last one.

**What the v25.4.0 to v26.2.0 drill showed** ([[10 - Databases, Migrations and Backups]], part 1, captured on PostgreSQL 18.7):

- Kratos v26.2.0 adds a column, backfills it and sets it `NOT NULL` in one release. From the moment the migration runs until the last old pod is gone, every login and registration on an old Kratos pod fails with `null value in column "identity_id"`, while `/health/ready` stays `200`. Existing sessions keep working.
- Hydra v25.4.0 kept working on the v26.2.0 schema, and flows and tokens crossed between versions in both directions. Hydra can roll.
- Two migrators racing on the same database: one failed and the other succeeded, with different PostgreSQL errors across runs. Ory's migrator takes no lock.
- Rolling the Kratos schema back works only with the **new** binary (`migrate sql down --steps N`); the old one does not know the new migrations exist.

Ory's zero-downtime migrations are an Enterprise License feature, so a self-hoster plans for the Kratos behaviour above on every version until a drill proves otherwise.

**Upgrade runbook for the capstone.** One service at a time, Hydra and Kratos never on the same evening:

1. Read the release notes and the pending migrations: `kratos migrate sql status -e` with the **new** binary against a copy of production lists them; read the `up` files for `SET NOT NULL`, `DROP COLUMN` and new mandatory foreign keys.
2. Run the upgrade drill from [[10 - Databases, Migrations and Backups]] against that copy, old and new versions side by side. Its result decides between a rolling upgrade and a window.
3. Take a backup (physical, or a `pg_dump` per database for a homelab-sized database) and confirm the Secrets are in the backup set.
4. **Rolling (Hydra so far):** bump the HelmRelease's image digest and chart version in Git; Flux runs the migration (hook Job or init container, 06 D2) and rolls the pods.
5. **Window (Kratos so far):** announce it, scale the Kratos Deployment to zero (in Git, so Flux does not undo it), let the migration run, then raise the replicas. Login is unavailable for the length of the migration; existing sessions are unaffected once the new pods are up. The window length is measured in the drill (the v26.2.0 migrations took about half a second on a tiny database; the backfill scales with credentials and sessions).
6. Verify end to end: a password or passkey login, a GitHub login, a Hydra authorization code flow, a refresh, an introspection, one permission check. [[12 - Capstone Test Plan]] is the list.
7. Keep the backup until the next one has been verified; roll back with the new binary's `down` only if the dropped data is derived, otherwise restore.

**Images between versions.** Without patch releases, security fixes in Go or in Ory's dependencies reach you only if you rebuild. [[09 - Running Ory on Kubernetes]] measured the official v26.2.0 images (Go 1.26.0, Alpine past end of support, dozens of `govulncheck` advisories in binary mode) and built a patched image. Which images the capstone runs is decision D6 of [[06 - Deploying Kratos and Hydra with Flux]]; this chapter adds the cadence (D1 below). Whatever you choose, pin by digest, as the chapter 06 base does, so that "which image is running" has one answer.

> [!warning] Trap
> `/health/ready` checks the database and the migrations the running binary knows about. During a Kratos migration it reported ready on pods that could not log anyone in. Readiness probes are not an upgrade test; a scripted login is.

## Secret and key rotation

The capstone holds these secrets. The table says how each rotates and what a rotation ends. The mechanisms were captured in the linked chapters; the "on compromise" column comes from [[12 - Incident Response for Identity]].

| Secret | Where it lives (chapter 06) | Planned rotation | What it ends | On compromise |
|---|---|---|---|---|
| Kratos `secrets.cookie` | `kratos-secrets/secretsCookie` | Three deploys: `[A, B]`, `[B, A]`, `[B]` after one `session.lifespan` | Nothing if done in three steps; browser sessions and outstanding codes if done in one | One step: everyone logs in again ([[08 - Session Loss After Deployment and Other Production Surprises]]) |
| Kratos `secrets.cipher` | `kratos-secrets/secretsCipher` (exactly 32 characters) | New first, old kept; nothing re-encrypts old data | Readability of stored upstream tokens (GitHub) once the old one is removed | Rotate, revoke the stored tokens at GitHub |
| Kratos `secrets.default` | `kratos-secrets/secretsDefault` | As `secrets.cookie` | Whatever it signs when the specific secrets are unset | As `secrets.cookie` |
| Hydra `secrets.system` | `hydra-secrets/secretsSystem` | `[new, old]`, re-encrypt the stored keys (`GET` and `PUT` each key), remove `old` after the refresh-token lifetime | Nothing if done this way; `500`s from the JWKS (the JSON Web Key Set, Hydra's published public keys) and unusable refresh tokens if `old` is removed early ([[07 - Hydra JWKS and Key Rotation]], step 6) | Rotate it and the signing keys; revoke all consents |
| Hydra `secrets.cookie` | `hydra-secrets/secretsCookie` | As Kratos's cookie secret | In-flight login and consent flows fail ("CSRF session cookie could not be decoded") if done in one step | One step |
| Hydra signing keys (`hydra.openid.id-token`, `hydra.jwt.access-token`) | Hydra's database, encrypted with `secrets.system` | Pre-publish, promote, retire ([[07 - Hydra JWKS and Key Rotation]] runbook) | **Every refresh chain older than the rotation, in v26.2.0** (below) | New key, delete old, revoke all consents |
| OAuth client secrets (Grafana, Airflow, gateway) | Each tool's Secret and Hydra | `PUT /admin/clients/{id}` with a new secret and the tool's Secret in the same change | The old secret immediately: Hydra keeps no overlap ([[07 - Threat Model - Machine-to-Machine Services]]) | Rotate, delete its tokens |
| `private_key_jwt` keys (`ci-deployer`) | The CI system | Add the new public key to the client's JWKS, switch, remove the old one | Nothing if overlapped; Hydra caches a `jwks_uri` for an hour ([[07 - Hydra JWKS and Key Rotation]], step 7) | Remove the key and change `jwks_uri` or use inline `jwks` |
| GitHub OAuth app secret | Kratos's provider configuration (chapter 07) and GitHub | Generate a new secret at GitHub, update Kratos, then delete the old one; whether GitHub keeps both valid in between is a check against GitHub's current documentation | New GitHub logins fail while Kratos and GitHub disagree | Rotate at GitHub, then Kratos |
| Postgres role passwords (`pg-kratos`, `pg-hydra`) | `databases` namespace, `cnpg.io/reload` label | Change the Secret and let the CloudNativePG operator reconcile the managed role (check the behaviour in CloudNativePG's documentation), then roll Ory with the new DSN (database connection string) | New database connections until the DSN matches | Same, plus the `pg-lan` question (chapter 03 D8) |

### The ory/hydra#3573 caveat

Hydra stores the signing key ID in the OAuth 2.0 session when a grant is created and reuses it on every refresh. After a key rotation, refreshed tokens are signed with the new key but name the old, deleted key in their header, so every verifier that selects keys by `kid` rejects them ([[07 - Hydra JWKS and Key Rotation]], step 4b). The issue, [ory/hydra#3573](https://github.com/ory/hydra/issues/3573), was closed on 2026-10-29 as "fixed in 26.3.17", an Ory Enterprise License build; no open-source release contains the fix as of this writing. Block 8 of the drill below reproduces it for ID tokens on v26.2.0 and shows the capstone's mitigation: rotate rarely, and make every rotation a forced re-login by revoking consents, so that each refresh chain ends and every client starts a fresh grant with the new key.

> [!danger] Production-critical
> In this homelab the affected clients are the ones that refresh: the CLI (`homelab-cli`), and Grafana and Airflow if they refresh their sessions through Hydra. Grafana with `validate_id_token` on (chapter 09) would reject a refreshed ID token naming the old key. Schedule Hydra key rotations together with a consent revocation for every subject, announce a re-login, and never rotate the signing key as a routine weekly job on v26.2.0.

## Backups and restore drills

**What a complete capstone backup contains:**

| Part | Where it comes from | Notes |
|---|---|---|
| Kratos and Hydra databases (and Keto's, if chapter 03 D6 adds it) | CloudNativePG physical backups with WAL archiving through the Barman Cloud Plugin, or `pg_dump` per database | Manifests validated in [[10 - Databases, Migrations and Backups]], part 3; nothing applied |
| `secrets.system`, `secrets.cookie`, `secrets.cipher`, client secrets | `passwords.json` `.ory` (chapter 06 option A), or SOPS (secrets encrypted inside Git) or the key vault | Without `secrets.system` a restored Hydra cannot read its keys (`JWKS` `500`) |
| Configuration outside the databases | Git: identity schema, Helm values, Keto model, mail templates | Already backed up by being in Git |
| The runbook journal | Wherever `ops.py` writes it (below) | Needed to re-apply decisions after a restore |

Two homelab facts shape this. First, there are **no PostgreSQL backups today** (`todo.md`: "Postgres backups, waiting on a bucket or the SSDs"). Second, the lab already backs up the MicroK8s datastore nightly on msi (`scripts/04-install-dqlite-backup.sh`), and that backup "contains every Secret in the cluster", plus a gzipped YAML dump of all Secrets, kept in `/var/backups/microk8s` with mode 700. Once Ory runs, `kratos-secrets` and `hydra-secrets` are in that backup, on the same machine as the cluster. That is a copy of the secrets, not an off-site one, and not a copy of the databases.

**A backup is a credential store.** The drill's `pg_dump` of the Kratos database contained both live session tokens in readable form (block 2), and each one is a login until it expires. Encrypt backups, store the secrets separately from the database backups, and restrict who can read either.

**A restore is a time machine for security decisions.** Block 5 of the drill restores a backup taken before an incident and an offboarding: the stolen session works again, the revoked CLI tokens are active again, and the offboarded person can log in with a password. The capstone needs a **post-restore runbook** before the first restore, with one of two policies (D5):

- **A. Replay the journal.** Every runbook action (`contain`, `offboard`) writes a line to a journal. After a restore, `ops.py replay <restore point>` re-applies everything newer than the restore point. Block 6: the security state came back exactly. It is only as complete as the journal: anything done by hand without the script is missing.
- **B. Revoke everything.** `ops.py revoke-all` ends every session, every consent and login session, and every client's tokens. Block 7: everyone logs in again, CI fetches new tokens. But it does **not** undo the restore of identity state: Ravi, offboarded after the backup, was `active` again and could log in. Revocation ends credentials; it does not re-apply decisions about identities. Policy B still needs the offboarding list.

## Monitoring and the identity-event pipeline

[[11 - Observability for Identity]] measured what Kratos and Hydra v26.2.0 export and built a bridge from span events to VictoriaLogs. For the capstone, three pieces have to be decided and wired.

**Metrics.** Ory serves Prometheus metrics only on the admin port. Scraping them means letting VictoriaMetrics reach ports 4434 and 4445, which are the unauthenticated admin APIs. That trade-off is decision D4 of [[06 - Deploying Kratos and Hydra with Flux]] (no scraping, scraper-only NetworkPolicy, or a metrics-only proxy); the annotation values for the lab's `annotated-pods` scrape job are in [[11 - Observability for Identity]].

**Identity events.** Kratos's 28 and Hydra's 15 events exist only as span events, so without tracing there is no record of a successful or failed login with an identity ID. The options are (A) an event bridge or OpenTelemetry Collector writing events to VictoriaLogs, (B) a trace store plus the bridge, or (C) no tracing, with the admin proxy and your own runbook journal as the only records. Whichever you choose, three rules from that chapter apply: `sampling_ratio: 1`, strip `traceparent`, `tracestate` and the Jaeger and B3 headers at the edge (a client sending flags `00` made its own failed login vanish), and reset client-IP headers at the edge so `ClientIP` means something. Neither Kratos's admin session revocation nor Hydra's login-session revocation emits an event, which is one more reason the runbook journal exists.

**Retention.** VictoriaLogs keeps 14 days or 10 GiB and has no backups. An incident found on day 15 has no evidence. D6 below asks whether identity events get their own retention.

**Alerting.** The lab has none yet (`todo.md`: "Alerting"; gap G11). The alert rules in [[11 - Observability for Identity]] ("What to alert on") are the starting set; for the capstone the essential four are the failed-login rate on `POST /self-service/login`, 5xx on Kratos and Hydra, Kratos `IdentityDeleted` and Hydra `OAuth2ClientCreated` events outside a change window, and **the event stream itself going quiet** while the login counter rises, because every event pipeline fails silently. Where alerts are evaluated and how they reach you is decision D8.

## Log hygiene

The order matters: protect or filter the log store **before** Kratos writes its first line there (gaps G6 and N7 of chapter 01).

| Leak | Where it comes from | Control | Verified in |
|---|---|---|---|
| Session cookies in `received_cookies` | Kratos's CSRF failure handler, at `warning`, for unsafe requests without a CSRF token (block 9 of the drill: one POST from a scanner is enough) | Fluent Bit `record_modifier` with `remove_key: received_cookies` | [[06 - CSRF]], [[11 - Observability for Identity]] block 6 |
| One-time codes in `message_subject` | Kratos courier, whenever mail delivery fails, at any level; the chart's courier defaults to `trace` | Fluent Bit `modify` masking `message_subject`; courier `statefulSet.log.level: info` (chapter 06 base) | [[14 - Running and Debugging Kratos]], [[11 - Observability for Identity]] |
| Every configuration value, secrets included | Oathkeeper's startup "Loaded config" line at `info` | Run Oathkeeper at `warn` (Oathkeeper rejects `warning` and exits) | [[06 - Reading Ory Logs and Errors]] |
| Client-chosen sampling and client IPs | Trace and client-IP headers passed through | Strip and reset at Envoy Gateway and on the cloudflared path | [[11 - Observability for Identity]] |
| Cookie headers at the gateway | Access logs that print request headers | Never log `Cookie` or `Authorization` | [[11 - Observability for Identity]] |

The two Fluent Bit filters go into the `filters` list of `apps/homelab/monitoring/fluent-bit.yaml`, after the existing `kubernetes` filter, with `match: kube.*`. They were tested on the exact Fluent Bit image the lab pins (digest `sha256:c5542543…`) in [[11 - Observability for Identity]]; the homelab's input uses the `cri` parser with `merge_log`, so check one real Kratos line in VictoriaLogs after the first deploy. Log levels per component use different spellings: Kratos accepts only `warning`, Hydra, Keto and Oathkeeper only `warn` ([[06 - Ory CLI, API and Config Cheatsheet]]).

> [!warning] Trap
> A filter that is not there yet is invisible: the log store looks clean until the first scanner or mail outage. Block 9 of the drill is a scan you can run as a scheduled LogsQL (VictoriaLogs' query language) query (`received_cookies OR message_subject OR "ory_st_"`) against VictoriaLogs to prove the filters still work after every Fluent Bit or chart upgrade.

## Incident runbooks

[[12 - Incident Response for Identity]] has the playbooks and the full list of levers. For the capstone, the runbooks are scripts, because a script can be tested before the incident and leaves a record during it. `demos/10-capstone/13-operations/ops.py` holds the four actions the drill exercises:

| Runbook | Calls, in order | Use for |
|---|---|---|
| `contain <identity>` | Export identity, Kratos sessions and Hydra consents to an evidence file; `DELETE /admin/identities/{id}/sessions`; `DELETE /admin/oauth2/auth/sessions/consent?subject=&all=true`; `DELETE /admin/oauth2/auth/sessions/login?subject=` | Stolen session, stolen laptop, leaked password that was used |
| `offboard <identity>` | `PATCH` state `inactive`; then the three revocations above | A person leaves, or must be locked out pending investigation |
| `replay <since>` | Re-applies journalled `contain` and `offboard` actions newer than a restore point | After any restore |
| `revoke-all` | The three revocations for every identity; `DELETE /admin/oauth2/tokens?client_id=` for every client | After a restore you cannot reconstruct, a database or `secrets.system` leak, or a signing-key compromise |

Three rules carry over from Module 07 and decide the order inside these scripts:

1. **Revoke all sessions first, never a password change first.** A fresh stolen Kratos session is privileged for `privileged_session_max_age` (one hour by default): Mallory can change the password without the old one, and the `revoke_active_sessions` hook then logs the real user out and keeps Mallory in ([[12 - Incident Response for Identity]], part 3). Containment is an admin revocation of **all** sessions; recovery comes after, with an admin-issued recovery code delivered through a channel Mallory does not control.
2. **Preserve, then revoke, then remove.** Export the identity and its sessions before revoking, and disable (`inactive`) instead of deleting, because deletion destroys the timestamps an investigation needs.
3. **Kratos and Hydra are separate.** Revoking Kratos sessions leaves Hydra consents and their refresh tokens alive; revoking Hydra login sessions by `subject` notifies no tool ([[05 - Capstone Sequence Diagrams]], row L3). Grafana's and Airflow's own sessions survive every Ory-side revocation unless the tool supports back-channel logout or you end them through the tool's own admin API.

**The responder's path to the admin APIs.** The admin ports are reachable only by named callers (chapter 06 NetworkPolicies). The runbook needs a path that is not open to anyone else, decided in D10: a `kubectl port-forward` to `kratos-admin` and `hydra-admin` with your own, explicitly passed kubeconfig, or an authenticating proxy in front of the admin ports (chapter 02 D5 option C), which would also give admin calls the actor they lack. Write the exact commands into the lab's `runbooks/` folder, next to `local-dns-devices.md`, and test them on a scratch cluster, never first during an incident.

## Offboarding

R10 of [[01 - Capstone Requirements and Inventory]] asks that offboarding remove access everywhere "within a known, written-down time". The sequence is in [[06 - Offboarding Done Completely]] and the capstone's options are decision D2 of [[05 - Capstone Sequence Diagrams]]. What this chapter adds:

- **Block new logins first** (`state: inactive`): the drill's offboarded Ravi got `401` for both his session and a fresh password login.
- **Journal it.** The offboarding must survive a restore (block 5 shows it does not by itself).
- **The tool sessions.** For each tool, the written-down time is the longest of: its own session lifetime (if it has no back-channel logout and you do not end its sessions through its admin API), the access-token lifetime for APIs that validate JWTs (JSON Web Tokens) locally (none in chapter 04's candidate, which uses introspection), and the delay before the runbook runs.
- **Rotate what the person knew.** Shared secrets they had access to, including any break-glass credential (D9).

## Break-glass, load, failure and recovery

The homelab has two nodes, and the lab's own `pad.md` records the consequence: a third node is "the only fix for "msi down = everything down"" (msi carries the dqlite control plane). Identity sits on top of that.

| Failure | What stops | What keeps working | Recovery |
|---|---|---|---|
| One Kratos or Hydra pod | Nothing, with chapter 06's two replicas and PodDisruptionBudget (06 D5 A) | Everything | Kubernetes reschedules |
| Kratos down entirely | New logins; forward-auth tools (every request asks `whoami`; the authorizer returns `503` if written fail-closed) | OpenID Connect (OIDC) tools on their own sessions; API calls with unexpired JWTs | Fix and roll; check the migration Job |
| Hydra down entirely | OIDC tool logins, token refresh, introspection-based APIs (`503` from chapter 04's verifier) | Kratos sessions, forward-auth tools, tool sessions already established | As above |
| PostgreSQL primary down | Both, until CloudNativePG promotes the replica (synchronous while both run, `dataDurability: preferred`) | In-flight requests may fail | Automatic failover; verify with a login |
| msi down | The control plane, and with it scheduling and Flux; whatever ran only on msi | Possibly pods already running on dell, for as long as nothing needs the control plane (not tested in this book) | Bring msi back; the dqlite backup is the cluster-level restore |
| A dirty shutdown corrupts dqlite | The cluster | Nothing | `scripts/03-graceful-shutdown.sh` exists to prevent it; the dqlite backup to recover |
| Database lost, no backup | Every identity, passkey, client and signing key | Nothing | Re-create everyone; this is why G8 is a go-live decision |
| GitHub down or your GitHub account lost | GitHub sign-in | Passkeys and passwords, if the schema has them (chapter 03 D1) | Second credential, or an admin recovery code |
| Cloudflare or the tunnel down | Public hostnames | LAN hostnames | Wait, or use the LAN |
| Mail sender down | Email codes, verification, recovery | Everything else; codes land in logs (filters) | Fix the sender; admin recovery codes meanwhile |

**Load.** Password hashing dominates the cost of a login. On this book's test laptop one bcrypt hash at cost 12 took 175 ms ([[05 - Passwords Done Right]]), so a single core handles a handful of password logins per second. For a homelab that is plenty, and it is exactly why credential stuffing is a denial-of-service problem as much as an account problem: edge rate limits on `/self-service/login` and the other self-service endpoints are part of the login, not an extra ([[01 - Threat Model - Password Authentication]]). Introspection is the other per-request cost: every API call is one Hydra admin call and one `OAuth2AccessTokenInspected` event.

**Break-glass.** R12 asks that you can reach the tools needed to repair the identity platform when it is down. The repair tools are `kubectl` (with a kubeconfig that does not depend on Ory), Flux and Git, Grafana for the dashboards, and VictoriaLogs for the logs. If Grafana and the log UI sit behind Ory (chapter 08 and chapter 09), an Ory outage hides the evidence you need to fix it. Decision D9 below lists the options; whichever you choose, the break-glass credential is stored offline, used only in an outage, rotated after every use, and its use is itself an alert.

## Seeing it: a day-2 drill

`demos/10-capstone/13-operations/` runs the capstone's runbooks against real services: PostgreSQL 18.7 in a container on port 25001, Kratos v26.2.0 (ports 25010 and 25011, without `--dev`, password login, `xchacha20-poly1305`) and Hydra v26.2.0 (ports 25020 and 25021, PKCE (Proof Key for Code Exchange) enforced, exact scopes, 15-minute access tokens), with the DSN and secrets passed as environment variables the way the Helm charts pass them. `drill.py` (Python 3 standard library) drives nine blocks and checks six facts after each step: Asha's Kratos session (`whoami`), her CLI refresh and access tokens (introspection), Ravi's identity state and his session, and the CI client's access token.

The runbooks are `ops.py`, written to be copied: every action reads `KRATOS_ADMIN` and `HYDRA_ADMIN`, writes an evidence file before revoking, and appends one line to the journal.

```python
def contain(identity, record=True):
    """Stolen session or password: preserve, then revoke everything the identity holds. Never a password change first."""
    n_sess, n_cons = preserve(identity)
    codes = end_ory_sessions(identity)
    if record:
        journal("contain", identity)
    return n_sess, n_cons, codes


def replay(since):
    """After a restore: re-apply every journalled action newer than the restore point."""
    done = []
    with open(JOURNAL) as f:
        for line in f:
            rec = json.loads(line)
            if rec["ts"] < since:
                continue
            if rec["action"] == "contain":
                end_ory_sessions(rec["identity"])
            elif rec["action"] == "offboard":
                offboard(rec["identity"], record=False)
            done.append(f'{rec["action"]} {rec["identity"][:8]}')
    return done
```

The restore in blocks 5 and 7 stops both services, drops and re-creates their databases, runs `pg_restore` from the block 2 dumps and starts the same binaries with the same secrets.

> [!warning] Toy code
> Hydra runs with `--dev` over plain HTTP; login and consent are accepted through Hydra's admin API instead of Kratos and a consent app ([[04 - Capstone API Contracts]] does the same); the drill's secrets and Postgres password are fixed strings; bcrypt cost is 4 to keep the run fast. The runbooks themselves are what you would adapt.

Run it with `demos/10-capstone/13-operations/run.sh` (it needs `kratos` and `hydra` from `demos/build-ory.sh` or `ORY_BIN`, Python 3, and Docker or Podman; Podman users set `DOCKER_HOST` to the Podman socket). Output (Kratos and Hydra built from the v26.2.0 tag, `postgres:18.7-alpine`, Python 3.13.5, rootless Podman 5.4.2, captured 2026-12-03; a second run differed only in dump sizes by a few bytes and in the random UUID key IDs of block 8):

```text
run on 2026-12-03: kratos and hydra built from the v26.2.0 tag (hydra reports v26.2.0), PostgreSQL 18.7, Python 3.13.5

== 0. Setup: migrate, start, two people, two clients
  kratos  migrations applied 338, pending 0; /health/ready 200
  hydra   migrations applied 224, pending 0; /health/ready 200
  Asha and Ravi: Kratos session tokens; Asha: homelab-cli access and refresh token; ci-deployer: access token

== 1. Baseline (columns: Kratos whoami, Hydra introspection, identity state)
                                              Asha ses  Asha RT   Asha AT   Ravi      Ravi ses  CI AT     
  before anything happens                     200       active    active    active    200       active    

== 2. Backup: pg_dump per database, plus the secrets (not printed)
  kratos.dump 95161 bytes; distinct Kratos session tokens readable in it: 2
  hydra.dump 73011 bytes; distinct Kratos session tokens readable in it: 0
  secrets file sha256 a9bc3c2b81d1 (same secrets needed for the restore)

== 3. Incident: Asha's laptop is stolen. Runbook 'contain' (preserve, then revoke everything she holds)
  evidence preserved: 1 Kratos session(s), 1 Hydra consent(s); revocation calls [204, 204, 204]

== 4. Ravi leaves. Runbook 'offboard' (state inactive first, then sessions and grants)
  calls [200, 204, 204, 204]; Ravi's password login now: HTTP 401
                                              Asha ses  Asha RT   Asha AT   Ravi      Ravi ses  CI AT     
  after contain and offboard                  401       inactive  inactive  inactive  401       active    

== 5. Disaster: both databases dropped, restored from the dumps, same versions, same secrets
                                              Asha ses  Asha RT   Asha AT   Ravi      Ravi ses  CI AT     
  after the restore                           200       active    active    active    200       active    
  Ravi's password login now: session issued

== 6. Post-restore runbook, option A: replay the journal since the backup
  re-applied from the journal: contain Asha
  re-applied from the journal: offboard Ravi
                                              Asha ses  Asha RT   Asha AT   Ravi      Ravi ses  CI AT     
  after the replay                            401       inactive  inactive  inactive  401       active    

== 7. The same restore again, post-restore runbook option B: revoke everything
  2 identities: sessions, consents and login sessions ended; 2 clients: tokens deleted
                                              Asha ses  Asha RT   Asha AT   Ravi      Ravi ses  CI AT     
  after revoke-all                            401       inactive  inactive  active    401       inactive  
  Ravi's password login now: session issued
  revoke-all does not undo the restore of Ravi's identity: runbook 'offboard' again [200, 204, 204, 204]

== 8. Planned ID-token signing-key rotation, with ory/hydra#3573
  Asha logs in to the CLI again: ID token kid 9d89e9f9..., JWKS ['9d89e9f9...', 'e22e4549...']
  new key id-2026-12 created, old key deleted: JWKS ['id-2026-12', 'e22e4549...']
  refresh of the pre-rotation grant: HTTP 200, new ID token kid 9d89e9f9..., published in JWKS: False
  runbook step 'force re-login' (revoke consents): refresh now HTTP 400 invalid_grant
  Asha logs in again: ID token kid id-2026-12, published in JWKS: True

== 9. Log audit: the drill's own logs, scanned for credentials (lines containing each pattern)
  one POST to Kratos without a CSRF token, carrying a session cookie (a scanner, a broken UI): HTTP 403
  session tokens ory_st_     kratos   0   hydra   0
  access tokens ory_at_      kratos   0   hydra   0
  refresh tokens ory_rt_     kratos   0   hydra   0
  received_cookies field     kratos   1   hydra   0
  message_subject field      kratos   0   hydra   0
  the cookie value sent      kratos   1   hydra   0
  secret values              kratos   0   hydra   0
```

### Reading the output

- **Block 0.** Kratos applied 338 migrations and Hydra 224, the same counts [[10 - Databases, Migrations and Backups]] recorded for v26.2.0, and both became ready without errors. Kratos ran without `--dev`.
- **Block 2, the backup is a set of logins.** The Kratos dump held both live session tokens (`ory_st_…`) as readable text. The secrets file is reported only by hash; a restore without the same secrets would not give back Hydra's keys.
- **Blocks 3 and 4, the runbooks.** `contain` exported Asha's one session and one consent before revoking, then made three calls, all `204`. `offboard` set Ravi `inactive` (`200`) before the same three calls; after it, his session returned `401` and so did a fresh password login. Asha's refresh and access tokens were inactive because the consent revocation ends the tokens issued from it. The CI token was untouched: neither runbook concerns machines.
- **Block 5, the restore resurrects revoked state.** After restoring the pre-incident dumps with the same secrets, every column returned to block 1: the stolen session answered `200`, the CLI's refresh and access tokens were active again, Ravi was `active` and could log in with his password. Nothing failed, nothing logged an error: a successful restore is indistinguishable from an undone incident response.
- **Block 6, replaying the journal.** The two journalled actions newer than the backup were re-applied, and the row matched block 4 exactly. This is option A of D5.
- **Block 7, revoking everything.** Every session, consent and client token ended, including the CI token, which a real deployment would then re-acquire. But Ravi's identity stayed `active` and his password worked: revoke-all ends credentials, not decisions. Ravi had to be offboarded again. Option B of D5 needs the offboarding list anyway.
- **Block 8, #3573 and its mitigation.** After a new ID-token key was created and the old one deleted, the JWKS no longer listed the old key ID (the second entry is the access-token key set). The refresh of a grant issued before the rotation succeeded with `200`, and its new ID token named the deleted key: no verifier that selects keys by `kid` can validate it. Revoking Asha's consents made the old refresh token fail with `invalid_grant`, and her next login produced an ID token naming `id-2026-12`, which the JWKS publishes. Key IDs other than `id-2026-12` are random per run.
- **Block 9, the log audit.** No token or secret value appeared in either log. One unauthenticated `POST` carrying a cookie, rejected with `403`, put the cookie's full value into one Kratos log line under `received_cookies`, at Kratos's default level. In the homelab, that line goes to VictoriaLogs unless the Fluent Bit filter removes it.
- **Stability.** Two runs printed identical output except for dump sizes (a few bytes) and the random key IDs in block 8.

## How it looks in Ory

| Operating task | Kratos and Hydra v26.2.0 provide | You add |
|---|---|---|
| Upgrades | `migrate sql up/down/status` per service; no lock; no zero-downtime migrations in open source | The drill against a copy, one migrator, a Kratos window |
| Secret rotation | Lists of secrets, first one encodes, all decode | The three-deploy procedure; re-encryption of Hydra keys with `PUT` |
| Key rotation | `POST /admin/keys/{set}`, `DELETE /admin/keys/{set}/{kid}`; refreshed tokens keep the old `kid` | Consent revocation after every rotation |
| Backup and restore | Nothing; PostgreSQL's job | CloudNativePG backups, secrets in the backup set, the post-restore runbook |
| Incident containment | Admin calls for sessions, consents, login sessions, tokens, identity state | Scripts in the right order, the journal, a responder path |
| Audit | Span events (with gaps), JSON logs without an actor | The event pipeline, the admin proxy or journal for "who" |
| Metrics | HTTP metrics on the admin port | A safe scrape path, alert rules |

## In the homelab

State of the lab repository at `f5cfc71` (2026-12-01), read-only, for the operating controls this chapter relies on:

| Control | In the lab today | Needed before Ory goes live? |
|---|---|---|
| PostgreSQL backups (`ScheduledBackup`, `ObjectStore`) | None | Chapter 01 D5 decides; without them, block 5 is not a drill but the only outcome of a disk failure |
| MicroK8s datastore backup | Nightly on msi, contains every Secret (`scripts/04-install-dqlite-backup.sh`) | Exists; note that Ory's secrets will be in it, on the same machine |
| Fluent Bit filters for `received_cookies` and `message_subject` | None (`apps/homelab/monitoring/fluent-bit.yaml` has only the `kubernetes` filter) | Yes (G6, N7) |
| Login wall for `logs.lab` and `metrics.lab` | None (`todo.md`: "Login wall for vmui") | Yes, or the filters plus restricted access |
| Alerting | None (`todo.md`: "Alerting") | Strongly advised; D8 |
| Runbooks folder | `runbooks/local-dns-devices.md` | Add the identity runbooks there |
| Key vault | Planned (`todo.md`: "Key vault, then move every secret onto it") | Chapter 06 D1 decides the secret source |

Nothing in the lab was changed by this chapter. The steps you would apply, once the decisions are made, are listed as action items: add the CloudNativePG backup manifests from [[10 - Databases, Migrations and Backups]] adapted to your bucket; add the two Fluent Bit filters; copy `ops.py` into the lab's scripts with the admin URLs of your responder path; write the runbook pages; and run a restore drill into a scratch cluster once backups exist.

## Production checklist

Collected from chapters 01 to 06 and this chapter; [[11 - Capstone Security Review and Threat Model]] and [[12 - Capstone Test Plan]] check the platform against it.

**Before the first deploy (go-live blockers)**

- [ ] HTTP-to-HTTPS redirects and HSTS (HTTP Strict Transport Security) on every login hostname (chapter 01 G1, G2).
- [ ] VictoriaLogs protected or filtered before Kratos logs land there (G6, N7).
- [ ] NetworkPolicies on the admin ports in place and tested from another namespace (G7, N4, chapter 06 step 8).
- [ ] PostgreSQL backups set up, or the decision to launch without them written down (G8, chapter 01 D5).
- [ ] Secrets supplied, never chart-generated; all seven keys present (chapter 06 validation).
- [ ] Courier at `info`, `--sqa-opt-out`, images pinned by digest (chapter 06 base).

**Before the first real user**

- [ ] Edge rate limits on Kratos's self-service endpoints, and client-IP and trace headers reset at the edge.
- [ ] `ops.py` (or your version) adapted, journal location chosen, responder path to the admin APIs tested.
- [ ] The post-restore policy chosen (D5) and written into the restore runbook.
- [ ] One restore drill completed into a scratch database or cluster.
- [ ] Break-glass access for the repair tools decided and tested (D9).

**Recurring**

- [ ] Alerts firing to somewhere you look (D8), including "event stream quiet".
- [ ] Monthly image and release check; upgrade drill before every Ory upgrade.
- [ ] Rotation calendar (D3), with Hydra key rotations paired with a forced re-login.
- [ ] A scheduled log-store query for known credential patterns.

## Failure modes

| Symptom | Likely cause |
|---|---|
| After a restore, a revoked session or token works again, or an offboarded person logs in | Expected: the restore undid them. Run the post-restore runbook before reopening traffic |
| After `revoke-all`, an offboarded person can still log in | Revocation ended credentials, not identity state; re-run offboarding from the list |
| A restored Hydra returns `500` for the JWKS | Restored without the original `secrets.system` |
| After a key rotation, CLI and tool refreshes fail at every verifier, new logins work | ory/hydra#3573: refreshed tokens name the deleted key. Revoke consents |
| During a Kratos upgrade, logins fail on some requests while pods report ready | Old pods on the new schema; scale to zero for the window next time |
| A migration Job fails once with `duplicate key` or `already exists`, then succeeds | Two migrators ran at once |
| Everyone logged out after a secret change | One-step rotation, or a chart-generated secret replaced by an upgrade |
| Session cookies searchable in VictoriaLogs | Fluent Bit filter missing or bypassed after a chart change |
| An incident found late has no events | 14-day retention, sampling below 1, or client-controlled `traceparent` |
| The runbook cannot reach the admin APIs during an incident | No responder path, or the NetworkPolicy blocks it too |
| Grafana and the log UI are unreachable while Ory is down | Repair tools behind the platform they repair; no break-glass |

## Debugging

- **Run the drill against your own configuration.** Point `drill.py` at copies of your Kratos and Hydra configuration; any runbook step that returns something other than `204` or `200` is a finding.
- **Compare the six facts before and after every operation.** The drill's table (session, refresh token, access token, identity state) is a good shape for any post-change check.
- **After a restore, check three things first:** `migrate sql status` with the running binary, the JWKS (same key IDs as before), and a credential you know was revoked after the restore point.
- **After a rotation, decode a refreshed token's header.** A `kid` missing from the JWKS is #3573.
- **Grep the log store for patterns, not for incidents.** `received_cookies`, `message_subject`, `ory_st_`, `Loaded config`: any hit is a filter that stopped working.

## When to use which runbook

| Situation | Runbook | Then |
|---|---|---|
| A session or device is stolen | `contain` | Admin recovery code to the user; check credential timestamps ([[12 - Incident Response for Identity]]) |
| Someone leaves | `offboard` | Tool sessions, tool accounts, shared secrets |
| Restore with a complete journal | `replay` | Verify a revoked credential fails |
| Restore without a trustworthy journal | `revoke-all` | Re-run offboarding for everyone on the leavers list; announce the re-login |
| Planned Hydra key rotation | Key rotation, then consent revocation for every subject | Announce the re-login |
| Kratos version upgrade | Upgrade drill, then a window | End-to-end check |
| Hydra version upgrade | Upgrade drill, then rolling | End-to-end check |
| Credentials found in logs | Restrict access, then `contain` the affected identities | Fix the filter |

## Decisions for you

Every decision below is yours. Each lists options with trade-offs and names the open items it closes. The deployment-time decisions of chapter 06 (secret source, migration style, `pg-lan`, admin-port metrics, replicas, images) are not repeated here.

### D1. How you track Ory and image updates

Closes: the cadence half of "DECIDE: images to run" ([[09 - Running Ory on Kubernetes]]); chapter 06 D6 chooses the image source.

| Option | Pros | Cons |
|---|---|---|
| A. Upgrade to every Ory release after a drill | Current features and fixes | A Kratos window per release; drill effort each time |
| B. Upgrade only for security-relevant releases, rebuild images monthly in between | Fewer windows; dependencies stay current | You own the rebuild pipeline and its testing |
| C. Pin v26.2.0 and react only to advisories | Least work | Known issues (such as #3573 and the findings in Modules 03 and 04) stay open indefinitely |

### D2. How the next Kratos upgrade is run

Closes: "PLAN: Kratos v25.4.0 -> v26.2.0 is not zero-downtime (old pods fail after the migration); needs a short maintenance window" ([[10 - Databases, Migrations and Backups]]), applied to the next version.

| Option | Pros | Cons |
|---|---|---|
| A. Maintenance window: scale Kratos to zero, migrate, start the new version | Simple; no failed logins on old pods | Login unavailable for the window |
| B. Rolling upgrade when the drill shows the old version survives the new schema | No window | Needs the drill every time; one wrong reading means failed logins |
| C. Upgrade a copy (restore into a new database), switch traffic | Rollback is "switch back" | Writes between copy and switch are lost: a restore, with block 5's consequences |

### D3. Rotation schedule

Closes: "Plan Hydra key rotation knowing refreshed tokens carry the old kid ... rotate rarely, with forced re-login" ([[10 - Hydra Configuration, Database and Deployment]]); "Hydra secret rotation has no overlap ... plan rotation windows" ([[07 - Threat Model - Machine-to-Machine Services]]).

| Option | Pros | Cons |
|---|---|---|
| A. Rotate only on compromise or staff change | No routine logouts | Rotation procedures are untested when you need them |
| B. A yearly calendar for everything, Hydra keys paired with a forced re-login | Every procedure exercised once a year | One planned re-login per year for every client |
| C. Frequent rotation for low-impact secrets (cookie secrets in three steps, client secrets with the tool's Secret), yearly for Hydra signing keys and `secrets.system` | Practice where it costs nothing; the costly rotation stays rare | More calendar entries to keep |

### D4. Backup destination and restore-drill cadence

Closes: "DECIDE where Postgres WAL and base backups go" and "restore-drill cadence" ([[10 - Databases, Migrations and Backups]]); depends on chapter 01 D5 (before or after go-live).

| Option | Pros | Cons |
|---|---|---|
| A. Cloud S3-compatible bucket, drill after setup and after every upgrade | Survives losing the house; drills follow risk | A third party holds encrypted credential-bearing backups; monthly cost |
| B. S3-compatible server on the planned 2 TB SSDs, monthly drill | Fast, local, no third party | Same building as the cluster |
| C. Both, cloud for WAL and weekly base backups, local for fast restores | Best recovery options | Two targets to run and secure |

### D5. Post-restore policy

New in this chapter; closes the "plan forced re-login after restore" part of the backup items ([[10 - Databases, Migrations and Backups]]).

| Option | Pros | Cons |
|---|---|---|
| A. Replay the runbook journal (block 6) | Exact security state; nobody else is logged out | Only as complete as the journal; manual admin actions are missing |
| B. Revoke everything, then re-run offboarding from the leavers list (block 7) | Works without a journal | Everyone logs in again, CI re-authenticates; identity state still needs the list |
| C. A, and B whenever the journal's completeness is in doubt | Precise by default, safe when unsure | You must decide "in doubt" during a stressful restore; write the criteria down now |

### D6. Identity-event pipeline and retention

Closes: "DECIDE homelab identity-event pipeline: (A) bridge or OTel Collector into VictoriaLogs, (B) trace store + bridge, (C) no tracing" and "DECIDE retention and backups for identity events" ([[11 - Observability for Identity]]); "DECIDE homelab authentication-log retention" ([[09 - India Context for Identity Systems]]).

| Option | Pros | Cons |
|---|---|---|
| A. Bridge or Collector into VictoriaLogs, 14 days as today | Smallest change | Evidence for an incident found after two weeks is gone; no backups of logs |
| B. As A, plus a separate stream with longer retention (for example 180 days) for identity events only | Long evidence trail at small volume | Another stream to size, protect and back up |
| C. No tracing; the admin proxy and the runbook journal are the records | Nothing new to run | No login success or failure events with identity IDs |

### D7. How the log store is protected

Closes: "DECIDE protecting Kratos logs in VictoriaLogs: login wall first, Fluent Bit filter ..., or both" ([[14 - Running and Debugging Kratos]]); the Fluent Bit and Oathkeeper items from [[06 - Reading Ory Logs and Errors]] and [[11 - Observability for Identity]]. Depends on chapter 08's login wall.

| Option | Pros | Cons |
|---|---|---|
| A. Filters only | Small change, tested on the lab's Fluent Bit image | Anyone on the LAN still reads every other log |
| B. Login wall only | Protects all logs | Credentials still stored; anyone with access reads them; logs are evidence that outlives the wall |
| C. Both | Credentials never stored, and access is controlled | Two changes to make before Kratos runs |

### D8. Alerting

Closes: "Homelab: add alerting (todo.md) so incidents don't start with a user report" ([[11 - Observability for Identity]]); gap G11.

| Option | Pros | Cons |
|---|---|---|
| A. Grafana's alerting on the existing VictoriaMetrics and VictoriaLogs datasources | Grafana already runs | Alerts depend on Grafana, which may sit behind Ory; check that Grafana 13.3.2 can query VictoriaLogs for alerts |
| B. A rule evaluator next to VictoriaMetrics and VictoriaLogs (VictoriaMetrics' own `vmalert` component) with a notifier | Independent of Grafana and of Ory | New components; verify against VictoriaMetrics' current documentation |
| C. An external uptime check of the login page plus a weekly manual review | Nothing to run in the cluster | Sees outages, not attacks |

> [!question] Verify against current documentation
> Whether Grafana 13.3.2's alerting can evaluate LogsQL queries through the VictoriaLogs datasource plugin, and which `vmalert` version matches the lab's VictoriaMetrics v1.157.0 and VictoriaLogs v1.54.0, were not checked in this book.

### D9. Break-glass access

Closes: R12 of [[01 - Capstone Requirements and Inventory]]; "break-glass local admin per tool" ([[12 - Self-Hosted Platform SSO]]); chapter 01 D6 option C; "Create a lower-privilege daily kubeconfig; keep system:masters one as break-glass" ([[12 - Threat Model - Privileged and Admin Users]]).

| Option | Pros | Cons |
|---|---|---|
| A. Keep each tool's local admin (Grafana, Airflow) as break-glass, credentials offline | Tools usable when Ory is down | Local passwords on internet-reachable login pages unless those pages are hidden |
| B. No tool break-glass; `kubectl` (a `system:masters` kubeconfig offline, a lower-privilege one daily) is the only repair path | Smallest surface | Dashboards and logs unreachable during an Ory outage, unless you port-forward to them |
| C. B, plus repair tools (Grafana, logs) reachable without Ory only from the LAN or by port-forward | Evidence available during an outage, not on the internet | Two access modes per tool to configure and test |

### D10. The responder's path to the admin APIs

Closes: the "responder's path" item of [[12 - Incident Response for Identity]]; depends on chapter 02 D5.

| Option | Pros | Cons |
|---|---|---|
| A. `kubectl port-forward` with your own kubeconfig | Nothing new; NetworkPolicies unchanged (port-forward does not pass them) | Admin calls carry no actor; whoever has the kubeconfig has the admin APIs |
| B. An authenticating proxy in front of the admin ports (chapter 02 D5 C) | Every admin call has an actor in a log | A component that must work during an incident |
| C. Runbooks run as a Kubernetes Job from Git, allowed by NetworkPolicy | Every action reviewed and recorded in Git | Slow in an emergency; still needs A or B as a fallback |

> [!question] Verify against current documentation
> Option A assumes that traffic from `kubectl port-forward` reaches the pod without being subject to NetworkPolicy ingress rules, as port-forwarding enters through the kubelet. Check this against your network plugin's (CNI) documentation (Calico in MicroK8s) before relying on it.

### Summary list

- [ ] D1: update tracking (A every release, B security releases plus monthly rebuilds, C pin and react).
- [ ] D2: next Kratos upgrade (A window, B rolling when proven, C upgrade a copy).
- [ ] D3: rotation schedule (A on event only, B yearly with forced re-login, C frequent low-impact plus yearly high-impact).
- [ ] D4: backups (A cloud, B local SSDs, C both) and drill cadence.
- [ ] D5: post-restore policy (A journal replay, B revoke everything, C both by criteria).
- [ ] D6: identity events (A 14 days, B separate long stream, C no tracing).
- [ ] D7: log protection (A filters, B login wall, C both).
- [ ] D8: alerting (A Grafana, B vmalert, C external check).
- [ ] D9: break-glass (A tool local admins, B kubectl only, C kubectl plus LAN-only repair tools).
- [ ] D10: responder path (A port-forward, B authenticating proxy, C Jobs from Git).

## Key takeaways

- Day 2 for identity is a calendar of recurring work plus a set of tested runbooks; the runbooks are scripts so they can be drilled before an incident and leave a record during one.
- A restore of the Kratos and Hydra databases resurrected a stolen session, revoked CLI tokens and an offboarded person, without any error. A post-restore policy (journal replay, or revoke everything plus re-offboarding) is part of the backup design.
- Revoking every credential does not undo identity state: the offboarded person was `active` again after `revoke-all`.
- On v26.2.0, a Hydra signing-key rotation leaves refreshed tokens naming the deleted key (ory/hydra#3573); pair every rotation with a consent revocation and a re-login.
- Kratos upgrades need a window until a drill proves otherwise; Hydra rolled from v25.4.0 to v26.2.0. One migrator, always.
- A backup is a credential store, and the lab's nightly datastore backup will contain Ory's secrets on the same machine.
- Filter `received_cookies` and `message_subject` before Kratos logs anything; one scanner request put a cookie value into the log in the drill.
- Containment is revoking all sessions and grants first, never a password change; Kratos and Hydra must both be revoked, and tool sessions need their own step.

## Common misconceptions

- **"A successful restore means we are back to normal."** Block 5: a successful restore silently undid an incident response and an offboarding.
- **"Revoking everything after a restore is the safe default."** It ends credentials, not decisions; the offboarded person logged in again.
- **"Key rotation is routine hygiene with no user impact."** On v26.2.0 every refresh chain breaks for verifiers that select by `kid` until people log in again.
- **"Readiness probes tell us the upgrade worked."** Old Kratos pods reported ready while every login on them failed.
- **"Our logs don't contain secrets; we never log them."** Kratos logged a cookie value at its default level after one unauthenticated request.
- **"Replication is our backup."** A replica copies a bad migration or a dropped database within milliseconds.
- **"Break-glass is for big companies."** If Grafana and the logs sit behind Ory, an Ory outage hides the evidence needed to fix Ory.

## Self-check questions

1. In block 5, which four revoked or offboarded things came back, and why did nothing report an error?
2. Why did `revoke-all` in block 7 leave Ravi able to log in, and what must follow it?
3. What exactly is wrong with the ID token from the refresh in block 8, and why does revoking consents fix it?
4. Why must containment revoke all sessions instead of starting with a password change?
5. Which two Kratos log fields need a Fluent Bit filter, and what puts credentials into each?
6. Why does the next Kratos upgrade probably need a maintenance window, and what evidence would let you skip it?
7. What does the lab's nightly datastore backup contain that matters once Ory runs, and what does it not contain?

> [!success]- Answers
> 1. Asha's stolen Kratos session, her CLI refresh token and access token, and Ravi's active identity with a working password. The restore was a correct copy of the database at the backup time; nothing about it is an error, so only a post-restore runbook can re-apply what happened after.
> 2. `revoke-all` ends sessions, consents and tokens, but the restore set Ravi's identity `state` back to `active` and kept his password credential. Offboarding (state `inactive`, then the revocations) must be re-run from the leavers list.
> 3. Its header names the key ID of the deleted key, although it is signed with the new key, because Hydra reuses the key ID stored in the grant's session (ory/hydra#3573). Revoking consents ends the grant, so the next login creates a new session that stores the new key ID.
> 4. A fresh stolen session can change the password without the old one, and the `revoke_active_sessions` hook then keeps the session that made the change (Mallory's) and logs the real user out. Admin revocation of every session removes Mallory first.
> 5. `received_cookies` (Kratos's CSRF failure handler logs the request's cookies, including session cookies) and `message_subject` (the courier logs one-time codes when mail delivery fails, and at `trace` always).
> 6. Kratos v26.2.0's migration made old pods fail every login; nothing guarantees the next release is different, and zero-downtime migrations are an Enterprise License feature. A drill against a copy of production showing the old version keeps logging people in on the new schema would justify a rolling upgrade.
> 7. Every Kubernetes Secret, so `kratos-secrets` and `hydra-secrets` with `secrets.system` and the DSNs, kept on msi itself. It does not contain the Ory databases, so it is neither an identity backup nor an off-site secret backup.

## Exercises

1. Add a `remove-factors <identity>` action to `ops.py` that deletes TOTP (authenticator-app codes) and WebAuthn (passkey) credentials after the revocations, journal it, and extend the drill to show that a restore brings the factors back and the replay removes them again.
2. Make `replay` refuse to run if the journal's first entry is newer than the restore point (a sign of a truncated journal), and test it.
3. Change block 8 to rotate the access-token key set with a client whose `access_token_strategy` is `jwt`, and check whether the refreshed access token shows the same problem.
4. Write the LogsQL query that block 9 implies and the alert rule that fires on any match; decide where it runs (D8).
5. Write the runbook page for the Kratos upgrade window in the lab's `runbooks/` style, including the Git change that scales Kratos to zero and the commands that verify the login afterwards.
6. Time `pg_restore` on a copy of your real databases once backups exist, and write the result into the restore runbook as your recovery time.

## What changed in your mental model?

Before: operating an identity platform means keeping pods running and taking backups. After: every operating action has a security meaning. A restore rewinds security decisions, a key rotation can end every refresh chain, an upgrade can break logins while probes stay green, and a log store fills with credentials unless filters exist first. The capstone runs these as tested scripts with a journal, so the same actions can be drilled, recorded and replayed.

## Can you explain this to a teammate?

A teammate says: "We have nightly backups now, so a disk failure is just a restore." Using blocks 5 to 7 of the drill, explain in two minutes what the restore brings back, why `revoke-all` is not enough on its own, and what the restore runbook must contain.

## Red-team this design

> The homelab identity platform is "operated" like this: CloudNativePG takes nightly backups to a bucket, and a restore is a documented `kubectl apply` of a recovery cluster. Hydra's signing keys are rotated automatically every month by a CronJob. Kratos is upgraded by bumping the image tag; Flux runs the migration and rolls the pods. Incident response is "reset the user's password and tell them". Logs go to VictoriaLogs with the chart defaults. Grafana is the only place alerts and dashboards live, and it uses Ory for login.

What can go wrong?

> [!success]- Discussion
> - **Restore without a post-restore runbook:** revoked sessions, tokens and offboarded people come back silently (block 5).
> - **Monthly automatic Hydra key rotation on v26.2.0:** every month, every refresh chain produces tokens naming a deleted key (block 8), so the CLI and any tool with ID-token validation break until people log in again; nobody planned the re-login.
> - **Image bump for Kratos:** if the next release changes the schema like v26.2.0 did, old pods fail every login during the rollout while reporting ready.
> - **Password reset as incident response:** a stolen session survives a password change, and the `revoke_active_sessions` hook may keep the attacker's session and end the user's.
> - **Chart-default logging:** the courier at `trace` logs codes; CSRF failures log cookies; no filters.
> - **Grafana behind Ory as the only alerting and dashboard tool:** an Ory outage hides both the alert and the evidence.
> - **Better design:** a journal and a post-restore policy, Hydra key rotation rare and paired with consent revocation, an upgrade drill and a Kratos window, containment by revoking all sessions and grants, Fluent Bit filters and courier at `info`, alerting independent of Ory, and a break-glass path.

## Common interview and system-design question

*"You run your own identity provider. Walk me through backups, restores and incident response."* A strong answer treats the identity database as a credential store (encrypted backups, secrets backed up separately but alongside, restricted access) and explains that a restore rewinds security decisions, so every restore is followed by re-applying revocations and deprovisioning from an audit trail, or by revoking all sessions and tokens and re-running deprovisioning. It describes containment as revoking all sessions and grants first, in both the session service and the OAuth server, then resetting credentials through a trusted channel, and it names the gaps: application sessions created by SSO, self-contained tokens until expiry, and missing audit events. Strong candidates mention schema migrations that break rolling upgrades, key rotation side effects on refresh tokens, credentials leaking into logs, testing runbooks with drills, and a break-glass path that does not depend on the identity provider.

## What to build next

Run the drill, then do exercises 1 and 2 so the journal covers every runbook action. Once backups exist in the homelab, run one restore drill into a scratch cluster and record the time and the post-restore steps. If you are building the optional B2B extension, [[14 - Extending to Multi-Tenant B2B]] adds tenants, Polis and Keto on top of this operating model.

**Next:** [[14 - Extending to Multi-Tenant B2B]]
