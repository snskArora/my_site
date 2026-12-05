#iam-ory #ops #kratos

# Running Ory on Kubernetes

> [!abstract] What you will learn
> - Which Ory processes run as what Kubernetes object (Deployment, StatefulSet, Job, CronJob), which of them hold state, and which may scale out.
> - What Helm really does to chart-generated secrets on every upgrade, captured live against a Kubernetes API server, and the two safe ways to provide secrets instead.
> - Why editing an existing Secret restarts nothing, and why a changed ConfigMap does.
> - The two ways the charts run database migrations (a hook Job or an init container), and what a migration Job that never finishes does to a release.
> - The high-availability settings that matter: replicas, PodDisruptionBudget, topology spread, readiness on `/health/ready`, rolling-update surge, and the single-replica courier.
> - An upgrade procedure for open-source Ory, which gets no patch releases between versions.
> - Why the official v26.2.0 images report 94 to 98 known vulnerabilities today, and how to rebuild a patched Hydra image yourself from the release tag.

## The problem

The Ory chapters already ran each service in containers and rendered its Helm chart ([[14 - Running and Debugging Kratos]], [[10 - Hydra Configuration, Database and Deployment]], [[08 - Keto APIs, Deployment and Testing]]). Those chapters answered "what does the chart produce?". Operating Ory on Kubernetes for months asks different questions. What happens to the secrets on the tenth `helm upgrade`? Which change restarts the pods, and which silently does not? What keeps login working while a node drains? And when a vulnerability is published in Go or in one of Ory's dependencies, where does the fixed image come from, given that open-source Ory has had no release since v26.2.0 on 2026-03-20 (GitHub releases API, checked 2026-11-29)?

This chapter answers those questions with two captured experiments: a Helm lifecycle run against a real Kubernetes API server, and a rebuild of the Hydra image from its release tag. Secret rotation and the alternating-logout failure are in [[08 - Session Loss After Deployment and Other Production Surprises]]. The database side, including the upgrade drill from v25.4.0 to v26.2.0 and backups, is in [[10 - Databases, Migrations and Backups]].

## What runs, and where the state is

| Process | Kubernetes object in chart 0.65.0 | State it holds | Replicas |
|---|---|---|---|
| Kratos server (`kratos serve`) | Deployment `kratos` | None of its own: sessions, flows and identities are in the database | Any number |
| Kratos courier (`kratos courier watch`) | StatefulSet `kratos-courier` | None; it reads queued messages from the database | Exactly 1 (`replicas: 1` is hard-coded in `templates/statefulset-mail.yaml`) |
| Kratos cleanup (`kratos cleanup sql`) | CronJob `kratos-cleanup` (optional) | None | One run at a time |
| Hydra server (`hydra serve all`) | Deployment `hydra` | None: clients, keys, flows and tokens are in the database | Any number, all with the same `secrets.system` |
| Hydra janitor (`hydra janitor`) | CronJob `hydra-janitor` (optional) | None | One run at a time |
| hydra-maester | Deployment from a subchart, enabled by default | Clients declared as `OAuth2Client` custom resources | 1 (subchart default `replicaCount: 1`) |
| Keto (`keto serve`) | Deployment `keto` | None: relationships are in the database, the model is a file | Any number |
| Migrations | Hook Job or init container (below) | Changes the database schema | One at a time |

Every long-running Ory process is stateless. The state lives in two places: the **database** and the **secrets** (`secrets.cookie`, `secrets.cipher`, `secrets.system`, `secrets.pagination`). Lose or change either and users notice. Everything else in this chapter follows from that: protect the secrets from being regenerated, migrate the database before the code that needs the new schema, and keep enough replicas of the stateless parts that a node drain is invisible.

## Secrets: what the charts do, and what Helm does on upgrade

The Kratos and Hydra charts generate random secrets when you supply none (`randAlphaNum 32` in each chart's `templates/secrets.yaml`; the Keto chart's Secret holds only the DSN, the database connection string), and render that Secret as a Helm **hook**: a resource Helm creates at a fixed point of the release lifecycle instead of managing it like the rest of the release. Its annotations are `helm.sh/hook: pre-install, pre-upgrade` and `helm.sh/hook-delete-policy: before-hook-creation`. Helm's documentation defines that policy as "Delete the previous resource before a new hook is launched (default)", and `pre-upgrade` as "Executes on an upgrade request after templates are rendered, but before any resources are updated" ([Chart Hooks](https://helm.sh/docs/topics/charts_hooks/), read 2026-11-29).

Read together, those two lines predict that every upgrade deletes the Secret and creates a new one with new random values. [[14 - Running and Debugging Kratos]] reached that conclusion from the templates, and [[10 - Hydra Configuration, Database and Deployment]] left it untested against a live cluster. The demo below tests it.

There are three ways to give Ory its secrets on Kubernetes:

| Source | How | Upgrade behaviour | Where the secret also ends up |
|---|---|---|---|
| Chart-generated | Nothing in values | **New random values on every upgrade** (demo part 1) | Helm's release history |
| In the values file | `kratos.config.secrets`, `hydra.config.secrets.system` | Stable | Your values file and Helm's release history; encrypt the values file |
| Existing Secret | `secret.enabled: false`, `secret.nameOverride: <name>` | Stable; never touched by Helm | Only the Secret you created |

