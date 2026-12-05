#iam-ory #capstone

# Deploying Kratos and Hydra with Flux

> [!abstract] What you will learn
> - How Kratos and Hydra v26.2.0 fit into the homelab's GitOps repository as one Flux-managed folder: a `HelmRepository`, two `HelmRelease` objects for charts `ory/kratos` and `ory/hydra` 0.65.0, CloudNativePG databases, NetworkPolicies for the unauthenticated admin ports, and an `HTTPRoute` for the auth host.
> - How to keep undecided choices out of the base: every decision that changes a manifest (auth host and cookie domain, identity schema, migration style, database layout) is a Kustomize component, and you pick one per decision.
> - Why the Secrets are created outside Git, and a secrets script in the lab's own style that you run before the first reconcile, with the other sources of secrets as options.
> - A captured validation without any real cluster: every component built and server-side dry-run against a throwaway Kubernetes 1.35 API server with the Flux, CloudNativePG and Gateway API definitions, the secrets script run twice, and Kratos and Hydra booted with the rendered configuration against PostgreSQL 18.7.
> - What the validation cannot show (pods never run, so probes and NetworkPolicy enforcement are untested) and the checks you do after applying.
> - Every manual step, in order, as a list of action items, and the deployment decisions that remain yours.

## The problem

Chapters 01 to 05 designed the platform. This chapter turns it into files that Flux applies, which is where several verified hazards from earlier modules become concrete:

- Ory's charts generate random secrets when you supply none, and every `helm upgrade` replaces them, logging everyone out and making Hydra's stored signing keys unreadable ([[09 - Running Ory on Kubernetes]], captured live with Helm v4.2.3). Under Flux, any upgrade of the release does that without a person typing a command.
- The Kratos and Hydra admin APIs have no authentication. Anything that can reach port 4434 can export password hashes; anything that can reach port 4445 can create OAuth clients and mint tokens ([[02 - Capstone Architecture Options and Trust Boundaries]], step C).
- The Kratos chart's courier logs at `trace` by default, which logs every one-time code it sends ([[14 - Running and Debugging Kratos]]).
- Ory's migrator has no lock, and Kratos v25.4.0 to v26.2.0 was not zero-downtime ([[10 - Databases, Migrations and Backups]]).

At the same time, most of the design is still undecided: the auth hostname and cookie domain (chapter 02 D3), the identity schema (chapter 03 D1), the database layout (chapter 03 D8), the migration style. The manifests must not pick for you. This chapter writes a base that contains only what every option shares, plus one Kustomize component per option, validates all of them, and lists what you apply by hand.

> [!danger] Production-critical
> Nothing in this chapter was applied to the homelab. The default kube context on this machine is the real cluster; every command in the demo runs against a throwaway API server with its own kubeconfig, and the script refuses to continue if that kubeconfig points anywhere else. Applying is yours, in the order given in "In the homelab".

## What gets deployed

```mermaid
flowchart TB
    subgraph Git["Lab repository, apps/homelab/identity"]
        HR["HelmRepository ory (flux-system)"]
        KHR["HelmRelease kratos"]
        HHR["HelmRelease hydra"]
        NP["NetworkPolicies"]
        RT["HTTPRoute auth host (components A, B)"]
        DB["CloudNativePG Database (and Cluster in option C)"]
        CM["ConfigMap kratos-identity-values (schema component)"]
    end
    subgraph OutsideGit["Created by you, outside Git"]
        SK["Secret kratos-secrets"]
        SH["Secret hydra-secrets"]
        SP["Secrets pg-kratos, pg-hydra"]
    end
    subgraph Cluster["What the charts render in namespace identity"]
        KD["Deployment kratos x2, StatefulSet kratos-courier x1, CronJob kratos-cleanup"]
        HD["Deployment hydra x2, CronJob hydra-janitor"]
        MJ["Migration: hook Job or initContainer"]
        SV["Services kratos-public, kratos-admin, hydra-public, hydra-admin"]
    end
    HR --> KHR
    HR --> HHR
    CM --> KHR
    KHR --> KD
    HHR --> HD
    KHR --> MJ
    HHR --> MJ
    SK --> KD
    SH --> HD
    SP --> DB
```

| Object | Where it comes from | Why it is there |
|---|---|---|
| `Namespace identity` | Base | Its own namespace, so the list of people who can create pods next to `secrets.system` stays short ("anyone who is authorized to create a Pod in a namespace can use that access to read any Secret in that namespace", Kubernetes Secrets documentation, quoted in [[09 - Running Ory on Kubernetes]]) |
| `HelmRepository ory` | Base | `https://k8s.ory.sh/helm/charts`, in `flux-system` like every other repository in the lab |
| `HelmRelease kratos`, `HelmRelease hydra` | Base plus components | Charts 0.65.0, `appVersion` v26.2.0 |
| `NetworkPolicy` x4 | Base (a fifth in options C and the separate database) | Admin ports reachable only by named callers (requirement N4) |
| `HTTPRoute auth` | Auth-host components A and B | Routes the auth host's public paths on Envoy Gateway's existing HTTPS listener |
| `Database` (and a `Cluster`) | Database components | Databases `kratos` and `hydra` with role-named schemas |
| `ConfigMap kratos-identity-values` | Schema components | The identity schema and login methods, merged into the Kratos values by Flux |
| Secrets | `scripts/16-ory-secrets.sh`, outside Git | Never generated by the charts |

The login and consent UI (`identity-ui` in the route and the NetworkPolicies) is not deployed here: whether it is the reference UI or your own is still open ([[13 - Building a Frontend for Kratos]]). Until it exists, requests to `/ui/` fail at the gateway.

## The base: decisions-free manifests

The base follows the lab's conventions, read from `apps/homelab/airflow/helmrelease.yaml` and `infrastructure/controllers/cnpg.yaml`: the `HelmRepository` lives in `flux-system`, the `HelmRelease` uses `interval: 30m`, a `timeout`, a quoted chart version and `remediation: { retries: 3 }` for install and upgrade, and images are pinned by digest. The Kratos release, shortened:

```yaml
spec:
  chart:
    spec:
      chart: kratos
      version: "0.65.0"
      sourceRef: { kind: HelmRepository, name: ory, namespace: flux-system }
  install:
    remediation: { retries: 3 }
  upgrade:
    remediation: { retries: 3 }
  valuesFrom:
    - kind: ConfigMap
      name: kratos-identity-values
      valuesKey: values.yaml
      optional: false
  values:
    image:
      tag: "v26.2.0@sha256:2a13bb8d362c7a7ae33bd7c0f5168aee46921f15c916a06346db91c06dc76643"
    secret:
      enabled: false
      nameOverride: kratos-secrets
    replicaCount: 2
    deployment:
      extraArgs: ["--sqa-opt-out"]
      customReadinessProbe:
        httpGet: { path: /health/ready, port: http-admin }
    statefulSet:
      log: { level: info, format: json }
      extraArgs: ["--sqa-opt-out"]
    cleanup:
      enabled: true
    kratos:
      config:
        log: { level: info, format: json, leak_sensitive_values: false }
        ciphers:
          algorithm: xchacha20-poly1305
        oauth2_provider:
          url: http://hydra-admin.identity.svc.cluster.local:4445
        selfservice:
          flows:
            registration:
              enabled: false # DECISION chapter 01 D2 and chapter 07
```

