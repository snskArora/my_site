#iam-ory #ory-stack #keto

# Keto APIs, deployment and testing

> [!abstract] What you will learn
> - Keto's four listeners (read, write, metrics, Ory Permission Language (OPL) syntax), what each serves over REST and gRPC (Google's remote procedure call protocol), and the fact that none of them authenticates callers.
> - The configuration that matters in production: the DSN (data source name: the database connection string) from the environment, strict mode, limits, pagination secrets, telemetry opt-out, logging.
> - Storage and migrations against PostgreSQL 18, captured: 17 migrations, four tables, and why `keto migrate` needs the model file.
> - Changing the model in a running Keto: what reloads, what does not, and the startup case where Keto reports ready with no model at all.
> - Deploying with the Ory Helm chart 0.65.0: values that work, a NetworkPolicy for the unauthenticated APIs, and offline validation of the rendered manifests.
> - Testing permission models in continuous integration (CI): a syntax gate plus expected-decision tests.

## The problem

Keto is easy to start and easy to deploy wrongly. It has no login of its own, so whoever can reach the write port can grant themselves anything. It reads its model from a file, so a typo in that file can leave production with no permissions while every health check stays green. And its configuration mixes harmless keys with secrets that the Helm chart happily puts into a ConfigMap. This chapter is the operational checklist, each item verified against Keto v26.2.0.

## The APIs

Keto listens on four ports (defaults from `embedx/config.schema.json`; the schema titles them "Read API (http and gRPC)", "Write API (http and gRPC)", "Metrics API (http only)" and "Ory Permission Language Syntax API (http and gRPC)"):

| Listener | Default | REST routes | gRPC services |
|---|---|---|---|
| Read | 4466 | `GET/POST /relation-tuples/check` (and `/openapi`), `POST /relation-tuples/batch/check`, `GET /relation-tuples/expand`, `GET /relation-tuples`, `GET /namespaces` | CheckService, ExpandService, ReadService, NamespacesService, VersionService |
| Write | 4467 | `PUT`, `PATCH`, `DELETE /admin/relation-tuples` | WriteService |
| Metrics | 4468 | `GET /metrics/prometheus` | none |
| OPL syntax | 4469 | `POST /opl/syntax/check` | SyntaxService |

REST and gRPC share each port: Keto multiplexes them (`multiplexPort` in `internal/driver/daemon.go`). The Keto CLI (`keto check`, `keto relation-tuple create`) speaks gRPC and needs `--insecure-disable-transport-security` against a plain-text port.

Two check variants exist on purpose: `/relation-tuples/check` mirrors the decision in the status code (200 allowed, 403 denied), and `/relation-tuples/check/openapi` always answers 200 with `{"allowed": ...}` ("The content of the allowed field is mirrored in the HTTP status code" in `internal/check/handler.go`). Gateways that read the status code must use the first one ([[09 - Integrating Keto into Apps and Gateways]] shows what happens otherwise).

> [!danger] Production-critical: Keto does not authenticate API callers
> The configuration schema has no authentication settings for any listener, and the demo below writes a relationship with a nonsense `Authorization` header (`201 Created`). Anyone who can reach the write port can grant any permission; anyone who can reach the read port can enumerate relationships. Keep both ports on a private network, restrict them with Kubernetes NetworkPolicy (below) or firewall rules, and never route them through a public ingress. If several services need write access, put a small authenticated service in front, or use mTLS through a mesh.

## Configuration that matters

```yaml
# The DSN is not in this file: it arrives in the DSN environment variable.
serve:
  read: {host: 127.0.0.1, port: 21481}
  write: {host: 127.0.0.1, port: 21482}
  metrics: {host: 127.0.0.1, port: 21483}
  opl: {host: 127.0.0.1, port: 21484}
namespaces:
  location: file:///live/namespaces.ts
  experimental_strict_mode: true
limit:
  max_read_depth: 10
secrets:
  pagination:
    - PAGINATION-SECRET-REPLACED-AT-RUNTIME
log:
  level: info
  format: json
```

