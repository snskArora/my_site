#iam-ory #ory-stack #hydra

# Hydra configuration, database and deployment

> [!abstract] What you will learn
> - How Hydra v26.2.0 reads its configuration (files, environment variables, `--dev`) and which settings production cannot do without.
> - What lives in Hydra's database, how migrations work, and what happens if you start Hydra before migrating, captured against Postgres 18.7.
> - Why every Hydra replica must share one database and one `secrets.system`, and the quiet failure when one replica has a different secret.
> - How to run Hydra on Kubernetes with the official Helm chart `ory/hydra` 0.65.0: what it renders, how it wires secrets, migrations and probes, and the chart default that can break an upgrade.
> - Which health, version and metrics endpoints exist, and what each one really checks.
> - Housekeeping with `hydra janitor`.

## The problem

The earlier chapters ran Hydra on a laptop with `dsn: memory` or a SQLite file, some of them with `--dev`. Production changes four things at once: the database becomes persistent and shared, secrets have to survive restarts and upgrades, several replicas run behind a load balancer, and something (usually Kubernetes and Helm) starts and upgrades Hydra without a human watching. Each of these has a failure mode that looks like an OAuth bug from the outside: 500s on the token endpoint, tokens that some requests accept and others reject, everybody logged out after a deploy. This chapter runs each one for real.

## How Hydra reads configuration

**Sources.** `hydra serve` reads one or more files given with `-c` ("Values are loaded in the order provided, meaning that the last config file overwrites values from the previous config file", from the `--config` flag help) and environment variables named after the key path in capitals with `_` for `.` (`urls.self.issuer` becomes `URLS_SELF_ISSUER`; the mapping is in `oryx/configx/koanf_env.go`). An environment variable wins over the file, as step 5 of the demo shows. List values such as `secrets.system` can be given in an environment variable either as JSON or as comma-separated values (`castx.ToStringSliceE` parses CSV, `oryx/castx`). The schema of every key, with descriptions and defaults, is `spec/config.json` in the source; when this book quotes a default, it comes from there.

**`--dev`.** Development mode disables safety checks. Without it, Hydra refuses to start unless `urls.self.issuer` is set and uses `https` (`Validate` in `driver/config/helper.go`); step 9 shows the error. Hydra itself can serve TLS (`serve.tls` for both listeners, or `serve.public.tls` and `serve.admin.tls`, each needing `enabled: true` next to `cert` and `key`), or serve plain HTTP behind a proxy that terminates TLS while the issuer stays `https`. `serve.tls.allow_termination_from` (a list of CIDR ranges whose `X-Forwarded-Proto` header Hydra trusts, from `oryx/configx/tls.schema.json`) is consulted only when Hydra's own TLS is enabled (`tlsx.EnforceTLSRequests` in `cmd/server/handler.go`), and that listener then accepts only TLS, so in v26.2.0 the setting has no practical effect ([[08 - Session Loss After Deployment and Other Production Surprises]] captures it). Never run `--dev` in production: it also turns off the `Secure` attribute on Hydra's cookies ([[03 - Cookies in Depth]]).

**The settings production cannot do without.**

| Key (environment variable) | Why |
|---|---|
| `dsn` (`DSN`) | The database. `memory` loses everything on restart |
| `secrets.system` (`SECRETS_SYSTEM`) | Encrypts keys and sessions, signs opaque tokens ([[07 - Hydra JWKS and Key Rotation]]). At least 16 characters; must be identical on every replica and stable across deploys |
| `secrets.cookie` (`SECRETS_COOKIE`) | Hydra's cookies; defaults to `secrets.system` |
| `urls.self.issuer` (`URLS_SELF_ISSUER`) | The `iss` of every token and the base of discovery. Must be the public `https` URL clients use |
| `urls.login`, `urls.consent`, `urls.logout` | Your UI ([[09 - Hydra and Kratos Together]]) |
| `serve.public` and `serve.admin` (ports 4444 and 4445 by default) | Two listeners. The admin API has no authentication of its own, so it must only be reachable from your UI, Kratos and operators |
| `serve.cookies.same_site_mode`, `serve.cookies.domain` | Hydra's cookie scope ([[03 - Cookies in Depth]]) |
| `ttl.*` | Token and session lifetimes; schema defaults `access_token` 1h, `id_token` 1h, `refresh_token` 720h, `auth_code` 10m, `login_consent_request` 30m, `authentication_session` 720h |
| `log.leak_sensitive_values` | Default `false`; keep it, or tokens and cookies end up in logs |
| `oauth2.expose_internal_errors` | Default `false`; turning it on shares debug details "with your OAuth 2.0 clients" (schema description) |