Line by line, with the reason for each:

- **`secret.enabled: false` with `nameOverride`.** The chart then renders no Secret and reads `dsn`, `secretsDefault`, `secretsCookie` and `secretsCipher` from `kratos-secrets`; Hydra reads `dsn`, `secretsSystem` and `secretsCookie` from `hydra-secrets` ([[14 - Running and Debugging Kratos]], [[10 - Hydra Configuration, Database and Deployment]]).
- **Image pinned by digest.** `sha256:2a13bb8d...` (Kratos) and `sha256:ff67c7fb...` (Hydra) are the multi-architecture index digests that Docker Hub returned for the `v26.2.0` tags on 2026-11-29 (`Docker-Content-Digest` of a manifest-list request). The chart builds the image reference as `repository:tag`, so `tag: "v26.2.0@sha256:..."` yields a pinned reference, the same trick the lab's Airflow release uses for its sidecar images. Which image to run at all is a decision (D6 below).
- **`--sqa-opt-out`.** Turns off Ory's usage telemetry for the Kratos server and courier through the chart's `extraArgs`. The Hydra chart has no `extraArgs`, so the Hydra release sets the whole `hydra.customArgs` list to the chart's default arguments plus the flag.
- **Courier `log.level: info`.** The chart default is `trace`, and environment variables beat the configuration file, so Kratos's own `log.level` does not reach the courier.
- **Log level spellings.** `info` is valid for both; for less noise, Kratos accepts only `warning` and Hydra only `warn`, and a wrong spelling stops the process ([[06 - Ory CLI, API and Config Cheatsheet]]). `leak_sensitive_values: false` is set explicitly.
- **`ciphers.algorithm: xchacha20-poly1305`.** The default stores upstream provider tokens unencrypted; this must be set before GitHub sign-in stores any token ([[07 - Social Sign-In and Account Linking]]). It needs a `secretsCipher` of exactly 32 characters, which the script guarantees.
- **Readiness on `/health/ready`, two replicas, a PDB, topology spread, surge 1 and unavailable 0.** The high-availability settings from [[09 - Running Ory on Kubernetes]], fitted to the homelab's two nodes. Their cost (memory, a second pod on each node) is decision D5.
- **`maester.enabled: false` for Hydra.** hydra-maester would manage OAuth clients from custom resources with admin-API access; off until chapter 03 D7 decides where clients live.
- **Hydra hardening.** `oauth2.pkce.enforced: true`, `strategies.scope: exact`, `clients.http.disallow_private_ip_ranges: true` and `user_code.entropy_preset: medium` carry the Module 03 and 04 open items into the base, as chapter 03's candidate did. Token formats and lifetimes (chapter 04 D2 and D6) and `urls.identity_provider.url` (chapter 05 D1) are left at Hydra's defaults and marked `DECISION`.
- **Hydra without TLS settings.** Hydra serves plain HTTP behind Envoy without `serve.tls.allow_termination_from`: its TLS enforcement middleware runs only when `serve.<public|admin>.tls.enabled` is true (`publicServer` and the admin server in `cmd/server/handler.go`, `EnforceTLSRequests` in `oryx/tlsx/termination.go`). The boot test shows Hydra answering plain HTTP without `--dev`.

Values that belong to an open decision appear in the YAML as comments starting with `DECISION`, naming the decision. Kratos's session lifetimes (chapter 03 D5) are one of them: until you choose, Kratos's defaults apply (24 hours, persistent cookie, no idle timeout).

### How Flux combines the schema values

The identity schema and login methods arrive through `valuesFrom` from the ConfigMap that a schema component generates. Flux's HelmRelease documentation (read 2026-11-29) says the referenced values "are merged in the order given, with the later values overwriting earlier", "and then inline values overwriting those". The validation reproduces that order by passing the ConfigMap's document and then `spec.values` to `helm template` as two `-f` files. Because the HelmRelease refers to the ConfigMap by name, the component disables Kustomize's name-suffix hash (`generatorOptions.disableNameSuffixHash: true`).

## Decisions as components

A Kustomize component is a reusable set of patches and resources that an overlay includes with `components:`. Each decision that changes manifests is one directory; you include exactly one per decision.

| Decision | Component | What it changes |
|---|---|---|
| Chapter 02 D3: auth host and cookie domain | `auth-host-a-host-only` | Kratos `base_url` `https://auth.lab.sanskararora.in/`, no cookie domain, return URLs for the auth UI and the OIDC tools; Hydra issuer and UI URLs; the `HTTPRoute` |
| | `auth-host-b-lab-cookie` | As A, plus `session.cookie.domain: lab.sanskararora.in` and return URLs for the gateway-protected tools (needed by forward-auth, chapter 02 D1 B or C) |
| | `auth-host-c-public` | `auth.sanskararora.in`, cookie domain `sanskararora.in`, public and LAN return URLs, a NetworkPolicy allowing cloudflared, and the tunnel routes for `Pulumi.lab.yaml` as a text file; no `HTTPRoute` (the tunnel bypasses Envoy) |
| Chapter 03 D1: identity schema | `schema-s1-email`, `schema-s2-github-passkeys`, `schema-s3-username` | The schema file and `identity.schemas`; password method on (minimum length 15, breach check with `ignore_network_errors: false`) for S1 and S3, off for S2. Codes, TOTP, passkeys and GitHub come with [[07 - Federating GitHub]], because they need decisions of their own (passkey RP ID, mail sender, GitHub app) |
| Migration style (open item from [[10 - Databases, Migrations and Backups]]) | `migration-job`, `migration-init-container` | `automigration.type` for both releases |
| Chapter 03 D8: database layout | `db-shared-pg` | `Database` objects `kratos` and `hydra` on the existing cluster `pg`; a snippet for the roles and, for option A, `pg_hba` lines you merge into `apps/homelab/postgres/cluster.yaml` |
| | `db-separate-cluster` | A two-instance `Cluster identity-pg` in `identity`, its `Database` objects, and a NetworkPolicy so that the CloudNativePG operator and the namespace's own pods can reach it |

An overlay is four lines plus the list. For example, the file you would write after choosing (the names here are placeholders for your choices):

```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources: [../identity]
components:
  - ../components/<auth-host component>
  - ../components/<schema component>
  - ../components/<migration component>
  - ../components/<database component>
```