- **`dsn`** selects the database: `postgres://`, `mysql://`, `cockroach://`, `sqlite://`, or `memory` (in-memory SQLite, lost on restart). Keep it out of files: Ory services read every config key from environment variables as well, so `DSN=...` works, as the demo does.
- **`namespaces.location`** points at the OPL file (`file://`, `http(s)://` or `base64://`). Use an absolute `file:///` path; see "Changing the model" below.
- **`namespaces.experimental_strict_mode`**: turn it on ([[04 - The Ory Permission Language]]).
- **`limit.max_read_depth`** and **`limit.max_read_width`**: set depth from your model's tests, not the default ([[05 - Check, Expand, List and Graph Traversal]], [[06 - Keto Modeling Cookbook]]).
- **`secrets.pagination`**: keys that encrypt List page tokens. With none configured, Keto encrypts tokens with a fixed all-zero fallback key (`fallbackEncryptionKey` in `oryx/pagination/keysetpagination_v2/page_token.go`); configure one random secret and share it across replicas. The environment variable `SECRETS_PAGINATION` works: in a test with three instances on one database, a page token issued by an instance with `SECRETS_PAGINATION` set was accepted by a second instance with the same value (200) and rejected by a third without it (400).
- **Telemetry**: Keto sends anonymous usage data to Ory unless you opt out with `--sqa-opt-out`, the `sqa.opt_out` key or `SQA_OPT_OUT=true` (`oryx/metricsx/middleware.go`). The demos set `SQA_OPT_OUT=true`.
- **`log.level`** takes logrus-style names such as `warn`, `info` and `debug`; `warning` is rejected and Keto refuses to start with a schema error (tested 2026-11-29). Sensitive header values such as `Authorization` are redacted in request logs ([[09 - Integrating Keto into Apps and Gateways]] shows the redacted form).

## Seeing it: PostgreSQL, ports, reloads and a CI gate

The demo runs PostgreSQL 18.7 and `oryd/keto:v26.2.0` in containers on the host network (Podman users set `DOCKER_HOST=unix:///run/user/$UID/podman/podman.sock` and use the same `docker` commands). The database password and pagination secret are generated per run. The model starts as `namespaces.v1.ts` (a `Doc` with `viewers`), is replaced by `namespaces.v2.ts` (adds `owners`) while Keto runs, and then by `namespaces.broken.ts` (the same file with `owners` misspelt `owner` in a permission).

`run.sh`:

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "$0")"
DOCKER=${DOCKER:-docker}
KETO=docker.io/oryd/keto:v26.2.0
PG=u14-pg-0308; K=u14-keto-0308; KB=u14-keto-0308-broken
R=http://127.0.0.1:21481; W=http://127.0.0.1:21482
cleanup() { $DOCKER rm -f $PG $K $KB >/dev/null 2>&1; rm -rf live live-broken keto.run.yml; }
cleanup
PGPASS=$(openssl rand -hex 16)
DSN="postgres://keto:$PGPASS@127.0.0.1:21480/keto?sslmode=disable"
sed "s/PAGINATION-SECRET-REPLACED-AT-RUNTIME/$(openssl rand -hex 32)/" keto.yml > keto.run.yml
mkdir -p live && cp namespaces.v1.ts live/namespaces.ts

$DOCKER run -d --name $PG --network host -e POSTGRES_USER=keto -e POSTGRES_PASSWORD="$PGPASS" -e POSTGRES_DB=keto \
  docker.io/library/postgres:18.7-alpine -c listen_addresses=127.0.0.1 -p 21480 >/dev/null
for i in $(seq 1 60); do $DOCKER exec $PG pg_isready -q -h 127.0.0.1 -p 21480 && break; sleep 0.5; done
keto() { $DOCKER run --rm --network host -e DSN="$DSN" -e SQA_OPT_OUT=true -v "$PWD:/config:ro" -v "$PWD/live:/live:ro" $KETO "$@"; }