> [!danger] The admin API is a master key
> Anyone who can reach port 4445 can create clients, accept login challenges for any subject, read private signing keys and introspect every token. Hydra v26.2.0 has no authentication on it. Keep it on a cluster-internal Service with a NetworkPolicy, and never put it behind the same ingress as the public API.

## What lives in the database

Hydra stores everything that must survive a restart or be shared between replicas: clients, JSON Web Keys (encrypted), login and consent flows, login sessions, consent grants, access-token, refresh-token, authorization-code and PKCE records, OpenID Connect sessions, logout requests, device codes, the `jti` blacklist used against `private_key_jwt` replay, and trusted issuers for the JWT bearer grant. The demo lists the 14 `hydra_*` tables of v26.2.0.

Supported databases are PostgreSQL, MySQL and CockroachDB, plus SQLite when Hydra is built with the `sqlite` tag (as this book's demo binaries are), and `memory`. Connection-pool settings go into the DSN query string: `max_conns`, `max_idle_conns`, `max_conn_lifetime` and `max_conn_idle_time` are parsed and removed by `oryx/sqlcon` before the DSN reaches the driver. For PostgreSQL, Ory's DSN help text says `sslmode` defaults to `require` (`oryx/sqlcon/message.go`); use `verify-full` with a CA when the database is across a network.

**Migrations.** The schema is created and upgraded by `hydra migrate sql up -e --yes` (`-e` reads `DSN` from the environment). `hydra migrate sql status` lists every migration and whether it is applied. Migrations must run before the new version serves traffic, once per upgrade, and the command's own help warns: "Before running this command, create a backup of your database." Zero-downtime migrations are an Ory Enterprise License feature ([[03 - Ory Network vs Self-Hosted vs Enterprise License]]); with open source, plan upgrades so the old and new versions are not both writing during the migration.

## Seeing it: Hydra against Postgres 18.7

The demo in `demos/04-ory/02-10-config-deploy/` starts PostgreSQL 18.7 in a container (pinned by digest, the same major and minor version the homelab's CloudNativePG cluster runs) and drives Hydra v26.2.0 through ten steps. The database password and the two system secrets are generated with `openssl rand` on each run. `run.sh` uses the `docker` command; with rootless Podman, set `DOCKER_HOST=unix:///run/user/$(id -u)/podman/podman.sock` first.

`hydra.yml`, shared by every instance (ports and secrets come from environment variables):

```yaml
serve:
  public: {host: 127.0.0.1, port: 21340}
  admin: {host: 127.0.0.1, port: 21341}
urls:
  self: {issuer: http://127.0.0.1:21340/}
  login: http://127.0.0.1:21349/login
  consent: http://127.0.0.1:21349/consent
log:
  level: warn
  format: json
```

The core of `run.sh`, condensed (the full script runs the container through `${CONTAINER_ENGINE:-docker}`, waits for each process to become ready, cleans up on exit and prints the results shown below):

```bash
PG_IMAGE=docker.io/library/postgres:18.7-alpine@sha256:68e33adb18d9962952f00d5e3b8644305e10e375f98dd652bf6ee6a1836314ba
docker run -d --name u13-hydra-pg -p 127.0.0.1:21345:5432 -e POSTGRES_USER=hydra \
  -e POSTGRES_PASSWORD="$PGPASS" -e POSTGRES_DB=hydra $PG_IMAGE
export DSN="postgres://hydra:$PGPASS@127.0.0.1:21345/hydra?sslmode=disable&max_conns=20&max_idle_conns=4"

start() { # name public-port admin-port secrets [extra env...]
  local name=$1 pub=$2 adm=$3 sec=$4; shift 4
  env SERVE_PUBLIC_PORT=$pub SERVE_ADMIN_PORT=$adm SECRETS_SYSTEM="$sec" "$@" \
    $HYDRA serve all --dev --sqa-opt-out -c hydra.yml > "hydra-$name.log" 2>&1 &
}
$HYDRA migrate sql status -e --format json          # step 1
start nomigrate 21340 21341 "$SECRET_A"              # step 2
$HYDRA migrate sql up -e --yes                       # step 3
start A 21340 21341 "$SECRET_A" URLS_SELF_ISSUER=https://auth.example.com/   # steps 4 and 5
start B 21342 21343 "$SECRET_A"
start C 21346 21347 "$SECRET_B"                      # step 6
start D 21346 21347 "$SECRET_B,$SECRET_A"            # step 7
```

`sslmode=disable` is acceptable only because the database listens on `127.0.0.1` inside the demo.

Output (Hydra v26.2.0, PostgreSQL 18.7 in rootless Podman 5.4.2, captured 2026-11-29; a second run differed only in tokens, key IDs, client IDs, timestamps and the metrics sample count):

```text
hydra: v26.2.0; postgres: postgres (PostgreSQL) 18.7

== 1. Migration status of an empty database
  224 migrations: Pending=224

== 2. hydra serve all against the unmigrated database
  not ready after 10 s
  process alive: no; last line of its output: Unable to locate the table

== 3. hydra migrate sql up -e --yes
  exit code 0
  224 migrations: Applied=224
  tables: 16
  hydra_client hydra_jwk hydra_oauth2_access hydra_oauth2_authentication_session hydra_oauth2_code hydra_oauth2_device_auth_codes hydra_oauth2_flow 
  hydra_oauth2_jti_blacklist hydra_oauth2_logout_request hydra_oauth2_obfuscated_authentication_session hydra_oauth2_oidc hydra_oauth2_pkce 
  hydra_oauth2_refresh hydra_oauth2_trusted_jwt_bearer_issuer

== 4. Two instances, one database, same secrets.system
  client created at A; B lists it: True
  token from A: ory_at_WwNeS...  introspected at B: active=True client_id=dc357d3f...
  JWKS kids at A: ['3f60f115', '8a956bc6']  at B: ['3f60f115', '8a956bc6']

== 5. Environment variables override the file (issuer)
  hydra.yml urls.self.issuer: http://127.0.0.1:21340/
  A (URLS_SELF_ISSUER=https://auth.example.com/): https://auth.example.com/
  B (no override):                                http://127.0.0.1:21340/

== 6. Instance C with a different secrets.system
  client_credentials at C: token ory_at_p3d33...  introspected at A: active=False
  A's token introspected at C: active=False 
  JWKS at C: HTTP 500

== 7. Instance D with SECRETS_SYSTEM="<B>,<A>" (new first, old kept)
  client_credentials at D: HTTP 200
  A's token introspected at D: active=True
  JWKS at D: HTTP 200

== 8. Health, readiness, version and metrics endpoints (instance A)
  21340/health/alive             200 {"status":"ok"}
  21340/health/ready             200 {"status":"ok"}
  21341/health/ready             200 {"status":"ok"}
  21341/admin/health/ready       200 {"status":"ok"}
  21341/admin/version            200 {"version":"v26.2.0"}
  /admin/metrics/prometheus: 395 samples, e.g. http_requests_total{app="hydra",buildTime="undefined",code="200",endpoint="/.well-known/jw

== 9. Without --dev, with an http issuer
  /health/ready: 000  process alive: no
  log: error Scheme from configuration key `urls.self.issuer` must be `https` when `dev` is `false`. Got scheme in value `http://127.0.0.1:21340/` is `http`. To find out mor

== 10. hydra janitor
  time=2026-11-29T15:31:54+05:30 level=info msg=No tracer configured - skipping tracing setup audience=application service_name=Ory Hydra service_version=v26.2.0
  Successfully completed Janitor run on access tokens
  Successfully completed Janitor run on refresh tokens
  Successfully completed Janitor run on login-consent requests
```

### Reading the output

**Steps 1 to 3, migrations.** An empty database has 224 pending migrations in v26.2.0. Starting `hydra serve all` against it did not hang or wait: the process exited at once with `Unable to locate the table` (after a warning "Unable to determine network, retrying.", from `InitNetwork` in `driver/registry_sql.go`). In Kubernetes this shows up as a pod in `CrashLoopBackOff`; read the last log line before anything else. After `migrate sql up`, all 224 were applied and the database held 16 tables (14 `hydra_*` tables plus migration bookkeeping).

**Step 4, replicas share everything through the database.** A client created at instance A was visible at B, a token issued by A was active at B's introspection endpoint, and both published the same JWKS. Hydra keeps no per-instance state that matters, so horizontal scaling is just more replicas pointing at the same database with the same secrets. Sticky sessions are not needed.

**Step 5, environment beats file.** Instance A's discovery document showed the issuer from `URLS_SELF_ISSUER`, not from `hydra.yml`. This is how the Helm chart below passes the issuer, the DSN and the secrets.

**Step 6, one replica with the wrong secret.** Instance C shared the database but had a different `secrets.system`. Its JWKS endpoint returned 500 (it cannot decrypt the stored keys), but `client_credentials` at C **succeeded**: opaque access tokens are HMAC-signed with the system secret and need no stored key. That token was `active=False` at A, and A's token was inactive at C. Behind a load balancer, this is the worst kind of failure: some token requests succeed, and the tokens they return fail at random on later requests, depending on which replica answers. Kubernetes keeps C in rotation because its health endpoints do not check secrets. It happens when one Deployment revision reads a different Secret version, or when two releases each generate their own secret.

**Step 7, rotation through the environment.** `SECRETS_SYSTEM="<B>,<A>"` (comma-separated, new secret first) made instance D issue tokens, serve the JWKS, and accept A's tokens. This is the format the Helm chart writes when `hydra.config.secrets.system` lists several values (it joins them as `"new","old"`, which the CSV parser accepts). The full rotation procedure, including re-encrypting keys, is in [[07 - Hydra JWKS and Key Rotation]].

**Step 8, health endpoints.** Both listeners answer `/health/alive` and `/health/ready` with `{"status":"ok"}`; the admin listener also serves them under `/admin/health/…`, plus `/admin/version` and Prometheus metrics at `/admin/metrics/prometheus` (the chart's `service.admin.metricsPath`). `/health/ready` pings the database and checks that no migration is pending (the `database` and `migrations` ready checkers in `HealthHandler`, `driver/registry_sql.go`); `/health/alive` only says the process is up. Neither endpoint notices a wrong secret (step 6), an expired TLS certificate at your proxy, or a broken login UI, so add an end-to-end probe that runs a `client_credentials` grant and a JWKS fetch against the public URL ([[11 - Observability for Identity]]).

**Step 9, production mode.** Without `--dev`, Hydra exited at start-up because the issuer used `http`. Good: it is impossible to run production mode with a non-HTTPS issuer by accident.

**Step 10, janitor.** Hydra never deletes expired tokens, flows or requests on its own; the tables grow forever. `hydra janitor` deletes rows that are expired (or, with `--keep-if-younger`, older than a duration) in batches (`--batch-size`, default 100, and `--limit`, default 10000, from its help text). Run it on a schedule; the chart can render a CronJob for it.

## Deploying with the Helm chart `ory/hydra` 0.65.0

Ory publishes Helm charts at `https://k8s.ory.sh/helm/charts`; chart version 0.65.0 has `appVersion: v26.2.0` (`Chart.yaml`). The values below are a production-shaped starting point. The secrets are not in the file: `secret.enabled: false` with `secret.nameOverride` tells the chart to use an existing Kubernetes Secret with the keys `dsn`, `secretsSystem` and `secretsCookie`.

`helm/values.yaml`:

```yaml
replicaCount: 2
secret:
  enabled: false            # the chart must not generate secrets.system
  nameOverride: hydra-secrets   # existing Secret with keys dsn, secretsSystem, secretsCookie
hydra:
  config:
    serve:
      public: {port: 4444}
      admin: {port: 4445}
      cookies:
        same_site_mode: Lax
    urls:
      self:
        issuer: https://auth.example.com/
      login: https://auth.example.com/ui/login
      consent: https://auth.example.com/ui/consent
      logout: https://auth.example.com/ui/logout
      identity_provider:
        url: http://kratos-admin.identity.svc.cluster.local
    ttl:
      access_token: 15m
  automigration:
    enabled: true
    type: job
maester:
  enabled: false
pdb:
  enabled: true
  spec:
    minAvailable: 1
    maxUnavailable: ""
deployment:
  resources:
    requests: {cpu: 50m, memory: 64Mi}
    limits: {memory: 256Mi}
janitor:
  enabled: true
  cleanupTokens: true
  cleanupRequests: true
```

`helm/helm.sh` pulls the chart into a private Helm home (it does not touch your Helm configuration), renders it with `helm template`, decodes every object strictly into the Kubernetes Go types from `k8s.io/client-go` v0.35.0 (unknown or mistyped fields fail; a small Go program in `helm/validate/`), prints the parts that matter, and renders the chart's defaults twice. No cluster is involved. Output (helm v4.2.3, captured 2026-11-29; a second run was identical apart from the two random hashes in section 4):

```text
chart hydra-0.65.0.tgz sha256 1e6010e009f4ac85..., v4.2.3+g43e8b7f

== 1. Objects rendered from values.yaml
  PodDisruptionBudget  hydra                          
  ServiceAccount       hydra                          
  ConfigMap            hydra                          
  Service              hydra-admin                    
  Service              hydra-public                   
  Deployment           hydra                          
  CronJob              hydra-janitor                  
  ServiceAccount       hydra-cronjob-janitor          hook: pre-install, pre-upgrade
  ServiceAccount       hydra-job                      hook: pre-install, pre-upgrade
  ConfigMap            hydra-migrate                  hook: pre-install, pre-upgrade
  Pod                  hydra-test-connection          hook: test-success
  Job                  hydra-automigrate              hook: pre-install, pre-upgrade

== 2. Strict decode into client-go v0.35.0 types (unknown or mistyped fields fail)
  OK    policy/v1/PodDisruptionBudget hydra
  OK    v1/ServiceAccount hydra
  OK    v1/ConfigMap hydra
  OK    v1/Service hydra-admin
  OK    v1/Service hydra-public
  OK    apps/v1/Deployment hydra
  OK    batch/v1/CronJob hydra-janitor
  OK    v1/ServiceAccount hydra-cronjob-janitor
  OK    v1/ServiceAccount hydra-job
  OK    v1/ConfigMap hydra-migrate
  OK    v1/Pod hydra-test-connection
  OK    batch/v1/Job hydra-automigrate

== 3. What the Deployment, migration Job and ConfigMap contain
  ConfigMap hydra hydra.yaml mentions secrets: false, dsn: false
  Deployment hydra: replicas=2 args=[serve all --config /etc/config/hydra.yaml]
    env URLS_SELF_ISSUER <- https://auth.example.com/
    env DSN              <- Secret hydra-secrets key dsn
    env SECRETS_SYSTEM   <- Secret hydra-secrets key secretsSystem
    env SECRETS_COOKIE   <- Secret hydra-secrets key secretsCookie
    liveness  probe: none
    readiness probe GET /health/alive port 4445
    startup   probe GET /health/ready port 4445
    securityContext: runAsNonRoot=true readOnlyRootFilesystem=true
  ConfigMap hydra-migrate hydra.yaml mentions secrets: false, dsn: false
  Job hydra-automigrate: command=[hydra] args=[migrate sql -e --yes --config /etc/config/hydra.yaml]

== 4. Chart defaults (no values file): the generated Secret, rendered twice
  render 1: secretsSystem sha256=421e9408e9af7a4b3c4da8082c75a7ca5d88ab01db2d4de0671bb8a8f799bffa... (32 chars) hook="pre-install, pre-upgrade" delete-policy="before-hook-creation"
  render 2: secretsSystem sha256=a294f6a54a9fad8f5be80289e8faabbc663a00ed63992fe2f3008c0120a24e24... (32 chars) hook="pre-install, pre-upgrade" delete-policy="before-hook-creation"
```

> [!info] What "validated" means here
> `kubectl apply --dry-run=client` still contacts an API server for discovery, and no lab cluster was available for this chapter, so the manifests were checked by strict decoding into the official Go types instead. That catches unknown fields and wrong types, but not admission policies or CRDs. Re-validate against the [[Lab 00 - Environment Setup]] k3d cluster before you rely on these values.

### Reading the render

**What runs.** Two replicas of `hydra serve all` (public and admin in one process), Services for each port, a PodDisruptionBudget, the janitor CronJob, and, as Helm hooks that run before install and before every upgrade, a migration Job (`migrate sql -e --yes`; the `sql` command without `up` is deprecated but runs the up migrations, `NewMigrateSQLCmd` in `cmd/migrate_sql.go`). Because the Job is a `pre-upgrade` hook, Helm runs migrations before rolling out new pods. The old pods keep serving during the migration, which is the reason to read every release's upgrade notes before bumping the image tag.

**Secrets stay out of the ConfigMap.** The chart writes your `hydra.config` into the `hydra` ConfigMap but omits `dsn` and `secrets` (`hydra.configmap` helper), and the Deployment reads `DSN`, `SECRETS_SYSTEM` and `SECRETS_COOKIE` from the Secret. The issuer becomes `URLS_SELF_ISSUER`, which is why step 5 of the demo matters.

**Probes.** There is no liveness probe by default; readiness uses `/health/alive` and startup uses `/health/ready`, both on the admin port with a `Host: 127.0.0.1` header (`templates/deployment.yaml`). Readiness on `/health/alive` means a pod that loses its database stays in the Service. Consider `deployment.customReadinessProbe` with `/health/ready`.

**Hardening defaults.** The pod runs as user 65534 with a read-only root filesystem, all capabilities dropped and a `RuntimeDefault` seccomp profile (chart `values.yaml`).

**The default that breaks upgrades.** Without your own secret, the chart generates `secretsSystem` and `secretsCookie` with `randAlphaNum 32` (`templates/secrets.yaml`): section 4 shows two renders producing two different secrets. The Secret is itself a `pre-install, pre-upgrade` hook with delete policy `before-hook-creation` and `helm.sh/resource-policy: keep`. A generated secret that changes when the Secret is recreated would make every stored key and session unreadable, exactly step 6 of [[07 - Hydra JWKS and Key Rotation]]. Whether Helm re-creates this hook Secret on a given upgrade depends on Helm's hook handling and was not tested against a live cluster here. Do not find out in production: always provide `secrets.system` yourself (as an existing Secret, as above) and back it up with the database.

> [!question] Verify against current documentation
> Hook and resource-policy behaviour can differ between Helm versions and between Helm and Flux's helm-controller. If you must use chart-generated secrets, test `helm upgrade` twice on a scratch cluster and compare the Secret before and after.

**Things deliberately switched off.** `maester.enabled: false` drops `hydra-maester`, a controller that manages OAuth 2.0 clients from `OAuth2Client` custom resources (enabled by default; it adds a cluster-wide Role). It is useful for GitOps-managed clients, but it holds admin-API access, so enable it only when you want clients in Git. Ingresses are off by default; expose only the public Service.

## How it looks in Ory

- **Commands.** `hydra serve all | public | admin` (separate processes for public and admin are possible, which lets you run them with different network exposure), `hydra migrate sql up | down | status`, `hydra janitor`, `hydra version`. Each has `--help` with the authoritative flags for v26.2.0.
- **Configuration reference.** `spec/config.json` at the tag. Ory's documentation website is unversioned and describes Ory Network, so it may list keys that v26.2.0 does not have.
- **Enterprise-only.** Ory documents zero-downtime migrations and the JWK cache (`db.jwk_cache`, [JSON Web Keys](https://www.ory.com/docs/hydra/jwks), read 2026-11-29) as Enterprise License features. The chart also carries a disabled `oel-postgresql-ttl` job running `migrate postgresql-addons`; the `oel-` prefix and the fact that v26.2.0's CLI has no such command mark it as an Enterprise License job. None is needed for the open-source path shown here.
- **Images.** `oryd/hydra:v26.2.0` is the chart default (`image.tag`).

## In the homelab

The capstone deploys Hydra with Flux into the homelab ([[06 - Deploying Kratos and Hydra with Flux]]). What this chapter fixes for that design:

- **Database.** The homelab already runs CloudNativePG with PostgreSQL 18.7 (`apps/homelab/postgres/cluster.yaml`), the version tested here. A dedicated database and role for Hydra on that cluster, with `sslmode=verify-full` against the cluster's CA, fits the existing pattern.
- **Secrets.** Homelab apps read existing Secrets created outside Git (Grafana's `existingSecret: grafana-admin`, `secretKeyRef` in GoatCounter and cloudflared), and `todo.md` lists "Key vault, then move every secret onto it." Use `secret.enabled: false` with an existing Secret now; where that Secret comes from (manual, SOPS, a key vault operator) is a decision for you, and the system secret must be in your backup plan either way.
- **Migrations.** The chart's pre-upgrade Job works with Flux's helm-controller, which runs Helm hooks; the alternative is `automigration.type: initContainer`. Both are options to choose between in the capstone.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Pod exits at once with `Unable to locate the table` | Migrations not run against this database |
| Pod exits with ``Scheme from configuration key `urls.self.issuer` must be `https` `` | Production mode with an `http` issuer, or the issuer is missing |
| Random 401s and `active=false` on tokens issued seconds ago | Replicas with different `secrets.system`, or different databases |
| JWKS and token endpoint 500, `cipher: message authentication failed` | `secrets.system` changed or lost after keys were stored |
| Everyone logged out of Hydra after a deploy | `secrets.cookie` (or `secrets.system`, its default) changed |
| Tokens carry the wrong `iss` | `URLS_SELF_ISSUER` or `urls.self.issuer` not the public URL; check discovery |
| Database keeps growing | No janitor run |
| Pods in Service while the database is down | Readiness probe on `/health/alive` |
| Upgrade fails half-way | Migration Job failed; read its logs, restore from backup if needed |

## Debugging

- Read the last lines of the pod's log first; Hydra prints the fatal reason before exiting (steps 2 and 9).
- Compare `GET /.well-known/openid-configuration` from outside with what clients expect (`issuer`, endpoints).
- Check every replica serves the same JWKS and accepts the same token (step 4) when tokens fail intermittently.
- `hydra migrate sql status -e` from a debug pod with the same Secret tells you whether the schema matches the binary.
- Scrape `/admin/metrics/prometheus` for request rates and status codes per endpoint.

## When to use which deployment shape

| Situation | Shape |
|---|---|
| Laptop, demos, tests | `--dev`, `dsn: memory` or SQLite |
| Single-node homelab | One replica, Postgres, existing Secret, pre-upgrade migration Job |
| Production with availability needs | Two or more replicas, PodDisruptionBudget, managed or replicated Postgres, readiness on `/health/ready`, end-to-end probes |
| Strict network separation | `serve public` and `serve admin` as separate Deployments, admin Service internal only |
| Clients managed in Git | `hydra-maester` with `OAuth2Client` resources, with its admin access considered in the threat model |

## Key takeaways

- Configuration comes from files and environment variables; the environment wins. Lists such as `secrets.system` can be comma-separated.
- Production mode requires an `https` issuer; `--dev` disables that and other protections.
- Hydra refuses to run against an unmigrated database. Migrate before serving, with a backup.
- Every replica must share one database and one `secrets.system`. A replica with a different secret still issues opaque tokens that the others reject.
- Health endpoints check the process and database, not secrets or the login UI.
- The Helm chart `ory/hydra` 0.65.0 wires DSN and secrets from a Secret, runs migrations as a pre-upgrade hook, and has no liveness probe and an `/health/alive` readiness probe by default.
- Never rely on chart-generated secrets; provide your own and back them up with the database.
- Run `hydra janitor` on a schedule.

## Common misconceptions

- **"Hydra is stateless, so the database is just a cache."** The database holds keys, clients, grants and tokens. Losing it, or its secret, is losing the service.
- **"Each replica can have its own secret."** All replicas must share `secrets.system`, or tokens fail at random.
- **"Ready means working."** Readiness does not cover secrets, keys or your UI.
- **"Helm will keep my generated secret."** Do not bet on it; supply the secret.
- **"Expired tokens are cleaned up automatically."** Only by `hydra janitor`.
- **"Port 4445 is safe because it is not on the ingress."** Anything in the cluster can reach it unless a NetworkPolicy says otherwise.

## Self-check questions

1. Which two settings does Hydra check at start-up when `--dev` is not set?
2. In step 6, why did `client_credentials` succeed at instance C although its JWKS endpoint returned 500?
3. How do you pass two system secrets in an environment variable, and in what order?
4. What does the chart's migration Job run, and when?
5. Why is a readiness probe on `/health/alive` a weak choice for Hydra?
6. List three things the Helm values in this chapter deliberately do differently from the chart defaults, and why.

> [!success]- Answers
> 1. That `urls.self.issuer` is set, and that it uses `https`.
> 2. Opaque access tokens are HMAC-signed with the system secret and need no stored key, so C could sign tokens with its own secret. Only operations that need stored, encrypted data (the JWKS, JWT signing, sessions) failed. Tokens from C are rejected everywhere else.
> 3. `SECRETS_SYSTEM="new,old"` (or a JSON array): the first value encrypts and signs, all values are tried for decryption and verification.
> 4. `hydra migrate sql -e --yes --config /etc/config/hydra.yaml`, as a Helm `pre-install, pre-upgrade` hook, so before new pods are rolled out.
> 5. `/health/alive` only says the process is running; a pod that cannot reach the database stays in the Service. `/health/ready` also pings the database and checks for pending migrations.
> 6. `secret.enabled: false` with an existing Secret (no random generated secrets), automigration enabled (schema migrated before each upgrade), `maester.enabled: false` (no controller holding admin access), plus a PodDisruptionBudget, two replicas and the janitor.

## Exercises

1. Run the demo with `max_conns=2` in the DSN and fire 50 parallel `client_credentials` requests at one instance. What happens to latency, and what does Hydra log?
2. Add `hydra serve public` and `hydra serve admin` as separate processes to the demo and confirm which endpoints each serves.
3. Render the chart with `automigration.type: initContainer` and compare what changes in the Deployment.
4. On the [[Lab 00 - Environment Setup]] k3d cluster, install the chart without your own secret, run `helm upgrade` twice, and compare `secretsSystem` each time.
5. Write a Kubernetes NetworkPolicy that lets only the UI and Kratos pods reach port 4445.

## What changed in your mental model?

Before: deploying Hydra is "run the container with a config file". After: Hydra is a stateless process around a stateful database and one secret that every replica must share. Migrations gate start-up, the environment overrides the file, health checks miss the most dangerous misconfiguration, and the official chart's convenience defaults (generated secrets, alive-based readiness) need overriding for anything you care about.

## Can you explain this to a teammate?

A teammate reports "about a third of our API calls fail with 401 since yesterday's deploy, but the token endpoint works". Using step 6 of the demo, explain in two minutes what you would check first and why.

## Red-team this design

> Hydra is installed with `helm install hydra ory/hydra` and a values file containing only `hydra.config.dsn` with the database password inline. `hydra.dev: true` is set "because the TLS is terminated at the ingress". Both Services are exposed through the ingress, admin at `/admin`. Migrations are run by hand "when someone remembers". There is one replica and no janitor. The database is not backed up because "tokens are short-lived anyway".

What can go wrong?

> [!success]- Discussion
> - **Password in values:** it ends up in Git or the Helm release history; use an existing Secret.
> - **Chart-generated secrets:** no `secrets.system` given, so the chart generates one; any re-creation of that Secret makes keys and sessions unreadable.
> - **`dev: true`:** disables the issuer checks and the forced cookie `Secure` flag. TLS terminated at the ingress needs only an `https` issuer with Hydra serving plain HTTP behind it, not development mode.
> - **Admin on the ingress:** anyone on the internet can create clients, read private keys and accept logins as anyone.
> - **Manual migrations:** an image bump without migrations crash-loops every pod (`Unable to locate the table` or newer-schema errors).
> - **One replica, no janitor, no backups:** single point of failure, tables grow forever, and losing the database loses every client registration and key, which every relying party then has to redo.

## Common interview and system-design question

*"How would you run an OAuth 2.0 authorization server like Hydra on Kubernetes in production?"* A strong answer covers a managed or replicated Postgres with backups, migrations as a gated step before rollout, secrets from a secret manager that are identical across replicas and stable across deploys (with a rotation procedure), at least two replicas with a disruption budget, the admin API on an internal Service behind a NetworkPolicy, TLS termination with an explicit trusted-proxy range, readiness that checks dependencies plus synthetic end-to-end checks, metrics and log shipping with sensitive values redacted, and scheduled cleanup. Strong candidates mention the split-brain failure when replicas disagree on secrets and why health checks do not catch it.

## What to build next

Put this chapter's values into a Flux `HelmRelease` in a scratch repository and deploy it to the k3d cluster from [[Lab 00 - Environment Setup]], with Postgres from CloudNativePG. Then read [[11 - Common Hydra Mistakes and Debugging]] for the errors you will meet once real clients connect.

**Next:** [[11 - Common Hydra Mistakes and Debugging]]