### The auth host route

Components A and B add one `HTTPRoute` on the existing `envoy-homelab-gateway` (its `*.lab.sanskararora.in` HTTPS listener accepts routes from every namespace, `infrastructure/configs/envoy-gateway-setup.yaml`). Kratos and Hydra public paths do not overlap, so one hostname serves both by path, and the admin paths are never routed:

| Path | Backend |
|---|---|
| `/self-service/`, `/sessions/`, `/schemas`, `/.well-known/ory/` | `kratos-public:80` |
| `/oauth2/`, `/userinfo`, `/.well-known/openid-configuration`, `/.well-known/jwks.json` | `hydra-public:4444` |
| `/ui/` | `identity-ui:80` (not deployed yet) |

Not routing `/admin` matters: Kratos's public port answers admin paths with a `307` to the admin address (chapter 02, step C), which would reveal it.

## Secrets: created outside Git

The base never contains a secret. Three sources fit the lab, and which one you use is decision D1 below. The lab's current convention is the first: `scripts/07-postgres-secrets.sh`, `09-grafana-secrets.sh` and `12-airflow-secrets.sh` generate values once into the gitignored `passwords.json`, refuse to write if the file is not gitignored, change only their own top-level key, and apply Secrets with `kubectl create --dry-run=client -o yaml | kubectl apply -f -`.

`scripts/16-ory-secrets.sh` follows that convention exactly, writing only `.ory`:

| Secret | Namespace | Keys | Generated as |
|---|---|---|---|
| `kratos-secrets` | `identity` | `dsn`, `secretsDefault`, `secretsCookie`, `secretsCipher`, optionally `smtpConnectionURI` | Hex: 64 characters, `secretsCipher` exactly 32 |
| `hydra-secrets` | `identity` | `dsn`, `secretsSystem`, `secretsCookie` | Hex, 64 characters |
| `pg-kratos`, `pg-hydra` | `databases` (or `identity` for the separate cluster) | `username`, `password`, type `kubernetes.io/basic-auth`, label `cnpg.io/reload` | Hex, 48 characters |

The DSN uses `sslmode=require`, like the lab's Grafana and Airflow connections; `verify-full` with CloudNativePG's CA Secret is stricter and needs the CA mounted. Hex values need no URL encoding inside a DSN.

> [!warning] Trap
> The Kratos chart marks its references to `secretsDefault`, `secretsCookie` and `secretsCipher` as `optional: true` (`templates/deployment-kratos.yaml`). If your Secret lacks one, the pod starts anyway and Kratos uses a random key per pod: cookies and encrypted data break silently on every restart. The validation checks every key the rendered workloads reference against the Secrets the script created.

> [!danger] Production-critical
> `secretsSystem` encrypts Hydra's signing keys and `secretsCipher` encrypts the provider tokens Kratos stores. A database backup without them cannot be restored into a working system. Back up `passwords.json`'s `.ory` section with the database (gap G8 of [[01 - Capstone Requirements and Inventory]]), and rotate only with the overlap procedure in [[08 - Session Loss After Deployment and Other Production Surprises]].

## Databases

**Shared cluster (chapter 03 D8 options A and B).** Two `Database` objects on the cluster `pg`, each with a schema named after its owner, as the comment in `apps/homelab/postgres/cluster.yaml` asks ("Each application ... gets its own schema named after its role, owned by that role"). [[10 - Databases, Migrations and Backups]] verified that Kratos (26 tables), Hydra (16) and Keto (4) migrate cleanly into role-named schemas on PostgreSQL 18.7 and that another role cannot read them. The roles go into the existing `Cluster`'s `spec.managed.roles`, which is your file, so the component ships a snippet instead of a patch. Option A adds two `pg_hba` lines that accept the identity roles only from the pod network and reject them everywhere else; whether that keeps LAN clients of the `pg-lan` LoadBalancer out depends on the source address they appear with after kube-proxy and Calico, which only your cluster can show.

**Separate cluster (option C).** A two-instance `Cluster identity-pg` in `identity`, with the same image digest, anti-affinity and synchronous replication settings as `pg`, and no LAN Service. Because the namespace is default-deny for ingress, the component adds a NetworkPolicy for the CloudNativePG operator (status port 8000 and Postgres) and the namespace's pods. Without it, the operator could not manage its own instances.

Backups are not in this chapter: the homelab has none for any database yet, and setting them up is chapter 01 D5 and [[13 - Operating Identity in the Homelab]].

## Migrations

| | `migration-job` | `migration-init-container` |
|---|---|---|
| Rendered as | `Job kratos-automigrate`, `Job hydra-automigrate` with `helm.sh/hook` annotations | An init container `kratos-automigrate` / `hydra-automigrate` in each Deployment |
| Under Flux | Flux runs hooks unless `disableHooks` is set (its documentation: hooks are prevented only when that option is true; "Defaults to `false`") | No hooks involved |
| A failed migration | The release fails before the Deployment changes ([[09 - Running Ory on Kubernetes]], part 5); with `retries: 3`, Flux remediates between attempts: by uninstall for an install, by rollback for an upgrade (Flux documentation, `install.remediation` and `upgrade.remediation`) | New pods stay in `Init`; old pods keep serving with `maxUnavailable: 0` |
| Concurrency | One migrator | One per new pod; at first install with two replicas, two at once. Install with `replicaCount: 1`, then raise it |

Either way, the old version keeps serving while the schema changes. That was safe for Hydra v25.4.0 to v26.2.0 and not for Kratos, whose old pods failed after the migration ([[10 - Databases, Migrations and Backups]]): plan a short window for Kratos version upgrades whichever style you choose.

## NetworkPolicies

| Policy | Selects | Allows |
|---|---|---|
| `default-deny-ingress` | Every pod in `identity` | Nothing |
| `public-apis-from-gateway` | Kratos and Hydra | Ports 4433 and 4444 from namespace `envoy-gateway-system`; port 4433 from the login UI and a forward-auth authorizer (placeholder labels) |
| `kratos-admin-named-callers` | Kratos | Port 4434 from the login UI (placeholder) and Hydra |
| `hydra-admin-named-callers` | Hydra | Port 4445 from Kratos, the login UI (placeholder), and namespaces labelled `identity.sanskararora.in/introspect: "true"` for your APIs |
| `public-apis-from-cloudflared` (component C) | Kratos and Hydra | Ports 4433 and 4444 from namespace `cloudflared` |

The allow-list is exactly the set of admin-API arrows in [[05 - Capstone Sequence Diagrams]] ("In the homelab"). Tools that call Hydra's token endpoint by its `https://auth...` URL hairpin through Envoy and need no rule of their own. The lab's scripts reference Calico (`scripts/06-enable-rbac.sh` checks `calico-node` permissions), the CNI that enforces these policies in MicroK8s.