echo "== 1. Migrations (Postgres $($DOCKER exec $PG postgres --version | awk '{print $3}'))"
echo "pending before: $(keto migrate status -c /config/keto.run.yml 2>/dev/null | grep -c Pending)"
keto migrate up -y -c /config/keto.run.yml >/dev/null 2>&1
echo "applied after:  $(keto migrate status -c /config/keto.run.yml 2>/dev/null | grep -c Applied), pending: $(keto migrate status -c /config/keto.run.yml 2>/dev/null | grep -c Pending)"
echo "tables: $($DOCKER exec $PG psql -h 127.0.0.1 -p 21480 -U keto -d keto -Atc "select string_agg(tablename, ', ' order by tablename) from pg_tables where schemaname='public'")"

$DOCKER run -d --name $K --network host -e DSN="$DSN" -e SQA_OPT_OUT=true -v "$PWD:/config:ro" -v "$PWD/live:/live:ro" \
  $KETO serve -c /config/keto.run.yml >/dev/null
for i in $(seq 1 40); do curl -sf $R/health/ready >/dev/null && break; sleep 0.5; done

echo "== 2. Which port serves what (HTTP status codes)"
printf '%-34s %-6s %-6s %-6s %-6s\n' request read write metr opl
for ep in "GET /relation-tuples/check?namespace=Doc&object=a&relation=view&subject_id=x" "PUT /admin/relation-tuples" \
          "POST /opl/syntax/check" "GET /namespaces" "GET /health/ready" "GET /version" "GET /metrics/prometheus"; do
  set -- $ep
  row=$(printf '%-34s' "$1 ${2%%\?*}")
  for p in 21481 21482 21483 21484; do row+=$(printf ' %-6s' $(curl -s -o /dev/null -w '%{http_code}' -X $1 "http://127.0.0.1:$p$2" -d '{}')); done
  echo "$row"
done

echo "== 3. The write API has no authentication of its own"
curl -s -o /dev/null -w "PUT with a nonsense Authorization header -> %{http_code}\n" -X PUT $W/admin/relation-tuples \
  -H 'Authorization: Bearer not-a-real-token' \
  -d '{"namespace":"Doc","object":"q3-plan","relation":"viewers","subject_set":{"namespace":"User","object":"asha","relation":""}}'
echo "row in Postgres: $($DOCKER exec $PG psql -h 127.0.0.1 -p 21480 -U keto -d keto -Atc "select namespace, relation, subject_set_namespace from keto_relation_tuples")"

echo "== 4. REST and gRPC on the same port"
$DOCKER exec $K keto check User:asha view Doc:q3-plan --insecure-disable-transport-security --read-remote 127.0.0.1:21481

echo "== 5. Changing the model while Keto runs"
ns() { curl -s "$R/relation-tuples/check/openapi" -X POST -d '{"namespace":"Doc","object":"q3-plan","relation":"owners","subject_set":{"namespace":"User","object":"ravi","relation":""}}'; }
echo "v1 loaded; check on relation owners: $(ns)"
cp namespaces.v2.ts live/namespaces.ts; sleep 3
curl -s -o /dev/null -X PUT $W/admin/relation-tuples -d '{"namespace":"Doc","object":"q3-plan","relation":"owners","subject_set":{"namespace":"User","object":"ravi","relation":""}}'
echo "v2 copied in; check on relation owners: $(ns)"
cp namespaces.broken.ts live/namespaces.ts; sleep 3
echo "broken file copied in; check: $(ns); errors logged: $($DOCKER logs $K 2>&1 | grep -c 'Failed to parse OPL')"

echo "== 6. Starting with a broken model"
mkdir -p live-broken && cp namespaces.broken.ts live-broken/namespaces.ts
sed 's/2148\([1-4]\)/2149\1/' keto.run.yml > live-broken/keto.yml
$DOCKER run -d --name $KB --network host -e DSN="$DSN" -e SQA_OPT_OUT=true -v "$PWD/live-broken:/live:ro" \
  $KETO serve -c /live/keto.yml >/dev/null