Kubernetes itself does not make a Secret confidential: "Kubernetes Secrets are, by default, stored unencrypted in the API server's underlying data store (etcd). Anyone with API access can retrieve or modify a Secret, and so can anyone with access to etcd. Additionally, anyone who is authorized to create a Pod in a namespace can use that access to read any Secret in that namespace" ([Secrets](https://kubernetes.io/docs/concepts/configuration/secret/), read 2026-11-29). Whoever can create pods in the namespace that holds `secrets.system` can decrypt Hydra's signing keys. Give Ory its own namespace and keep that list short.

### What restarts the pods

Kubernetes rolls a Deployment only when its pod template changes: "A Deployment's rollout is triggered if and only if the Deployment's Pod template (that is, `.spec.template`) is changed" ([Deployments](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/), read 2026-11-29). Environment variables read from a Secret are fixed when the container starts. The Ory charts add `checksum/<name>-config` and `checksum/<name>-secrets` annotations to the pod template (`hydra.annotations.checksum` in `templates/_helpers.tpl`), so a change to the rendered ConfigMap or the chart's own Secret changes the template and rolls the pods. With an existing Secret, the chart cannot see your Secret, so no checksum changes when you edit it. Demo part 6 shows the consequence.

## Migrations: hook Job or init container

The charts run `migrate sql -e --yes` in one of two ways, selected by `<service>.automigration.type`:

```mermaid
sequenceDiagram
    participant H as helm upgrade
    participant API as Kubernetes API
    participant J as Migration Job (type job)
    participant D as Deployment
    participant P as New pod
    H->>API: pre-upgrade hooks, by weight: Secret (0), then Job (1)
    API->>J: run migrate sql -e --yes
    J-->>H: Complete (Helm waits for this)
    H->>API: apply the rest of the release
    API->>D: new pod template
    D->>P: start pod (type initContainer: migrate first, then serve)
    Note over D,P: Old pods keep serving until new pods are ready
```

| | `type: job` | `type: initContainer` |
|---|---|---|
| Who migrates | One Job, before Helm touches the Deployment | Every new pod, before its main container starts |
| A failed migration | Helm stops the release; the Deployment is not updated (demo part 5) | The new pod stays in `Init:CrashLoopBackOff`; with `maxUnavailable: 0` the old pods keep serving |
| Concurrency | One migrator | One per new pod; at first install with two replicas, two at once |
| Needs Helm hooks | Yes (Flux's helm-controller runs them by default) | No |

> [!warning] Trap: concurrent migrators
> Ory's migrator (`oryx/popx/migrator.go`) runs each migration in its own transaction. I found no lock that stops two processes from migrating the same PostgreSQL database at the same time. [[10 - Databases, Migrations and Backups]] runs two migrators concurrently and shows what happens. Prefer `type: job`, or install with one replica and scale up after the first migration.

Either way, the old pods keep serving while the schema changes under them. Whether the old version still works against the new schema decides whether an upgrade needs downtime. Open-source Ory does not promise that it will: zero-downtime migrations are an Ory Enterprise License feature ([[03 - Ory Network vs Self-Hosted vs Enterprise License]]). The upgrade drill in [[10 - Databases, Migrations and Backups]] tests it for v25.4.0 to v26.2.0.

## High availability

High availability (HA) here means "a node drain, a pod crash or a rolling upgrade does not interrupt login". Because the Ory processes are stateless, HA comes down to standard Kubernetes settings, plus two Ory-specific facts: the courier is a singleton, and the database is the real single point of failure.

| Setting | Why | Value used in the demo |
|---|---|---|
| `replicaCount` | One replica means every restart is an outage | 2 |
| PodDisruptionBudget (PDB) | "A PDB limits the number of Pods of a replicated application that are down simultaneously from voluntary disruptions" such as a node drain ([Disruptions](https://kubernetes.io/docs/concepts/workloads/pods/disruptions/), read 2026-11-29) | `maxUnavailable: 1` |
| Topology spread | Two replicas on the same node fail together | `kubernetes.io/hostname`, `DoNotSchedule` |
| Readiness probe | "Readiness probes determine when a container is ready to accept traffic" ([probes](https://kubernetes.io/docs/concepts/configuration/liveness-readiness-startup-probes/), read 2026-11-29). The chart default is `/health/alive`, which stays green when the database is gone | `/health/ready`, which checks the database and pending migrations |
| Rolling update | The chart default is `25%` for both. Kubernetes rounds surge up and unavailable down ([Deployments](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/)), so two replicas get surge 1 and unavailable 0; writing the numbers avoids surprises when the replica count changes | `maxSurge: 1`, `maxUnavailable: 0` |
| Liveness probe | The chart has none, which is reasonable: restarting a pod because its database is down helps nobody | none |
| Session affinity | Not needed: any Hydra or Kratos replica can serve any request ([[10 - Hydra Configuration, Database and Deployment]], step 4) | none |

The Kratos courier runs as one StatefulSet replica. If its node dies, emails queue in the database until the pod is rescheduled; nothing is lost, but codes may expire before they arrive. Keto's model file is part of its availability: a broken model at start-up means "deny everything" with green health checks ([[08 - Keto APIs, Deployment and Testing]]).

## Seeing it, part 1: the Helm lifecycle against a real API server

`demos/07-ops/09-kubernetes/helm-lifecycle.sh` downloads `hydra-0.65.0.tgz` and `kratos-0.65.0.tgz` from Ory's chart repository and checks their SHA-256, starts a throwaway k3s API server in a container on `127.0.0.1:22800`, and points `KUBECONFIG` and Helm's configuration, cache and data directories at files inside the demo folder. It refuses to continue unless the kubeconfig's server is exactly that address.

> [!warning] Trap: pin the kubeconfig before the first command
> On the machine used for this book the default kube context is a real cluster (the homelab). Every script in this chapter exports its own `KUBECONFIG` and checks the server address before running `kubectl` or `helm`. Copy that habit.

The API server runs without a node (`--disable-agent`). Rootless Podman on the author's machine does not delegate the cgroup `cpuset` controller, and k3s's kubelet refuses to start without it ("failed to find cpuset cgroup (v2)"). So pods stay `Pending`, but everything Helm and the API server do (hooks, Secrets, ReplicaSets, rollouts, PDBs) is real. Run the same values on the [[Lab 00 - Environment Setup]] cluster to see pods start.

`values-hydra-defaults.yaml` is what a first-time user might write:

```yaml
maester:
  enabled: false
hydra:
  config:
    dsn: postgres://hydra:CHANGE-ME@hydra-db-rw.auth.svc:5432/hydra?sslmode=require
    urls:
      self:
        issuer: https://auth.example.com/
```

`values-hydra-production.yaml` is the production shape:

```yaml
replicaCount: 2
secret:
  enabled: false
  nameOverride: hydra-secrets
maester:
  enabled: false
hydra:
  automigration:
    enabled: true
    type: initContainer
  config:
    urls:
      self:
        issuer: https://auth.example.com/
      login: https://auth.example.com/ui/login
      consent: https://auth.example.com/ui/consent
    ttl:
      access_token: 15m
deployment:
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0
  customReadinessProbe:
    httpGet:
      path: /health/ready
      port: http-admin
    periodSeconds: 5
    failureThreshold: 3
  topologySpreadConstraints:
    - maxSkew: 1
      topologyKey: kubernetes.io/hostname
      whenUnsatisfiable: DoNotSchedule
      labelSelector:
        matchLabels:
          app.kubernetes.io/name: hydra
          app.kubernetes.io/instance: hydra
  resources:
    requests: {cpu: 50m, memory: 64Mi}
    limits: {memory: 256Mi}
pdb:
  enabled: true
  spec:
    maxUnavailable: 1
janitor:
  enabled: true
  cleanupTokens: true
  cleanupRequests: true
```

The values set no TLS (Transport Layer Security) options for Hydra: it serves plain HTTP inside the cluster and the ingress terminates TLS, while the issuer stays `https`. Hydra's `allow_termination_from` setting, which looks made for this, has no practical effect in v26.2.0 ([[08 - Session Loss After Deployment and Other Production Surprises]] shows why), so it is left out.

A condensed outline of the script (not runnable as shown; the full file also checks each result and prints the tables):

```bash
export KUBECONFIG=$PWD/tmp.kubeconfig
export HELM_CONFIG_HOME=$PWD/tmp.helm/config HELM_CACHE_HOME=$PWD/tmp.helm/cache HELM_DATA_HOME=$PWD/tmp.helm/data
docker run -d --name u23-k3s --privileged -p 127.0.0.1:22800:6443 docker.io/rancher/k3s:v1.35.10-k3s1 \
  server --disable-agent --disable=traefik,metrics-server,local-storage,servicelb,coredns --tls-san=127.0.0.1
# ... copy the kubeconfig out, rewrite the port, refuse to continue unless it says https://127.0.0.1:22800
for step in "install" "upgrade 1" "upgrade 2"; do                      # part 1
  helm upgrade --install hydra tmp.hydra-0.65.0.tgz -n gen -f values-hydra-defaults.yaml
done
helm upgrade --install kratos tmp.kratos-0.65.0.tgz -n gen \           # part 2
  -f ../../04-ory/01-14-running/helm/values.yaml --set kratos.automigration.enabled=false
kubectl create secret generic hydra-secrets -n auth --from-literal=dsn=... \
  --from-literal=secretsSystem="$(openssl rand -hex 16)" --from-literal=secretsCookie="$(openssl rand -hex 16)"
helm upgrade --install hydra tmp.hydra-0.65.0.tgz -n auth -f values-hydra-production.yaml   # part 3, three times
helm upgrade hydra tmp.hydra-0.65.0.tgz -n auth -f values-hydra-production.yaml --set hydra.config.ttl.access_token=10m
helm install hydra tmp.hydra-0.65.0.tgz -n hook -f values-hydra-production.yaml \             # part 5
  --set hydra.automigration.type=job --timeout 20s
kubectl apply -f <the same Secret with new values>                     # part 6
kubectl rollout restart deployment/hydra -n auth
```

Part 2 reuses the Kratos values from [[14 - Running and Debugging Kratos]] with the migration hook switched off, because a hook Job cannot complete without a node (part 5 shows exactly that).

Output (Helm v4.2.3, charts `hydra` and `kratos` 0.65.0, k3s v1.35.10+k3s1 API server in rootless Podman 5.4.2, captured 2026-11-29; a second run differed only in the random UIDs, secret hashes and checksums, and showed the same pattern of changes; after an unused TLS option was removed from `values-hydra-production.yaml`, a rerun on 2026-12-04 again showed the same pattern):

```text
charts hydra-0.65.0 and kratos-0.65.0: sha256 verified; v4.2.3+g43e8b7f
throwaway API server: https://127.0.0.1:22800, v1.35.10+k3s1, nodes: 0

== 1. Hydra chart with generated secrets: install, then two upgrades with identical values
  install    Secret uid 2ad0cde0 secretsSystem sha256 3fbae5abd863 | ReplicaSets 1, pod template checksum/*-secrets f0732e774aae
  upgrade 1  Secret uid 34ad5977 secretsSystem sha256 6b9809e3fc3c | ReplicaSets 2, pod template checksum/*-secrets 2d7ae03d2c76
  upgrade 2  Secret uid 392b19ab secretsSystem sha256 20404d01ccd6 | ReplicaSets 3, pod template checksum/*-secrets 9a9ea75a8a03
  Secret annotations: {"helm.sh/hook":"pre-install, pre-upgrade","helm.sh/hook-delete-policy":"before-hook-creation","helm.sh/hook-weight":"0","helm.sh/resource-policy":"keep"}

== 2. Kratos chart with generated secrets (values from demos/04-ory/01-14-running/helm, migration hook off)
  install    Secret uid 2a9c59e9 secretsCookie sha256 3f58e2df504b | ReplicaSets 1, pod template checksum/*-secrets 43463dab4df8
  upgrade 1  Secret uid 6f5efffd secretsCookie sha256 9ebe17cdf8db | ReplicaSets 2, pod template checksum/*-secrets 2862eb40400e

== 3. Hydra with an existing Secret and production values: install, two upgrades, one config change
  install    Secret uid 3ba1bc82 secretsSystem sha256 80d66b7654ab | ReplicaSets 1, pod template checksum/*-secrets none
  upgrade 1  Secret uid 3ba1bc82 secretsSystem sha256 80d66b7654ab | ReplicaSets 1, pod template checksum/*-secrets none
  upgrade 2  Secret uid 3ba1bc82 secretsSystem sha256 80d66b7654ab | ReplicaSets 1, pod template checksum/*-secrets none
  ttl 10m    Secret uid 3ba1bc82 secretsSystem sha256 80d66b7654ab | ReplicaSets 2, pod template checksum/*-secrets none

== 4. What the production values put into the cluster
  Deployment hydra: replicas=2 rollingUpdate={'maxSurge': 1, 'maxUnavailable': 0}
    init containers: [('hydra-automigrate', 'migrate sql -e --yes --config /etc/config/hydra.yaml')]
    startupProbe    /health/ready port 4445
    readinessProbe  /health/ready port http-admin
    livenessProbe   none
    topologySpread: [('kubernetes.io/hostname', 'DoNotSchedule')]
    terminationGracePeriodSeconds=60 automountServiceAccountToken=False
  PodDisruptionBudget hydra: {'maxUnavailable': 1, 'selector': {'matchLabels': {'app.kubernetes.io/instance': 'hydra', 'app.kubernetes.io/name': 'hydra'}}}
  CronJob hydra-janitor: schedule '0 */1 * * *'
  pods: 3 Pending (no nodes in this API-only cluster)

== 5. A migration Job hook that never completes blocks the release
  helm: Error: INSTALLATION FAILED: failed pre-install: resource Job/hook/hydra-automigrate not ready. status: InProgress, message: Job in progress
  helm: context deadline exceeded
  release status: failed
  jobs: hydra-automigrate Running
  deployments: 0

== 6. Changing the existing Secret does not restart anything by itself
  Secret edited    Secret uid 3ba1bc82 secretsSystem sha256 0c810e789714 | ReplicaSets 2, pod template checksum/*-secrets none
  rollout restart  Secret uid 3ba1bc82 secretsSystem sha256 0c810e789714 | ReplicaSets 3, pod template checksum/*-secrets none
```

### Reading the output

**Part 1: every upgrade replaces Hydra's secrets.** Three `helm upgrade --install` runs with identical values produced three Secrets with three different UIDs and three different `secretsSystem` values. Each time the pod template's checksum changed and Kubernetes created a new ReplicaSet, which in a cluster with nodes is a full rollout. Hydra's `secrets.system` encrypts its signing keys and signs opaque tokens, so after "upgrade 1" the new pods cannot decrypt the keys the old pods stored: the JWKS (JSON Web Key Set) endpoint returns 500 and every token issued before the upgrade is inactive (the effect of a changed system secret is shown in [[07 - Hydra JWKS and Key Rotation]] and step 6 of [[10 - Hydra Configuration, Database and Deployment]]). `helm.sh/resource-policy: keep` did not help: it only stops `helm uninstall` from deleting the Secret. This settles the question [[10 - Hydra Configuration, Database and Deployment]] left open, for Helm v4.2.3.

**Part 2: Kratos behaves the same.** One upgrade, one new `secretsCookie`, one new ReplicaSet. Every Kratos session cookie, and every recovery and verification code in flight, becomes invalid ([[11 - Kratos Configuration Walkthrough]]). This confirms live what [[14 - Running and Debugging Kratos]] derived from the templates.

> [!danger] Production-critical: never run an Ory chart with generated secrets
> With Helm v4.2.3 and charts 0.65.0, every `helm upgrade` of a release whose values contain no secrets replaces Kratos's cookie and cipher secrets and Hydra's system and cookie secrets with new random values and restarts the pods. For Kratos that logs everyone out. For Hydra it also makes the stored signing keys unreadable. Under GitOps, a reconcile that upgrades the release does the same without anyone typing a command. Provide an existing Secret (part 3), and back it up together with the database.

**Part 3: an existing Secret is stable.** The Secret kept its UID and value through two upgrades, and no new ReplicaSet appeared, because nothing in the pod template changed. Changing `ttl.access_token` changed the rendered ConfigMap, so `checksum/hydra-config` changed and a second ReplicaSet appeared: configuration changes roll the pods, which is what you want.

**Part 4: what HA looks like on the API server.** Two replicas, surge one and never fewer than two ready, a PDB that allows one voluntary eviction at a time, spread across nodes, readiness and startup on `/health/ready`, no liveness probe, no service-account token mounted. The init container runs the migration in every new pod. Three pods are `Pending`: the two replicas plus the surge pod from the `ttl` change, waiting for a node that this API-only cluster does not have.

**Part 5: a stuck migration blocks the release.** With `type: job`, Helm created the `hydra-automigrate` Job as a `pre-install` hook and waited for it. The Job never finished (here because there is no node, in real life because the database is unreachable, the DSN is wrong or a migration hangs on a lock), Helm gave up after the 20-second timeout, marked the release `failed`, and **never created the Deployment**. On an upgrade the same thing leaves the old pods running the old version, which is the safe outcome. The Job is left behind with `before-hook-creation`; read its logs before retrying.

**Part 6: editing the Secret restarts nothing.** Replacing `secretsSystem` in the existing Secret (here with a new value first and an old one second, the rotation format from [[08 - Session Loss After Deployment and Other Production Surprises]]) left the ReplicaSet count at 2: the running pods keep the old values in their environment until something restarts them. `kubectl rollout restart` added a pod-template annotation and created ReplicaSet 3. Pods that restart for unrelated reasons (a node drain, an out-of-memory kill) also pick up the new value, so after editing a Secret, restart deliberately and promptly, or you will run mixed secrets by accident.

## Upgrades without patch releases

Open-source Ory ships versions (v25.4.0 on 2025-11-07, v26.2.0 on 2026-03-20) and no patch releases in between. Ory's commercial builds receive "timely patches for known CVEs" ([[03 - Ory Network vs Self-Hosted vs Enterprise License]]). For a self-hoster this means two kinds of upgrade:

1. **Version upgrades** (v25.4.0 to v26.2.0): new features, new migrations, a changelog to read. Procedure: read the release notes, back up the database and the Secret, run the migration (hook Job or init container), roll the pods, run an end-to-end check, and keep the backup until you are sure. [[10 - Databases, Migrations and Backups]] runs this drill and checks whether the old version survives the new schema.
2. **Security rebuilds** of the version you run: the same Ory code with a newer Go toolchain, newer dependencies or a newer base image. Nobody ships these for open source, so you build them. That is the second demo.

## Seeing it, part 2: what is inside the official images, and a patched rebuild

A CVE (Common Vulnerabilities and Exposures entry) is a published security flaw with an identifier. The Go vulnerability database (`vuln.go.dev`) maps such flaws to Go modules and to the vulnerable functions, and `govulncheck`, the Go team's scanner, reports which of them a program can reach. In **binary mode** it inspects a compiled executable and reports advisories whose vulnerable symbols are present in it. In **source mode** it builds a call graph from the source and reports only vulnerabilities your code actually calls. Binary mode is cruder, but it works on an image you did not build.

`demos/07-ops/09-kubernetes/image-patch.sh`:

1. Pulls `oryd/hydra`, `oryd/kratos` and `oryd/keto` at `v26.2.0`, copies the binaries out, and prints the base image, the Go version and build flags embedded in each binary (`go version -m`), and the image creation date.
2. Runs `govulncheck` v1.10.0 in binary mode on each.
3. Clones Hydra at the `v26.2.0` tag, runs source mode, raises every module with a called vulnerability to at least its fixed version (OpenTelemetry modules together, because they are released in lockstep), runs a few packages' unit tests, and builds a static binary with the current Go toolchain (`CGO_ENABLED=0`, no `sqlite` tag, since production uses PostgreSQL).
4. Builds an image the way Hydra's own `.docker/Dockerfile-distroless-static` does, then migrates a PostgreSQL 18.7 database with it, starts it, and runs a `client_credentials` grant and an introspection as a smoke test.

`Dockerfile.patched`:

```dockerfile
# Same shape as .docker/Dockerfile-distroless-static in the Hydra repository at v26.2.0.
FROM gcr.io/distroless/static-debian12:nonroot
COPY hydra /usr/bin/hydra
EXPOSE 4444 4445
ENTRYPOINT ["hydra"]
CMD ["serve", "all"]
```

The dependency step, which is the part worth copying (condensed from `image-patch.sh`: output redirections and the later steps are left out):

```bash
"$VC" -format json ./... > ../tmp.src-before.json      # source mode on the v26.2.0 tag
BUMPS=$(python3 -I - ../tmp.src-before.json <<'EOF'    # module@fixed_version for every called finding
...
EOF
)
for b in $BUMPS; do  # raise each module to at least its fixed version, never downgrade
  cur=$(go list -m -f '{{.Version}}' ${b%@*})
  [ "$(printf '%s\n%s\n' "${cur#v}" "${b#*@v}" | sort -V | head -1)" = "${b#*@v}" ] && continue
  go get $b >/dev/null 2>&1 || { echo "  go get $b failed"; exit 1; }
done
go mod tidy
CGO_ENABLED=0 go build -trimpath -buildvcs=false -o ../tmp.bin/hydra-patched \
  -ldflags "-X github.com/ory/hydra/v2/driver/config.Version=v26.2.0-patched -X github.com/ory/hydra/v2/driver/config.Commit=$(git rev-parse HEAD)" .
"$VC" -format json ./... > ../tmp.src-after.json     # source mode again on the bumped tree
go test -count=1 -tags sqlite,json1 ./x/ ./jwk/ ./fosite/token/... ./fosite/handler/oauth2/
```

Output (Go 1.27.4, govulncheck v1.10.0 with the database updated 2026-11-24, rootless Podman 5.4.2, PostgreSQL 18.7, captured 2026-11-29; a second run was identical apart from the access token):

```text
== 1. What the official images contain
  DB: https://vuln.go.dev
  DB updated: 2026-11-24 15:56:00 +0000 UTC
  hydra: base Alpine Linux v3.21 3.21.6 | binary go1.26.0 -tags=sqlite,hsm,json1 CGO_ENABLED=1 | created 2026-03-20T13:05:43Z
  kratos: base Alpine Linux v3.20 3.20.0 | binary go1.26.0 -tags=sqlite,hsm,json1 CGO_ENABLED=1 | created 2026-03-20T13:49:31Z
  keto: base Alpine Linux v3.21 3.21.6 | binary go1.26.0 -tags=sqlite,hsm,json1 CGO_ENABLED=1 | created 2026-03-20T14:13:13Z

== 2. govulncheck on the official binaries (binary mode: symbols present in the executable)
  hydra: 95 advisories with vulnerable symbols: stdlib 47, modules 48 (golang.org/x/crypto 17, golang.org/x/net 7, go.opentelemetry.io/otel/... 6, github.com/docker/docker 5, google.golang.org/grpc 4, github.com/jackc/pgx/v5 3, golang.org/x/mod 2, golang.org/x/text 2, github.com/go-jose/go-jose/v3 1, github.com/jackc/pgproto3/v2 1)
  kratos: 98 advisories with vulnerable symbols: stdlib 47, modules 51 (golang.org/x/crypto 17, golang.org/x/net 7, go.opentelemetry.io/otel/... 6, github.com/docker/docker 5, google.golang.org/grpc 4, github.com/jackc/pgx/v5 3, golang.org/x/mod 2, golang.org/x/text 2, github.com/go-jose/go-jose/v3 1, github.com/gorilla/websocket 1, github.com/jackc/pgproto3/v2 1, github.com/slack-go/slack 1, go.mongodb.org/mongo-driver 1)
  keto: 94 advisories with vulnerable symbols: stdlib 47, modules 47 (golang.org/x/crypto 17, golang.org/x/net 7, go.opentelemetry.io/otel/... 6, github.com/docker/docker 5, google.golang.org/grpc 4, github.com/jackc/pgx/v5 3, golang.org/x/mod 2, golang.org/x/text 2, github.com/jackc/pgproto3/v2 1)

== 3. Rebuild Hydra from the v26.2.0 tag: current Go, dependency bumps from govulncheck
  source commit 0b84568, go.mod says go 1.26
  source mode, before: 21 advisories with vulnerable symbols: stdlib 0, modules 21 (golang.org/x/net 10, go.opentelemetry.io/otel/... 5, golang.org/x/text 2, google.golang.org/grpc 2, github.com/go-jose/go-jose/v3 1, github.com/jackc/pgx/v5 1)
  go get github.com/go-jose/go-jose/v3@v3.0.5 github.com/jackc/pgx/v5@v5.9.2 go.opentelemetry.io/otel@v1.47.0 go.opentelemetry.io/otel/exporters/otlp/
    otlptrace@v1.47.0 go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp@v1.47.0 go.opentelemetry.io/otel/exporters/zipkin@v1.47.0 go.opentel
    emetry.io/otel/sdk@v1.47.0 go.opentelemetry.io/otel/trace@v1.47.0 golang.org/x/net@v0.62.0 golang.org/x/text@v0.41.0 google.golang.org/grpc@v1.83.1
  source mode, after:  0 advisories with vulnerable symbols: stdlib 0, modules 0 ()
  unit tests of a few packages after the bump:
    FAIL github.com/ory/hydra/v2/x
    ok github.com/ory/hydra/v2/jwk
    ok github.com/ory/hydra/v2/fosite/token/hmac
    ok github.com/ory/hydra/v2/fosite/token/jwt
    ok github.com/ory/hydra/v2/fosite/handler/oauth2
    first panic: panic: pbkdf2: keyLength must be larger than 0 [recovered, repanicked]
  patched binary: go1.27.4, binary mode: 1 advisories with vulnerable symbols: stdlib 0, modules 1 (github.com/jackc/pgproto3/v2 1)

== 4. Build the patched image (Ory's own distroless Dockerfile shape) and smoke-test it on PostgreSQL 18.7
  image localhost/hydra:v26.2.0-patched: user 65532, Version: v26.2.0-patched
  migrate: Successfully applied migrations
  /health/ready: {"status":"ok"}  /admin/version: {"version":"v26.2.0-patched"}
  client_credentials token: ory_at_yyB...  introspection active: True
```

### Reading the output

**Block 1: eight months old.** All three images were built on 2026-03-20 with Go 1.26.0. Go has published eleven 1.26 patch releases since (1.26.1 to 1.26.11) and the 1.27 line (the Go download index, `go.dev/dl/?mode=json`, read 2026-11-29). The bases are Alpine 3.21.6 for Hydra and Keto and Alpine **3.20.0** for Kratos. Alpine's release page gives 2026-04-01 as the end of support for 3.20 and 2026-11-01 for 3.21 ([Alpine releases](https://alpinelinux.org/releases/), read 2026-11-29), so on the date of this capture both bases are past their end of support. Every image is built with CGO and the `sqlite,hsm,json1` tags.

**Block 2: what binary mode sees.** 94 to 98 advisories per image, about half in the Go standard library (fixed by newer Go releases) and half in modules: `golang.org/x/crypto` and `x/net`, OpenTelemetry, gRPC, the PostgreSQL driver `pgx`, `go-jose`. These numbers overstate the risk: binary mode counts a vulnerable function if it is linked in, not whether Hydra ever calls it in a way an attacker controls. They do not understate the maintenance problem: the binaries will not get better by themselves.

**Block 3: source mode is more precise, and bumps have consequences.** Run with Go 1.27.4, source mode found 21 advisories that Hydra's code actually calls, all in modules (the standard-library ones disappear because the scan uses the current toolchain's standard library, which is also what the rebuild uses). After raising eleven modules to their fixed versions, source mode reported none. But one test package failed: `TestHasher` in `x/` panicked with "pbkdf2: keyLength must be larger than 0". The newer `golang.org/x/crypto` (pulled in by `x/net`) refuses a key length of zero, and that test builds its hasher with an empty configuration. Hydra's real configuration sets `KeyLength: 32` (`driver/config/provider.go`), and the smoke test, which hashes and verifies a client secret, passed. The lesson is not this particular failure but the category: **a dependency bump is a code change**, and you own its testing. Run the full test suite, not five packages, before shipping a rebuild.

The patched binary still carries one advisory in binary mode, in `github.com/jackc/pgproto3/v2`, for which the database lists no fixed version and which source mode did not report as called.

> [!info] Standard versus implementation
> The build uses `-buildvcs=false`. Without it, a build from a modified checkout records a pseudo-version such as `v2.0.0-20260320110106-0b84568fffcc+dirty`, and binary mode then matched GO-2026-4807 (CVE-2026-33504, "Ory Hydra has a SQL injection via forged pagination tokens", [vuln.go.dev](https://vuln.go.dev/ID/GO-2026-4807.json), read 2026-11-29) against it, although the fix is the v26.2.0 commit itself. This was observed while preparing the demo. It also means that the advisory affects every Hydra release before v26.2.0: do not run older versions.

**Block 4: the rebuild works.** The distroless image runs as UID 65532 (the same non-root user as Ory's Alpine images), reports `v26.2.0-patched`, applied the migrations, became ready and issued and introspected a token against PostgreSQL 18.7.

> [!warning] Trap: a rebuild is a fork
> Your patched image is no longer the artefact Ory tested. Pin the exact module versions in the build, keep the build script in version control, run the full test suite, label the image clearly (`v26.2.0-patched-YYYYMMDD`), and rebase onto the next Ory version as soon as it exists. If that is more than you can maintain, Ory's commercial patching is the alternative ([[03 - Ory Network vs Self-Hosted vs Enterprise License]]).

## How it looks in Ory

- **Charts.** `ory/kratos`, `ory/hydra`, `ory/keto` and `ory/oathkeeper` at 0.65.0 (`appVersion: v26.2.0`) from `https://k8s.ory.sh/helm/charts`. There is no Ory chart for Polis. Each chart takes `secret.enabled: false` with `secret.nameOverride` for an existing Secret; the expected keys are listed in [[14 - Running and Debugging Kratos]] (Kratos), [[10 - Hydra Configuration, Database and Deployment]] (Hydra) and [[08 - Keto APIs, Deployment and Testing]] (Keto, which reads only `dsn` from the Secret).
- **Images.** `oryd/<service>:v26.2.0` (Alpine) and `oryd/<service>:v26.2.0-distroless` exist on Docker Hub (tag list read 2026-11-29). Both are from 2026-03-20.
- **Health.** `/health/alive` (process up) and `/health/ready` (database reachable, no pending migrations) on every Ory service. Prefer `/health/ready` for readiness.
- **Migrations.** `kratos migrate sql up`, `hydra migrate sql up`, `keto migrate up`; the Kratos and Hydra charts call the deprecated `migrate sql` spelling, which still works.
- **Commercial.** Zero-downtime migrations and patched builds belong to Ory's commercial offerings ([[03 - Ory Network vs Self-Hosted vs Enterprise License]]).

## In the homelab

The homelab runs MicroK8s 1.35 on two nodes with Flux. What this chapter means for the capstone deployment ([[06 - Deploying Kratos and Hydra with Flux]]), read from the repository at `~/github/lab` without changing anything:

- **Secrets.** Homelab apps already read Secrets created outside Git, and `todo.md` lists "Key vault, then move every secret onto it". The Ory charts must use `secret.enabled: false`. Flux's helm-controller performs upgrades, so a chart-generated secret would be replaced whenever Flux upgrades the release.
- **Two nodes.** Topology spread with `DoNotSchedule` and two replicas puts one replica on each node; `maxSurge: 1` with `maxSkew: 1` still schedules the surge pod. The homelab's CloudNativePG operator uses `maxSurge: 0` because its required anti-affinity leaves no room for a third pod on two nodes (`infrastructure/controllers/cnpg.yaml`); with topology spread instead of required anti-affinity, Ory does not need that.
- **Images.** The homelab's own images come from GitHub Container Registry with Flux image automation (`apps/homelab/exposed_sites/automation/image-automation.yaml`). A patched Ory image could follow the same path.

Decisions for you, each with its trade-offs:

| Decision | Options | Pros | Cons |
|---|---|---|---|
| Where the Ory Secrets come from | Created by hand with `kubectl`; encrypted in Git with SOPS (a tool that encrypts values inside YAML files) and Flux's decryption; a secrets operator backed by the planned key vault | By hand: nothing new to run. SOPS: secrets versioned with the rest of Git. Operator: matches the key-vault plan, central rotation | By hand: not reproducible, easy to lose. SOPS: key management for the SOPS key itself. Operator: another component that must be up before Ory starts |
| Which images to run | Official `oryd/*:v26.2.0`; official `-distroless`; your own patched rebuild in GHCR | Official: zero effort, what Ory tested. Distroless: smaller attack surface. Rebuild: current Go and dependencies | Official: eight-month-old Go and dependencies, Alpine past end of support. Rebuild: you own testing and every future rebuild |
| Migration style | `type: job` (hook) or `type: initContainer` | Job: one migrator, a failure stops the release cleanly | Init container: works without hooks, but every new pod migrates, and concurrent migrators are possible at first install |

## Failure modes

| Symptom | Likely cause |
|---|---|
| Everyone logged out, Hydra JWKS 500, all tokens inactive after a routine `helm upgrade` or Flux reconcile | Chart-generated secrets, replaced by the `pre-upgrade` hook on every upgrade |
| A rotated secret works on some pods and not others | Existing Secret edited without `kubectl rollout restart`; pods restarted for other reasons picked up the new value |
| `helm upgrade` fails with "failed pre-upgrade ... Job ... not ready", old pods still running | Migration Job cannot finish: database unreachable, wrong DSN, image pull failure or a lock |
| New pods stuck in `Init:CrashLoopBackOff` | `type: initContainer` migration failing; read the init container's logs |
| Pods in the Service while the database is down | Readiness probe on `/health/alive` (the chart default) |
| A node drain takes login down | One replica, no PDB, or both replicas on one node |
| Emails delayed after a node failure | The single courier pod is being rescheduled; messages wait in the database |
| Security scanner flags dozens of CVEs in the Ory images | Expected for images built in March 2026 with Go 1.26.0; rebuild or buy patched builds |
| Rebuilt image fails tests or behaves differently | A dependency bump changed behaviour; triage before shipping |

## Debugging

- **Is the Secret the one you think?** `kubectl get secret <name> -o jsonpath='{.metadata.uid} {.metadata.creationTimestamp}'` before and after an upgrade. A new UID means it was recreated.
- **Did the pods pick it up?** Compare the pod's start time with the Secret's last change; `kubectl rollout history deployment/<name>` shows which revisions exist.
- **Why did the release fail?** `helm status <release>` and `helm history <release>`; then `kubectl logs job/<release>-automigrate` or the init container's logs.
- **Which pods serve traffic?** `kubectl get endpointslices -l kubernetes.io/service-name=<service>` lists ready endpoints; compare with `kubectl get pods`.
- **What is in the image?** Copy the binary out and run `go version -m`; it prints the Go version, build tags and every module version.
- **Is a CVE reachable?** `govulncheck` in source mode against the tag you run, with the toolchain you build with.

## When to use which approach

| Situation | Approach |
|---|---|
| Any shared or long-lived cluster | Existing Secret, `secret.enabled: false`, two or more replicas, PDB, topology spread, readiness on `/health/ready` |
| Helm or Flux with hooks available | `automigration.type: job` |
| A tool that cannot run Helm hooks | `automigration.type: initContainer`, first install with one replica |
| Rotating a secret | Edit the Secret with new value first and old value kept, `kubectl rollout restart`, later remove the old value and restart again ([[08 - Session Loss After Deployment and Other Production Surprises]]) |
| Lab or demo | Official images |
| Internet-facing production on open source | Rebuilt images from the release tag with a tested pipeline, or commercial patched builds |

## Key takeaways

- Every long-running Ory process is stateless; state lives in the database and the secrets, so those are what deployments must protect.
- With Helm v4.2.3 and the 0.65.0 charts, every upgrade of a release without supplied secrets creates new random secrets and rolls the pods. Always provide an existing Secret.
- Configuration changes roll the pods through checksum annotations; edits to an existing Secret do not, so restart deliberately after rotating.
- A migration hook Job that cannot finish stops the release before the Deployment changes; an init container migrates in every new pod.
- HA is ordinary Kubernetes practice (replicas, PDB, spread, readiness on `/health/ready`) plus the singleton courier and the database as the real single point of failure.
- Open-source Ory has no patch releases. The v26.2.0 images are built with Go 1.26.0 on Alpine bases now past end of support, and govulncheck reports 94 to 98 advisories in them in binary mode.
- Rebuilding from the tag with current Go and fixed modules is straightforward, but a dependency bump is a code change: test it.

## Common misconceptions

- **"`helm.sh/resource-policy: keep` keeps my generated secret."** It only survives `helm uninstall`; the hook replaces it on every upgrade.
- **"Editing a Secret updates the running pods."** Environment variables are fixed at container start; nothing restarts until you restart it.
- **"`/health/alive` is a fine readiness probe."** It stays green without a database.
- **"More replicas make the courier faster."** The chart runs exactly one courier.
- **"A vulnerability scanner count is the risk."** Binary-mode counts include code that is linked but never reached; source mode on the tag is more precise.
- **"Bumping dependencies to fixed versions is always safe."** The demo's bump broke a test; only the test suite tells you.

## Self-check questions

1. In demo part 1, three upgrades produced three ReplicaSets. Why, when the values never changed?
2. Name the three ways to give an Ory chart its secrets and the upgrade behaviour of each.
3. Why did part 6 need `kubectl rollout restart`, while part 3's `ttl` change rolled the pods without it?
4. What did Helm do when the migration Job could not complete, and why is that the safe outcome during an upgrade?
5. Why is `/health/ready` a better readiness probe than `/health/alive` for Ory, and why is there no liveness probe?
6. Why are the binary-mode and source-mode counts in the image demo so different?
7. The rebuilt Hydra failed one unit test but passed the smoke test. What do you do before shipping it?

> [!success]- Answers
> 1. The chart's Secret template calls `randAlphaNum 32` on every render and the Secret is a `pre-upgrade` hook with `before-hook-creation`, so each upgrade deleted it and created a new one with new values. The pod template's `checksum/hydra-secrets` annotation changed with it, and a changed pod template triggers a rollout.
> 2. Chart-generated (new random values on every upgrade, stored in Helm's release history), in the values file (stable, but in your values and Helm's history), existing Secret with `secret.enabled: false` and `secret.nameOverride` (stable, never touched by Helm).
> 3. A rollout happens only when the pod template changes. The `ttl` change altered the rendered ConfigMap and so the `checksum/hydra-config` annotation. The chart cannot see an existing Secret, so editing it changes nothing in the template; `rollout restart` adds an annotation to force one.
> 4. It marked the release failed after the timeout and never applied the Deployment. During an upgrade that leaves the old, working version serving instead of starting new code against a half-migrated or unmigrated schema.
> 5. `/health/ready` checks the database connection and pending migrations, so a pod that cannot reach the database leaves the Service. `/health/alive` only says the process runs. A liveness probe on either would restart pods whose database is down, which does not fix the database and adds churn.
> 6. Binary mode counts advisories whose vulnerable functions are linked into the executable; source mode builds a call graph and counts only those Hydra's code calls. Binary mode also includes standard-library advisories for Go 1.26.0, which disappear in a source scan run with the newer toolchain.
> 7. Find out why it fails (here, a newer `x/crypto` rejects key length 0 used only by the test's configuration), confirm the production path (`KeyLength: 32`) is unaffected, fix or document the test, and run the full test suite and an end-to-end check before tagging the image.

## Exercises

1. Run `helm-lifecycle.sh` against the [[Lab 00 - Environment Setup]] cluster with a real PostgreSQL and watch the pods during each upgrade. Log in with a Kratos session before part 2's upgrade and check it afterwards.
2. Add `hydra.config.secrets.system` to `values-hydra-defaults.yaml`, rerun part 1, and confirm the Secret UID still changes but the value does not. What does that tell you about the hook?
3. Write a Kubernetes NetworkPolicy for Hydra's admin port, modelled on the Keto one in [[08 - Keto APIs, Deployment and Testing]].
4. Extend `image-patch.sh` to Kratos and Keto. Which tests fail after their bumps?
5. Change `Dockerfile.patched` to use Alpine 3.24 and the same `nonroot` user as Ory's Alpine Dockerfile. Compare image sizes and package counts.
6. Drain one node of a two-node cluster running the production values and record whether any request fails.

## What changed in your mental model?

Before: deploying Ory on Kubernetes is installing a chart, and upgrades are bumping a version. After: the chart is the easy part; the secrets and the database are the deployment. Helm hooks replace generated secrets on every upgrade, Kubernetes restarts pods only when their template changes, migrations run while old code keeps serving, and "upgrade" also means rebuilding the version you already run, because open source receives no patch releases.

## Can you explain this to a teammate?

A teammate says "the Hydra chart generates the secrets, so we don't need to manage them". Using parts 1 and 3 of the demo, explain in two minutes what will happen on the next Flux reconcile that upgrades the release, and what to change.

## Red-team this design

> Kratos and Hydra are deployed by Flux from the Ory charts with values committed to Git. The values contain no secrets "because the chart generates them". Each service runs one replica "because it is stateless and restarts fast". Readiness uses the chart default. Migrations run as init containers. Secret rotation is done by editing the Secret in the cluster. The team runs the official `v26.2.0` images and plans to "upgrade when Ory releases the next version".

What can go wrong?

> [!success]- Discussion
> - **Generated secrets under Flux:** every upgrade replaces them; Kratos logs everyone out and Hydra cannot decrypt its keys. Use existing Secrets.
> - **One replica:** every node drain, eviction or rollout interrupts login, and nothing stops a drain without a PDB. Run two with a PDB and topology spread.
> - **Default readiness:** pods without a database stay in the Service and return 500s instead of being taken out.
> - **Init containers with more replicas later:** each new pod migrates; at first install several may migrate at once. Prefer the hook Job.
> - **Editing Secrets in place:** running pods keep old values; pods that restart for other reasons take the new one, giving mixed secrets. Restart deliberately, using the two-step rotation.
> - **Waiting for the next release:** the images carry Go 1.26.0 and dependencies with dozens of published advisories, on Alpine bases past end of support. Rebuild from the tag with a tested pipeline, or buy patched builds.

## Common interview and system-design question

*"How do you operate a self-hosted identity provider on Kubernetes so that deploys are invisible to users?"* A strong answer separates stateless processes from state; supplies secrets from outside the chart and explains why generated secrets break on upgrade; explains which changes roll pods and how to restart after rotating; gates rollouts on migrations with a backup first; runs at least two replicas with a disruption budget, spread across nodes, readiness on a dependency-checking endpoint; keeps admin APIs internal; and has a plan for security fixes when the upstream project ships no patch releases (rebuilds with a tested pipeline or a commercial patch stream). Strong candidates validate manifests against a real API server and never let a script inherit the default kube context.

## What to build next

Do exercise 1 on the Lab 00 cluster, then read [[10 - Databases, Migrations and Backups]], which tests what the old version does while the migration runs and drills a restore.

**Next:** [[10 - Databases, Migrations and Backups]]