> [!warning] Trap
> The scrape annotations point VictoriaMetrics at the admin ports, where Ory serves `/admin/metrics/prometheus`. Allowing the monitoring namespace there would let every pod in it call the admin APIs, so no rule is added until you choose (decision D4). If you choose option A, remove the annotations too; otherwise the scraper keeps trying these targets and reports them as down.

## Seeing it: validation without a cluster

`demos/10-capstone/06-flux-deploy/validate.sh` checks everything that can be checked without running pods:

1. It downloads the two Ory charts, the CloudNativePG 1.30.2 manifests and the Envoy Gateway v1.9.1 chart (the versions the lab runs), each verified by SHA-256, and exports Flux v2.9.4's manifests with `flux install --export`.
2. It starts a throwaway k3s v1.35.10 API server in a container with its own kubeconfig, installs only the custom resource definitions (Flux, CloudNativePG, Gateway API), and refuses to continue if the kubeconfig points anywhere but its own port.
3. For a reference set of components and for every alternative component (each differing from the reference in one decision), it builds the overlay with `kubectl kustomize`, server-side dry-runs the Flux objects, computes the chart values as Flux would, renders both charts with `helm template`, and server-side dry-runs the chart output. The reference set exists only so that each variant has something to differ from; it is not a recommendation.
4. It runs `scripts/16-ory-secrets.sh` twice against that API server with a scratch repository and `passwords.json`, and checks every secret reference in the rendered workloads.
5. It starts PostgreSQL 18.7, creates the roles, databases and role-named schemas the `Database` objects describe, and for each auth-host and schema variant runs the charts' own migration command and then `kratos serve all` or `hydra serve all` with the rendered configuration file, without `--dev`.

> [!info] Standard versus implementation
> A server-side dry run sends each object through the API server's validation and admission, including the custom resource definitions' OpenAPI schemas, without storing it. It catches typos, wrong types and enum values. It does not run controllers: Flux does not reconcile, CloudNativePG does not create databases, and with no nodes no pod starts. Rootless Podman on this machine cannot run pods at all (its user session does not delegate the cgroup `cpuset` controller, an open item for Lab 00), so pod-level behaviour (probes, init containers, NetworkPolicy enforcement) is not captured here.

Run it with `demos/10-capstone/06-flux-deploy/validate.sh` (Podman users set `DOCKER_HOST` to the Podman socket; it needs `kratos` and `hydra` from `demos/build-ory.sh`, or `ORY_BIN`, plus `helm`, `kubectl`, `flux`, `jq` and `curl`). Output (Helm v4.2.3, kubectl v1.37.0, Flux v2.9.4, k3s v1.35.10, Kratos and Hydra built from the v26.2.0 tag, PostgreSQL 18.7, captured 2026-11-29; a second run was identical except for the two `sha256 of passwords.json .ory` lines, which hash freshly generated random secrets):