for i in $(seq 1 40); do curl -sf http://127.0.0.1:21491/health/alive >/dev/null && break; sleep 0.5; done
echo "health/ready: $(curl -s -w ' %{http_code}' http://127.0.0.1:21491/health/ready)"
echo "namespaces:   $(curl -s http://127.0.0.1:21491/namespaces)"
echo "same check against the same database: $(curl -s http://127.0.0.1:21491/relation-tuples/check/openapi -X POST -d '{"namespace":"Doc","object":"q3-plan","relation":"view","subject_set":{"namespace":"User","object":"asha","relation":""}}')"

echo "== 7. CI gate: syntax-check every model file before deploying it"
for f in namespaces.v1.ts namespaces.v2.ts namespaces.broken.ts; do
  n=$(curl -s -X POST http://127.0.0.1:21484/opl/syntax/check --data-binary @$f | python3 -I -c 'import json,sys; print(len(json.load(sys.stdin).get("errors") or []))')
  echo "$f: $n error(s) -> $([ "$n" = 0 ] && echo deploy || echo 'fail the pipeline')"
done
cleanup
```

Output (PostgreSQL 18.7 and Ory Keto v26.2.0 containers, captured 2026-11-29; two consecutive runs were identical):

```text
== 1. Migrations (Postgres 18.7)
pending before: 17
applied after:  17, pending: 0
tables: keto_relation_tuples, keto_uuid_mappings, networks, schema_migration
== 2. Which port serves what (HTTP status codes)
request                            read   write  metr   opl   
GET /relation-tuples/check         403    404    404    404   
PUT /admin/relation-tuples         404    400    404    404   
POST /opl/syntax/check             404    404    404    200   
GET /namespaces                    200    404    404    404   
GET /health/ready                  200    200    404    200   
GET /version                       200    200    404    200   
GET /metrics/prometheus            200    200    200    200   
== 3. The write API has no authentication of its own
PUT with a nonsense Authorization header -> 201
row in Postgres: Doc|viewers|User
== 4. REST and gRPC on the same port
Allowed
== 5. Changing the model while Keto runs
v1 loaded; check on relation owners: {"error":{"code":400,"status":"Bad Request","reason":"relation \"owners\" does not exist","message":"The request was malformed or contained invalid parameters"}}
v2 copied in; check on relation owners: {"allowed":true}
broken file copied in; check: {"allowed":true}; errors logged: 2
== 6. Starting with a broken model
health/ready: {"status":"ok"}
 200
namespaces:   {}
same check against the same database: {"allowed":false}
== 7. CI gate: syntax-check every model file before deploying it
namespaces.v1.ts: 0 error(s) -> deploy
namespaces.v2.ts: 0 error(s) -> deploy
namespaces.broken.ts: 1 error(s) -> fail the pipeline
```

### Reading the output

**1. Migrations.** A fresh database had 17 pending migrations; `keto migrate up -y` applied them all, leaving four tables: `keto_relation_tuples`, `keto_uuid_mappings`, `networks` and `schema_migration` ([[03 - Namespaces, Relations, Tuples and Subject Sets]]). Note the volume mounts on the migration container: in a first attempt without the model file mounted, `keto migrate` failed because the configured model file did not exist. Keto loads the whole configuration, model included, even to migrate. The Helm chart's migration init container needs the same mount (below).

**2. Ports.** The matrix confirms the routing table: checks only on read (403 is a correct "denied" for a dummy subject), writes only on write (400 is "your empty body is invalid", proving the route exists), syntax checks only on the OPL port. Two details matter for exposure: `/health/ready` and `/version` answer on the read, write and OPL ports, and `/metrics/prometheus` answers on **all four** ports. Exposing the read port also exposes metrics.

**3. No authentication.** The write succeeded with an `Authorization` header Keto never looked at, and the row is in PostgreSQL.

**4. gRPC and REST on one port.** The CLI's gRPC check against the read port answered `Allowed`.

**5. Live model changes.** Copying v2 over the mounted file made `owners` usable within three seconds without a restart: Keto watches `file://` locations (`watchTarget` in `internal/driver/config/namespace_watcher.go`, called from `opl_config_namespace_watcher.go`). Copying the broken file did not replace the model: the check still worked, and Keto logged two `Failed to parse OPL` errors. On reload, a model that fails to parse is rejected and the previous one stays (`parseFiles` sets namespaces "only if there were no errors"). That protection has a gap. Reruns on 2026-12-03 logged one or two errors, and one run in five answered `{"allowed":false}`: `cp` truncates the file before writing it, and an empty file parses without errors, so a watcher that reads at that moment installs an empty model (checked separately: truncating the file to zero bytes left `GET /namespaces` answering `{}` with nothing logged). Writing the new file under a temporary name in the same directory and `mv`-ing it over `namespaces.ts` never exposes an empty file; in five tries with the broken model, every one kept the previous namespaces.

**6. Starting with a broken model is different.** A second Keto started against the same database with the broken file reported `/health/ready` as `{"status":"ok"}`, served an empty namespace list, and denied Asha, whose relationship from section 3 is in the database. Keto does not refuse to start, and its readiness check does not look at the model.

> [!danger] Production-critical: a broken model at startup means "deny everything" with green health checks
> If the OPL file fails to parse when Keto starts (a bad deploy, a missing ConfigMap key, a pod rescheduled after a bad edit), Keto v26.2.0 runs with no namespaces, reports ready, and answers every check with `false` and every write with 404. Gate deployments on the syntax check (section 7), and add your own readiness or smoke check that calls `GET /namespaces` and fails if the expected namespaces are missing.

> [!warning] Trap: relative `file://` paths do not reload
> With `namespaces.location: file://./namespaces.ts`, a running Keto loaded the file at startup but did not pick up a later edit (tested with a build from the v26.2.0 tag, and again on 2026-12-04 with the `oryd/keto:v26.2.0` container), while the same test with an absolute `file:///.../namespaces.ts` reloaded within seconds (section 5 shows the absolute case). Always use absolute paths. Kubernetes updates mounted ConfigMaps by swapping a symlink; verify reloads in your cluster, or roll the Deployment when the model changes.

**7. CI gate.** The OPL syntax endpoint accepted v1 and v2 and found one error in the broken file. A pipeline step like this, plus the decision tests from [[06 - Keto Modeling Cookbook]], keeps sections 5 and 6 from happening.

## Deploying on Kubernetes with the Ory Helm chart

The Ory chart `keto` 0.65.0 (`appVersion: v26.2.0`, SHA-256 `9a59b061c60869c4e9dac570bb59e9192f2071546b95a62464f1d846a58a15de`, from `https://k8s.ory.sh/helm/charts`) deploys Keto with read, write and metrics Services. Facts from its `values.yaml` and templates:

- The default `keto.config` uses a legacy namespace list (`namespaces: [{id: 0, name: sample}]`) and `dsn: memory`. Override both.
- `keto.config` is rendered into a ConfigMap named `keto-config`; only `dsn` is removed from it (the `keto.configmap` helper uses `omit .Values.keto.config "dsn"`). Anything secret that you put under `keto.config`, such as `secrets.pagination`, ends up in a ConfigMap in clear text. Pass secrets as environment variables from a Secret.
- `secret.enabled: false` with `secret.nameOverride` makes the chart read `DSN` from an existing Secret's `dsn` key, for example one created by your PostgreSQL operator.
- There is no Service for the OPL syntax port; run syntax checks in CI, not against the cluster.
- `keto.automigration` with `type: initContainer` runs `keto migrate up -y` before each pod starts; the chart passes your `extraVolumeMounts` to that init container too, which is required because migration loads the model file.

`helm/values.yaml`:

```yaml
# Keto chart 0.65.0 (appVersion v26.2.0). The DSN and the pagination secret come from a Secret
# created outside Helm (for example by your Postgres operator or a secrets manager).
image:
  tag: v26.2.0
secret:
  enabled: false
  nameOverride: keto-dsn
keto:
  automigration:
    enabled: true
    type: initContainer
  config:
    serve:
      read: {port: 4466}
      write: {port: 4467}
      metrics: {port: 4468}
    namespaces:
      location: file:///etc/keto/opl/namespaces.ts
      experimental_strict_mode: true
    limit:
      max_read_depth: 10
deployment:
  extraEnv:
    - name: SQA_OPT_OUT
      value: "true"
    - name: SECRETS_PAGINATION
      valueFrom:
        secretKeyRef: {name: keto-dsn, key: pagination}
  extraVolumes:
    - name: opl
      configMap: {name: keto-opl}
  extraVolumeMounts:
    - name: opl
      mountPath: /etc/keto/opl
      readOnly: true
```

The model ships as a ConfigMap named `keto-opl`, generated from `namespaces.v2.ts`. Because the APIs are unauthenticated, add a NetworkPolicy. `helm/networkpolicy.yaml` lets pods in the `apps` namespace reach the read port, only pods labelled `keto-writer: "true"` reach the write port, and only the `monitoring` namespace reach metrics:

```yaml
# Keto has no authentication on its APIs, so the network decides who may call them.
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: keto-ingress
  namespace: authz
spec:
  podSelector:
    matchLabels:
      app.kubernetes.io/name: keto
  policyTypes: [Ingress]
  ingress:
    - from:
        - namespaceSelector:
            matchLabels: {kubernetes.io/metadata.name: apps}
      ports:
        - {protocol: TCP, port: 4466}
    - from:
        - namespaceSelector:
            matchLabels: {kubernetes.io/metadata.name: apps}
          podSelector:
            matchLabels: {keto-writer: "true"}
      ports:
        - {protocol: TCP, port: 4467}
    - from:
        - namespaceSelector:
            matchLabels: {kubernetes.io/metadata.name: monitoring}
      ports:
        - {protocol: TCP, port: 4468}
```

`helm/render.sh` renders and validates offline. It deliberately points `KUBECONFIG` at `/dev/null` so that nothing can talk to a real cluster, and validates with kubeconform v0.8.0 (an offline schema validator) against Kubernetes 1.35 schemas:

```bash
#!/usr/bin/env bash
# Renders the Keto chart with values.yaml and validates the manifests offline. Needs helm and kubeconform.
set -euo pipefail
export KUBECONFIG=/dev/null
cd "$(dirname "$0")"
T=${TOOLS:-../../../bin}
CHART=keto-0.65.0.tgz
[ -f $CHART ] || curl -sSL -o $CHART https://k8s.ory.sh/helm/charts/$CHART
echo "9a59b061c60869c4e9dac570bb59e9192f2071546b95a62464f1d846a58a15de  $CHART" | sha256sum -c --quiet
kubectl create configmap keto-opl --from-file=namespaces.ts=../namespaces.v2.ts --dry-run=client -o yaml > opl-configmap.yaml
helm template keto $CHART --namespace authz -f values.yaml > rendered.yaml
echo "rendered: $(grep '^kind:' rendered.yaml | sort | uniq -c | awk '{printf "%sx%s ", $1, $3}')"
$T/kubeconform -strict -summary -kubernetes-version 1.35.0 rendered.yaml opl-configmap.yaml networkpolicy.yaml
```

Output (helm v4.2.3, kubeconform v0.8.0, captured 2026-11-29; two runs identical):

```text
level=INFO msg="warning: destination for keto.keto.config.namespaces is a table. Ignoring non-table value ([map[id:0 name:sample]])"
level=INFO msg="warning: destination for keto.keto.config.namespaces is a table. Ignoring non-table value ([map[id:0 name:sample]])"
rendered: 1xConfigMap 1xDeployment 1xPod 4xService 2xServiceAccount 
Summary: 11 resources found in 3 files - Valid: 11, Invalid: 0, Errors: 0, Skipped: 0
```

The two warnings are Helm merging the chart's default namespace *list* with the map in `values.yaml`; the map wins. The `Pod` is the chart's `helm test` pod. All 11 objects validate. Check the rendered `initContainers` block in `rendered.yaml` to see the migration container receiving both the `DSN` from `keto-dsn` and the `opl` volume.

## Testing permission models

A complete test setup has three layers:

1. **Syntax and types**: `POST /opl/syntax/check` against a throwaway Keto (`dsn: memory`) in CI; fail on any error (section 7).
2. **Expected decisions**: start a throwaway Keto with the candidate model, load fixture relationships, run the decision table, fail on any mismatch ([[06 - Keto Modeling Cookbook]] provides `cookbook_test.py`). Run it at your production `max_read_depth`, and include negative cases (other tenants, banned users, deep paths).
3. **Smoke test after deploy**: `GET /namespaces` lists the expected namespaces, and a known check returns the known answer.

Keep the model, fixtures and tests in one repository and change them in one pull request.

## In the homelab

The homelab runs CNPG (the CloudNativePG operator) PostgreSQL and Flux. A Keto deployment there would take its DSN from the Secret that CNPG creates for an application user, ship the model as a ConfigMap generated by Kustomize from the `.ts` file (so the ConfigMap name changes with content and the Deployment rolls), set `SQA_OPT_OUT=true`, and use a NetworkPolicy like the one above. These are instructions for the capstone, not changes made to the homelab ([[10 Capstone - Homelab Identity Platform/_landing]]).

## Failure modes

| Symptom | Likely cause |
|---|---|
| Every check denies, every write returns 404, pods are ready | Model failed to parse at startup; `GET /namespaces` returns `{}` |
| Model edits never take effect | Relative `file://` path, or the file is not where the container expects |
| `keto migrate` fails because the model file is missing | Migration container lacks the model mount |
| Someone granted themselves admin | Write port reachable without network restrictions |
| Pagination tokens fail on some replicas | Different `secrets.pagination` per replica (or none on some) |
| Pagination secret visible in `kubectl get configmap` | Secret placed under `keto.config` in Helm values |
| `log.level: warning` refuses to start | The schema accepts `warn`, not `warning` |

## Debugging

- **First three commands**: `curl :4466/version`, `curl :4466/namespaces`, `curl :4466/health/ready`. An empty namespace list explains most "everything is denied" incidents.
- **Watch the log at startup** for `Failed to parse OPL config files` and at reload for the same message.
- **Use the CLI from inside the pod** (`keto check User:x view Doc:y --insecure-disable-transport-security --read-remote 127.0.0.1:4466`) to rule out networking.
- **Check `schema_migration`** if Keto refuses to start after an upgrade; run `keto migrate status`.

## When to use which deployment

| Situation | Deployment |
|---|---|
| Local development and tests | Container with `dsn: memory`, model mounted read-only |
| Single-node service, low stakes | SQLite file or PostgreSQL, one replica |
| Production on Kubernetes | Ory Helm chart, PostgreSQL, init-container migrations, strict mode, NetworkPolicy, model from a content-hashed ConfigMap |
| Many writers across teams | A thin authenticated "authorization admin" service in front of the write API |

## Key takeaways

- Read (4466), write (4467), metrics (4468) and OPL syntax (4469) each serve REST and gRPC; none authenticates callers, and metrics answer on every port.
- Keep the DSN and pagination secret in environment variables from Secrets; the Helm chart puts everything else under `keto.config` into a ConfigMap.
- Migrations need the model file; the chart's init container must mount it.
- A running Keto reloads an absolute `file://` model and keeps the old one if the new one fails to parse; a model that fails at startup leaves Keto ready with no namespaces.
- Gate every model change on the syntax check and an expected-decision test suite, and smoke-test `GET /namespaces` after deploys.

## Common misconceptions

- **"The write API is an admin API, so it must be protected."** It is labelled admin but protected by nothing; the network must protect it.
- **"If the pod is ready, Keto is working."** Readiness ignores the model.
- **"Changing the ConfigMap changes the model."** Only if the watched path is absolute and the change reaches the file; roll the Deployment to be sure.
- **"Helm values are fine for secrets."** Everything except `dsn` under `keto.config` is rendered into a ConfigMap.
- **"Without a pagination secret, page tokens are unencrypted."** They are encrypted with a fixed, all-zero fallback key.

## Self-check questions

1. Which ports serve `/metrics/prometheus`, and why does it matter?
2. Why did the first `keto migrate status` attempt fail, and what does that imply for the Helm chart?
3. What happens when a running Keto sees an invalid model file, and what happens when Keto starts with one?
4. Which Helm values put a secret into a ConfigMap, and how do you avoid it?
5. Why does the NetworkPolicy separate the read and write ports?
6. Name the three layers of model testing.

> [!success]- Answers
> 1. All four listeners (read, write, metrics, OPL). Exposing the read port to a wider network also exposes operational metrics.
> 2. Keto loads the whole configuration, including the model file, even for migrations; the file was not mounted. The chart's migration init container must get the same volume mount, which `extraVolumeMounts` provides.
> 3. A running Keto logs `Failed to parse OPL` and keeps the previous model. A Keto that starts with an invalid model runs with no namespaces, reports ready, denies every check and rejects every write with 404.
> 4. Anything under `keto.config` except `dsn`, for example `secrets.pagination`. Pass such values as environment variables from a Secret (`SECRETS_PAGINATION` via `deployment.extraEnv`).
> 5. Because the write port can change every permission and Keto does not authenticate; only designated writer pods should reach it, while many services may need to read.
> 6. Syntax and type checks, expected-decision tests against a throwaway Keto, and a post-deploy smoke test.

## Exercises

1. Run the demo, then use `psql` to delete the row written in section 3 and confirm with a check that Keto reads the database directly.
2. Add a readiness probe to the Helm values that fails when `GET /namespaces` lacks `Doc`. Which probe type do you need?
3. Extend `render.sh` to fail if the rendered `keto-config` ConfigMap contains a `pagination` key. (A plain search of `rendered.yaml` for the word is not enough: the `SECRETS_PAGINATION` secret reference legitimately contains `key: pagination`.)
4. Write a GitHub Actions job (or any CI) that starts `oryd/keto:v26.2.0` as a service with `dsn: memory`, runs the syntax check and the cookbook tests, and fails on errors.

## What changed in your mental model?

Before: Keto is a small service you start with a config file, and health checks tell you when it is broken. After: Keto trusts its network completely, carries secrets that the chart will expose if you let it, needs its model file even to migrate, and can be "ready" with no model. Deploying it well means NetworkPolicy, secrets from the environment, absolute model paths, a CI gate and a smoke test that looks at namespaces.

## Can you explain this to a teammate?

A teammate asks why production returned "forbidden" for every request for twenty minutes while dashboards were green. Using sections 5 and 6 of the demo, explain in two minutes what happened and the two changes that prevent it.

## Red-team this design

> Keto runs in Kubernetes with the chart defaults plus a Postgres DSN in `keto.config.dsn` and `secrets.pagination` under `keto.config`. The read and write Services are exposed through the public ingress at `/keto/read` and `/keto/write` "so that the mobile app can share documents directly". The model is mounted from a ConfigMap at `file://./opl/namespaces.ts`. CI runs unit tests for the app but nothing for the model.

What can go wrong?

> [!success]- Discussion
> - **Public write API**: anyone on the internet can write relationships, including ownership of any document. Sharing must go through the app, which authorizes the share and then writes.
> - **Public read API**: relationship enumeration and metrics are public.
> - **Pagination secret in a ConfigMap** is readable by anyone with ConfigMap read access in the namespace.
> - **Relative model path**: model updates are not picked up until restart, so behaviour drifts from what was deployed in Git.
> - **No model tests**: a broken model deployed with a restart gives a "ready" Keto with no namespaces and a full outage; logic errors ship silently.

## Common interview and system-design question

*"How would you run an internal authorization service in production?"* A strong answer covers network isolation (the service trusts its callers), separate read and write paths with different callers, secrets from a secret store, schema migrations as a gated step, model changes as code with syntax checks and decision tests, readiness that checks the model is loaded, observability (metrics, decision logs) and capacity limits (depth, width, batch size). Strong candidates mention the failure mode where the policy fails to load and the service denies everything, and how to detect it.

## What to build next

Wire Keto into a real service and a gateway in [[09 - Integrating Keto into Apps and Gateways]], then deploy the full stack in [[Lab 10 - Multi-Tenant Authorization in Keto]]. Operational practices for all Ory components are in [[07 Debugging and Operations/_landing]].

**Next:** [[09 - Integrating Keto into Apps and Gateways]]