```text
tools: v4.2.3+g43e8b7f, kubectl v1.37.0, flux: v2.9.4
charts kratos-0.65.0, hydra-0.65.0, gateway-helm-v1.9.1 and cnpg-1.30.2 manifests: sha256 verified
throwaway API server https://127.0.0.1:24760 (v1.35.10+k3s1, no nodes); CRDs: flux 11, cnpg 11, gateway 10

== 1. Every component, server-side dry run of the Flux objects and of the rendered charts
  reference set (one per decision, only so that each variant below differs in one place): auth-host-b-lab-cookie migration-job schema-s1-email db-shared-pg
  [ref] server dry run OK
    Flux objects:  ConfigMap 1, Database 2, HTTPRoute 1, HelmRelease 2, HelmRepository 1, Namespace 1, NetworkPolicy 4
    kratos chart:  ConfigMap 2, CronJob 1, Deployment 1, Job 1, PodDisruptionBudget 1, Service 3, ServiceAccount 3, StatefulSet 1
    hydra chart:   ConfigMap 2, CronJob 1, Deployment 1, Job 1, PodDisruptionBudget 1, Service 2, ServiceAccount 3
    kratos base_url https://auth.lab.sanskararora.in/, cookie domain lab.sanskararora.in, schema s1-email, migration hook Job kratos-automigrate
    hydra issuer https://auth.lab.sanskararora.in/, migration hook Job hydra-automigrate, NetworkPolicies 4, databases ['databases/hydra', 'databases/kratos']
    Deployment kratos: replicas 2, image docker.io/oryd/kratos:v26.2.0@sha256:2a13bb8d362c..., args serve all --config /etc/config/kratos.yaml --sqa-opt-out, readiness /health/ready
    StatefulSet kratos-courier: replicas 1, image docker.io/oryd/kratos:v26.2.0@sha256:2a13bb8d362c..., args courier watch --config /etc/config/kratos.yaml --expose-metrics-port 4434 --sqa-opt-out, LOG_LEVEL=info
    Deployment hydra: replicas 2, image docker.io/oryd/hydra:v26.2.0@sha256:ff67c7fb5f95..., args serve all --sqa-opt-out --config /etc/config/hydra.yaml, readiness /health/ready
  [auth-host-a-host-only] server dry run OK
    Flux objects:  ConfigMap 1, Database 2, HTTPRoute 1, HelmRelease 2, HelmRepository 1, Namespace 1, NetworkPolicy 4
    kratos chart:  ConfigMap 2, CronJob 1, Deployment 1, Job 1, PodDisruptionBudget 1, Service 3, ServiceAccount 3, StatefulSet 1
    hydra chart:   ConfigMap 2, CronJob 1, Deployment 1, Job 1, PodDisruptionBudget 1, Service 2, ServiceAccount 3
    kratos base_url https://auth.lab.sanskararora.in/, cookie domain (host-only), schema s1-email, migration hook Job kratos-automigrate
    hydra issuer https://auth.lab.sanskararora.in/, migration hook Job hydra-automigrate, NetworkPolicies 4, databases ['databases/hydra', 'databases/kratos']
  [auth-host-c-public] server dry run OK
    Flux objects:  ConfigMap 1, Database 2, HelmRelease 2, HelmRepository 1, Namespace 1, NetworkPolicy 5
    kratos chart:  ConfigMap 2, CronJob 1, Deployment 1, Job 1, PodDisruptionBudget 1, Service 3, ServiceAccount 3, StatefulSet 1
    hydra chart:   ConfigMap 2, CronJob 1, Deployment 1, Job 1, PodDisruptionBudget 1, Service 2, ServiceAccount 3
    kratos base_url https://auth.sanskararora.in/, cookie domain sanskararora.in, schema s1-email, migration hook Job kratos-automigrate
    hydra issuer https://auth.sanskararora.in/, migration hook Job hydra-automigrate, NetworkPolicies 5, databases ['databases/hydra', 'databases/kratos']
  [migration-init-container] server dry run OK
    Flux objects:  ConfigMap 1, Database 2, HTTPRoute 1, HelmRelease 2, HelmRepository 1, Namespace 1, NetworkPolicy 4
    kratos chart:  ConfigMap 1, CronJob 1, Deployment 1, PodDisruptionBudget 1, Service 3, ServiceAccount 3, StatefulSet 1
    hydra chart:   ConfigMap 1, CronJob 1, Deployment 1, PodDisruptionBudget 1, Service 2, ServiceAccount 3
    kratos base_url https://auth.lab.sanskararora.in/, cookie domain lab.sanskararora.in, schema s1-email, migration initContainer kratos-automigrate
    hydra issuer https://auth.lab.sanskararora.in/, migration initContainer hydra-automigrate, NetworkPolicies 4, databases ['databases/hydra', 'databases/kratos']
  [schema-s2-github-passkeys] server dry run OK
    Flux objects:  ConfigMap 1, Database 2, HTTPRoute 1, HelmRelease 2, HelmRepository 1, Namespace 1, NetworkPolicy 4
    kratos chart:  ConfigMap 2, CronJob 1, Deployment 1, Job 1, PodDisruptionBudget 1, Service 3, ServiceAccount 3, StatefulSet 1
    hydra chart:   ConfigMap 2, CronJob 1, Deployment 1, Job 1, PodDisruptionBudget 1, Service 2, ServiceAccount 3
    kratos base_url https://auth.lab.sanskararora.in/, cookie domain lab.sanskararora.in, schema s2-github, migration hook Job kratos-automigrate
    hydra issuer https://auth.lab.sanskararora.in/, migration hook Job hydra-automigrate, NetworkPolicies 4, databases ['databases/hydra', 'databases/kratos']
  [schema-s3-username] server dry run OK
    Flux objects:  ConfigMap 1, Database 2, HTTPRoute 1, HelmRelease 2, HelmRepository 1, Namespace 1, NetworkPolicy 4
    kratos chart:  ConfigMap 2, CronJob 1, Deployment 1, Job 1, PodDisruptionBudget 1, Service 3, ServiceAccount 3, StatefulSet 1
    hydra chart:   ConfigMap 2, CronJob 1, Deployment 1, Job 1, PodDisruptionBudget 1, Service 2, ServiceAccount 3
    kratos base_url https://auth.lab.sanskararora.in/, cookie domain lab.sanskararora.in, schema s3-username, migration hook Job kratos-automigrate
    hydra issuer https://auth.lab.sanskararora.in/, migration hook Job hydra-automigrate, NetworkPolicies 4, databases ['databases/hydra', 'databases/kratos']
  [db-separate-cluster] server dry run OK
    Flux objects:  Cluster 1, ConfigMap 1, Database 2, HTTPRoute 1, HelmRelease 2, HelmRepository 1, Namespace 1, NetworkPolicy 5
    kratos chart:  ConfigMap 2, CronJob 1, Deployment 1, Job 1, PodDisruptionBudget 1, Service 3, ServiceAccount 3, StatefulSet 1
    hydra chart:   ConfigMap 2, CronJob 1, Deployment 1, Job 1, PodDisruptionBudget 1, Service 2, ServiceAccount 3
    kratos base_url https://auth.lab.sanskararora.in/, cookie domain lab.sanskararora.in, schema s1-email, migration hook Job kratos-automigrate
    hydra issuer https://auth.lab.sanskararora.in/, migration hook Job hydra-automigrate, NetworkPolicies 5, databases ['identity/hydra', 'identity/kratos']
  a mistake, for contrast (sourceRef kind HelmRepo instead of HelmRepository):
    spec.chart.spec.sourceRef.kind: Unsupported value: "HelmRepo": supported values: "HelmRepository", "GitRepository", "Bucket"

== 2. scripts/16-ory-secrets.sh against the throwaway API server, with a scratch repository
  run 1:
      generated .ory.db.kratos
      generated .ory.db.hydra
      generated .ory.kratos.secrets_default
      generated .ory.kratos.secrets_cookie
      generated .ory.kratos.secrets_cipher
      generated .ory.hydra.secrets_system
      generated .ory.hydra.secrets_cookie
      identity/kratos-secrets
      identity/hydra-secrets
      databases/pg-kratos
      databases/pg-hydra
  Recorded in <scratch repo>/passwords.json under .ory (mode 600, gitignored). Back up .ory.hydra.secrets_system with the database.
    sha256 of passwords.json .ory: d8a4691628f3, .postgres untouched: {"users":{"grafana":"unchanged"}}, mode 600
  run 2:
      identity/kratos-secrets
      identity/hydra-secrets
      databases/pg-kratos
      databases/pg-hydra
  Recorded in <scratch repo>/passwords.json under .ory (mode 600, gitignored). Back up .ory.hydra.secrets_system with the database.
    sha256 of passwords.json .ory: d8a4691628f3, .postgres untouched: {"users":{"grafana":"unchanged"}}, mode 600
  secret references in the rendered workloads: 15 uses of 7 keys
    hydra-secrets/dsn                present  optional=false used by 3 workload(s)
    hydra-secrets/secretsCookie      present  optional=false used by 1 workload(s)
    hydra-secrets/secretsSystem      present  optional=false used by 1 workload(s)
    kratos-secrets/dsn                present  optional=false used by 4 workload(s)
    kratos-secrets/secretsCipher      present  optional=true  used by 2 workload(s)
    kratos-secrets/secretsCookie      present  optional=true  used by 2 workload(s)
    kratos-secrets/secretsDefault     present  optional=true  used by 2 workload(s)
  missing keys: 0

== 3. Boot Kratos and Hydra v26.2.0 with the rendered configuration against PostgreSQL 18.7 (no --dev)
  ref                        kratos: migrate ok, /health/ready {"status":"ok"}, schemas ["s1-email"], base_url https://auth.lab.sanskararora.in/, cookie domain lab.sanskararora.in
  auth-host-a-host-only      kratos: migrate ok, /health/ready {"status":"ok"}, schemas ["s1-email"], base_url https://auth.lab.sanskararora.in/, cookie domain (host-only)
  auth-host-c-public         kratos: migrate ok, /health/ready {"status":"ok"}, schemas ["s1-email"], base_url https://auth.sanskararora.in/, cookie domain sanskararora.in
  schema-s2-github-passkeys  kratos: migrate ok, /health/ready {"status":"ok"}, schemas ["s2-github"], base_url https://auth.lab.sanskararora.in/, cookie domain lab.sanskararora.in
  schema-s3-username         kratos: migrate ok, /health/ready {"status":"ok"}, schemas ["s3-username"], base_url https://auth.lab.sanskararora.in/, cookie domain lab.sanskararora.in
  ref                        hydra:  migrate ok, /health/ready {"status":"ok"}, issuer https://auth.lab.sanskararora.in/, plain HTTP /oauth2/token answers 400
  auth-host-a-host-only      hydra:  migrate ok, /health/ready {"status":"ok"}, issuer https://auth.lab.sanskararora.in/, plain HTTP /oauth2/token answers 400
  auth-host-c-public         hydra:  migrate ok, /health/ready {"status":"ok"}, issuer https://auth.sanskararora.in/, plain HTTP /oauth2/token answers 400
  a mistake, for contrast (session.cookie.domian in the reference kratos.yaml):
    kratos refuses to start: additionalProperties "domian" not allowed
  Kratos logs at info contain no secret values: 0 matches; Hydra: 0 matches
```

### Reading the output

- **Header.** The client is kubectl 1.37 and the server 1.35; the dry run validates against the server's schemas, which match the homelab's MicroK8s 1.35. Eleven Flux, eleven CloudNativePG and ten Gateway API definitions were installed and nothing else.
- **Section 1, the reference set.** Flux would apply one `HelmRepository`, two `HelmRelease` objects, the generated values `ConfigMap`, two `Database` objects, one `HTTPRoute` and four NetworkPolicies, and the API server accepted all of them. The charts rendered Deployments, the courier StatefulSet, the cleanup and janitor CronJobs, the migration Jobs, PDBs and Services, also accepted. The detail lines show the values took effect: digest-pinned images, `--sqa-opt-out` on the server and the courier, the courier at `LOG_LEVEL=info` instead of `trace`, readiness on `/health/ready`, two replicas.
- **Section 1, the variants.** Each differs in exactly the place its decision says. Host-only removes the cookie domain. The public host changes `base_url` and issuer, drops the `HTTPRoute` and adds the cloudflared NetworkPolicy. The init-container style removes both migration Jobs (and their ConfigMap) and adds init containers. The schema variants change only `default_schema_id`. The separate database adds a `Cluster` and moves the databases to `identity`, with a fifth NetworkPolicy.
- **The first contrast.** One wrong word in `sourceRef.kind` was refused with the list of allowed values. Without the definitions installed, a client-side check would have accepted it and Flux would have failed later.
- **Section 2, the secrets script.** The first run generated seven values, created four Secrets and left `.postgres` untouched; the second run generated nothing and produced the same `.ory` hash: values are created once and reused. The file stayed mode 600. All seven secret keys referenced by the rendered workloads exist; three of them are the `optional: true` references from the trap above.
- **Section 3, the boot test.** Every rendered Kratos configuration (three auth hosts, three schemas) passed Kratos's configuration schema, migrated a fresh database and became ready without `--dev`, serving exactly the schema its component selected. Every rendered Hydra configuration migrated, became ready, advertised the expected issuer, and answered plain HTTP (`400` for an empty token request, not `502`): no TLS settings are needed behind Envoy.
- **The second contrast.** A single misspelt key (`domian`) made Kratos refuse to start with `additionalProperties "domian" not allowed`. That is the failure Flux would show as a crash-looping pod, caught here before any push.
- **The last line.** Neither the Kratos nor the Hydra log at `info` contained any of the secret values.

## How it looks in Ory

- **Charts.** `ory/kratos` and `ory/hydra` 0.65.0 (`appVersion` v26.2.0). Both take `secret.enabled: false` with `secret.nameOverride`. The Kratos chart has `deployment.extraArgs` and `statefulSet.extraArgs`; the Hydra chart only `hydra.customArgs`. The Kratos chart mounts `kratos.identitySchemas` entries next to `kratos.yaml` in `/etc/config` and passes them through Helm's `tpl`, so a schema containing `{{` would break rendering.
- **Configuration from environment.** The charts pass the DSN and secrets as environment variables (`DSN`, `SECRETS_*`), which take precedence over the file. The boot test used the same mechanism to point the rendered configuration at a local database and local ports.
- **Health.** `/health/ready` checks the database and pending migrations; the charts' default readiness paths (`/admin/health/alive` in the Kratos chart, `/health/alive` in the Hydra chart, `templates/deployment*.yaml`) do not ([[09 - Running Ory on Kubernetes]]).
- **Not in this chapter.** Keto (chapter 03 D6), Oathkeeper (chapter 02 D1), the login UI, GitHub sign-in and the OAuth clients each arrive with their own decision.

## In the homelab

Nothing has been applied. These are the manual steps, in order; each is also an action item.

1. **Decide the components** (chapter 02 D3, chapter 03 D1 and D8, migration style) and decisions D1 to D6 below.
2. **Close the go-live blockers first**, as chosen in chapter 01 D5: HSTS and HTTP-to-HTTPS redirects on public hostnames (G1, G2), protecting or filtering VictoriaLogs before Kratos logs land there (G6, N7), and decide backups (G8).
3. **Copy the files**: `identity/` to `apps/homelab/identity/`, the chosen components next to it, and an overlay `kustomization.yaml` listing the base and your components. Add the folder to `apps/homelab/kustomization.yaml`.
4. **Database roles** (shared cluster only): merge `cluster-roles-snippet.yaml` into `apps/homelab/postgres/cluster.yaml`; for option A, only after checking your pod CIDR and the source address of LAN clients.
5. **Secrets**: copy `scripts/16-ory-secrets.sh` to the lab's `scripts/`, run it on sunny with `DB_NS=databases` or `DB_NS=identity`, before pushing (the HelmReleases cannot start without the Secrets).
6. **Public host only (component C)**: add the tunnel routes from `tunnel-routes.txt` and a rate limit to `Pulumi.lab.yaml`, and apply with the lab's Pulumi script.
7. **Push and watch**: `flux get helmreleases -n identity`, the migration Jobs' logs, and the pods becoming Ready on both nodes.
8. **Verify what the validation could not**: from a throwaway pod in another namespace, connections to `kratos-admin` and `hydra-admin` must fail; from the login UI they must work; probes must pass with the NetworkPolicies in place.
9. **Label your API namespaces** that may introspect with `identity.sanskararora.in/introspect: "true"` when they exist.
10. **Record the deployment**: back up `passwords.json`'s `.ory` section together with the first database backup.

## Failure modes

| Symptom | Likely cause |
|---|---|
| Everyone logged out after an upgrade, Hydra JWKS 500 | Chart-generated secrets (`secret.enabled` left on) |
| HelmRelease stuck installing, Job `kratos-automigrate` running | Database unreachable, wrong DSN, role or `Database` missing (CloudNativePG not yet reconciled) |
| Pods start, cookies break after every restart | A Kratos secret key missing from the Secret; the chart's references are optional |
| `HelmRelease` fails with a values error | `kratos-identity-values` ConfigMap missing (no schema component) or name hashed by Kustomize |
| Every request through the gateway times out after applying | NetworkPolicy blocks Envoy: the data plane is not in `envoy-gateway-system`, or labels differ from the policy |
| Login works, admin calls from the UI fail | UI pods lack the `app.kubernetes.io/name: identity-ui` label the policies name |
| Separate database cluster never becomes healthy | Default-deny blocks the CloudNativePG operator (the component's NetworkPolicy missing) |
| Kratos crash-loops after a config change | A misspelt key; the configuration schema rejects unknown fields (second contrast) |
| One-time codes appear in VictoriaLogs | Courier log level reset to `trace`, or SMTP failures at any level |

## Debugging

- **Run the validation after every change** to the base or a component; it is fast and touches nothing real.
- **See what Flux computed.** `flux get helmreleases -n identity`, then `kubectl -n identity get helmrelease kratos -o yaml` for conditions; `helm get values kratos -n identity` shows the merged values Flux passed to Helm.
- **Compare the rendered config with the running one.** `kubectl -n identity get configmap kratos-config -o jsonpath='{.data.kratos\.yaml}'`.
- **Check secret references.** `kubectl -n identity get secret kratos-secrets -o jsonpath='{.data}' | jq 'keys'` against the keys in the validation's section 2.
- **Test a policy from where an attacker would be.** `kubectl run` a throwaway curl pod in another namespace with your read-only, explicitly passed kubeconfig, and try the admin Services.

## When to use which approach

| Situation | Approach |
|---|---|
| Anything long-lived under Flux | Existing Secrets, never chart-generated |
| You want a failed migration to stop the rollout cleanly | `migration-job` |
| Hooks are disabled or unwanted | `migration-init-container`, first install with one replica |
| You want identity data isolated from Grafana and Airflow | `db-separate-cluster` |
| You want one cluster to operate and back up | `db-shared-pg` |
| Checking a change before pushing | `validate.sh` |

## Decisions for you

Every decision below is yours. The component decisions (chapter 02 D3, chapter 03 D1 and D8, and the migration style below) are listed where they were raised; these are the ones this chapter adds or closes.

### D1. Where the Ory secrets come from

Closes: "DECIDE source of Hydra secrets.system / secrets.cookie / DSN Secret (manual, SOPS, or planned key vault)" ([[10 - Hydra Configuration, Database and Deployment]]); the secrets row of [[09 - Running Ory on Kubernetes]]'s homelab decisions.

| Option | Pros | Cons |
|---|---|---|
| A. `scripts/16-ory-secrets.sh` and `passwords.json` (the lab's current convention, validated above) | Same pattern as 07, 09, 12; reproducible from the file | Plain-text secrets on one machine; the file must be backed up and protected |
| B. SOPS-encrypted Secrets in Git with Flux decryption | Secrets versioned with everything else | A SOPS key to manage and back up; new tooling in the lab |
| C. A secrets operator backed by the planned key vault (lab `todo.md`) | Central rotation and audit | Another component that must run before Ory starts; the vault does not exist yet |

### D2. Migration style

Closes: "DECIDE capstone migration style: chart pre-upgrade Job or initContainer" ([[10 - Hydra Configuration, Database and Deployment]]) and "migration style type: job vs initContainer" ([[10 - Databases, Migrations and Backups]]).

| Option | Pros | Cons |
|---|---|---|
| A. `migration-job` | One migrator; failure stops the release before the Deployment changes | Depends on Helm hooks; a stuck Job blocks the release until it times out |
| B. `migration-init-container` | No hooks | Concurrent migrators at first install unless you start with one replica |

### D3. Database role exposure on `pg-lan`

Closes, with chapter 03 D8: "DECIDE: restrict kratos/hydra/keto roles on pg-lan with pg_hba, or leave them" ([[10 - Databases, Migrations and Backups]]).

| Option | Pros | Cons |
|---|---|---|
| A. `pg_hba` lines accepting the identity roles only from the pod CIDR | LAN devices cannot log in as those roles even with the password | Depends on source addresses you must verify on your cluster |
| B. No restriction | Direct SQL from your workstation | A readable Kratos sessions table is a set of logins |
| C. Separate cluster without a LAN Service (`db-separate-cluster`) | No LAN path at all | A second cluster to run and back up |

### D4. Metrics from the admin ports

Closes: "add Kratos/Hydra scrape annotations (ports 4434, 4445)" ([[11 - Observability for Identity]]) by making its cost explicit.

| Option | Pros | Cons |
|---|---|---|
| A. No scraping until there is a safe path | Admin ports stay limited to named callers | No Ory metrics in VictoriaMetrics |
| B. Allow only the scraper's pods (a narrow `podSelector` in the monitoring namespace) | Metrics with a small exposure | The scraper can call every admin endpoint |
| C. A metrics-only proxy sidecar that forwards `/admin/metrics/prometheus` and nothing else | Metrics without admin access | A sidecar to build and maintain (the charts allow pointing the Service at a sidecar port) |

### D5. Availability footprint

| Option | Pros | Cons |
|---|---|---|
| A. Two replicas each, PDB, spread across both nodes (the base) | A node drain or a pod crash does not interrupt login | Twice the memory; the courier and the database stay single points of failure |
| B. One replica each | Smallest footprint | Every restart and upgrade is a login outage |

### D6. Which images

Closes, for this deployment: "DECIDE: images to run: official, official -distroless, or self-patched rebuilds in GHCR" ([[09 - Running Ory on Kubernetes]]).

| Option | Pros | Cons |
|---|---|---|
| A. Official `v26.2.0`, pinned by index digest (the base) | What Ory tested; zero build effort | Go 1.26.0, dozens of advisories in binary mode, Alpine past end of support |
| B. Official `v26.2.0-distroless` | Smaller attack surface | Same Go and dependencies |
| C. Your patched rebuild in GHCR | Current Go and dependencies | You own testing and every future rebuild |

### Summary list

- [ ] Components: chapter 02 D3 (auth host A, B or C), chapter 03 D1 (schema S1, S2 or S3), chapter 03 D8 (shared or separate database), D2 (migration style).
- [ ] D1: secret source (A script, B SOPS, C operator and key vault).
- [ ] D3: `pg-lan` exposure of the identity roles (A `pg_hba`, B none, C separate cluster).
- [ ] D4: admin-port metrics (A none, B scraper only, C metrics proxy).
- [ ] D5: availability (A two replicas, B one).
- [ ] D6: images (A official, B distroless, C patched rebuild).

## Key takeaways

- Under Flux, a chart that generates secrets rotates them on every upgrade; the Ory releases use existing Secrets created outside Git, and every key the charts reference is checked, because Kratos's references are optional.
- Undecided choices belong in components, not in the base: one component per option, validated individually, picked by you in an overlay.
- The admin ports are protected only by NetworkPolicy: default-deny ingress plus explicit callers, which are exactly the admin-API arrows of the sequence diagrams.
- Several chart defaults are unsafe for this homelab and are overridden in the base: generated secrets, a courier at `trace`, readiness on an `alive` endpoint that ignores the database, telemetry on, hydra-maester on.
- A server-side dry run with the right custom resource definitions catches schema mistakes in Flux, CloudNativePG and Gateway API objects; booting Kratos and Hydra with the rendered files catches configuration mistakes. Neither tests pods, probes or NetworkPolicy enforcement.
- Hydra needs no TLS settings behind a TLS-terminating gateway; its TLS enforcement runs only when `tls.enabled` is set.
- Applying is a sequence of manual steps you own, starting with the go-live blockers and the Secrets.

## Common misconceptions

- **"`helm.sh/resource-policy: keep` protects the generated secret."** It only stops `helm uninstall` from deleting it; upgrades still replace it.
- **"A dry run proves the deployment works."** It proves the objects are valid; no controller ran and no pod started.
- **"ClusterIP Services are private."** Every pod in the cluster can reach them without a NetworkPolicy.
- **"Kratos's `log.level` also sets the courier's."** The chart gives the courier its own level, `trace` by default.
- **"Scraping metrics is harmless."** Ory serves them on the admin port; whatever may scrape may also call the admin API.
- **"Hydra must be told about the proxy to serve HTTP."** With its own TLS off, it serves plain HTTP as is; `allow_termination_from` has no practical effect in v26.2.0 ([[08 - Session Loss After Deployment and Other Production Surprises]]).

## Self-check questions

1. Why does the base set `secret.enabled: false` for both charts, and what would happen under Flux without it?
2. What makes the Kratos secret references dangerous, and how does the validation guard against it?
3. Why are the auth host, the schema, the migration style and the database layout components instead of values in the base?
4. Which callers may reach Hydra's admin port, and where does that list come from?
5. Which three things did the boot test prove that the server-side dry run could not?
6. What does the validation not test, and why?

> [!success]- Answers
> 1. So that no chart-generated Secret exists: with generated secrets, every upgrade (including one Flux performs) replaces `secretsCookie` and `secretsSystem`, logging everyone out and making Hydra's stored keys unreadable. The releases read existing Secrets instead.
> 2. They are `optional: true`, so a missing key starts Kratos with a random key per pod. The validation lists every `secretKeyRef` in the rendered workloads and checks that each key exists in the Secrets the script created (0 missing).
> 3. They are open decisions (chapter 02 D3, chapter 03 D1 and D8, D2 here). A component per option keeps the base decision-free and lets each option be validated on its own.
> 4. Kratos, the login UI, and namespaces labelled for introspection. The list is the set of admin-API calls in chapter 05's diagrams: Kratos accepts login challenges, the UI accepts consent and logout, APIs introspect.
> 5. That each rendered configuration passes Kratos's or Hydra's own configuration schema, that the migration command works against a role-named schema on PostgreSQL 18.7, and that the services become ready without `--dev` (Hydra over plain HTTP).
> 6. Anything that needs a running pod: probes, init containers, NetworkPolicy enforcement, Flux and CloudNativePG reconciliation. The API server has no nodes, and rootless Podman here cannot run pods.

## Exercises

1. Write your overlay with the components you lean towards and run `kubectl kustomize` on it; diff the result against the validation's reference set.
2. Add a `components/keto` with the Keto chart 0.65.0 (strict mode, the chapter 03 model in a ConfigMap, `SQA_OPT_OUT`, a NetworkPolicy for the write port) and extend `validate.sh` to render and boot it.
3. Change the Kratos release to `log.level: warn` and rerun the boot test. What happens, and why?
4. Remove `secretsCipher` from the script's Secret and rerun section 2. What does the secret-reference check print, and what would Kratos do with the missing key?
5. When Lab 00's cluster can run pods, apply the reference overlay there and test the NetworkPolicies from a pod in another namespace.

## What changed in your mental model?

Before: deploying Ory with Flux means two HelmReleases and a values file. After: it is a base of decision-free manifests, one component per open decision, Secrets created outside Git with every referenced key checked, NetworkPolicies that encode exactly which components call the admin APIs, and a validation loop that proves the manifests and configuration are valid before anything is pushed, while being honest that pods, probes and policy enforcement are checked only after you apply.

## Can you explain this to a teammate?

A teammate wants to "just `helm install` the Ory charts with defaults and fix things later". Using the chart defaults this chapter overrides (generated secrets, courier at `trace`, readiness on an `alive` endpoint, open admin ports) and the validation's secret-reference check, explain in two minutes what breaks first and why it breaks silently.

## Red-team this design

> Kratos and Hydra are deployed by Flux with the charts' generated secrets, because "Flux only upgrades when the chart changes". The admin Services are ClusterIP. VictoriaMetrics scrapes the admin ports, so the monitoring namespace is allowed to reach them. The courier uses the chart's defaults. Migrations run as init containers with two replicas from the first install. The identity roles connect through `pg-lan` for debugging, and the database backup is a nightly dump without `passwords.json`.

What can go wrong?

> [!success]- Discussion
> - **Generated secrets:** the first chart bump or values change replaces them; everyone is logged out and Hydra's keys become unreadable.
> - **ClusterIP only:** any pod can export identities and mint tokens.
> - **Monitoring allowed on admin ports:** every pod in that namespace, including Grafana, gets full admin access.
> - **Courier defaults:** `trace` logs every one-time code into VictoriaLogs.
> - **Init containers with two replicas at first install:** two concurrent migrators against a database with no migration lock.
> - **`pg-lan` roles:** anyone on the LAN with a role password reads session tokens, which are logins.
> - **Backups without secrets:** a restore cannot decrypt Hydra's keys or Kratos's stored provider tokens.
> - **Better design:** existing Secrets with every key checked, default-deny plus named callers, no admin-port scraping until there is a safe path, courier at `info`, one migrator, roles reachable only from pods (or a separate cluster), and secrets backed up with the database.

## Common interview and system-design question

*"How would you deploy an identity provider on Kubernetes with GitOps?"* A strong answer keeps secrets out of Git and out of chart generation (an existing Secret, a sealed or SOPS-encrypted one, or an operator backed by a vault), pins images by digest, separates configuration that depends on open decisions into overlays, and isolates unauthenticated admin interfaces with default-deny network policies and explicit callers. It runs schema migrations exactly once per release with a clear failure behaviour, sizes for availability (replicas, disruption budgets, spread, readiness on a database-aware endpoint), and validates manifests against the real API schemas and the service's own configuration schema before merging. Strong candidates mention that secrets are part of the backup, that log levels and telemetry defaults matter for identity services, and that a dry run does not prove network policies work.

## What to build next

Write your overlay (exercise 1) once the component decisions are made. Then [[07 - Federating GitHub]] adds GitHub sign-in to this Kratos, together with the login methods the schema components deliberately left out.

**Next:** [[07 - Federating GitHub]]
