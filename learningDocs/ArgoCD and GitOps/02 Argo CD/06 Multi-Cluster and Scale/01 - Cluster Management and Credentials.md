#argocd #argocd-core #multi-cluster #secrets #rbac

# Cluster management and credentials

> [!abstract] What you will learn
> - What a "cluster" is to Argo CD at v3.6.3: a Secret labelled `argocd.argoproj.io/secret-type: cluster` in the Argo CD namespace, its keys, and how the informer turns it into a `Cluster` object.
> - How a destination `name` or `server` is resolved to one cluster, and the special rules for `in-cluster` (`https://kubernetes.default.svc`).
> - The exact order in which `rawRestConfig` picks an authentication method: in-cluster service account, AWS IAM, exec plugin, or static token, basic auth and client certificate.
> - How cloud identity works without static secrets: `argocd-k8s-auth` for EKS (IRSA and Pod Identity), GKE (Workload Identity) and AKS (kubelogin).
> - What `argocd cluster add` really creates on the target cluster (`argocd-manager`, a wildcard ClusterRole and a long-lived token), and how `rm`, `rotate-auth` and `admin cluster generate-spec` behave.
> - Project-scoped clusters, `clusters` RBAC, and the advisories that show where cluster credentials have leaked before.
> - How to debug connection state, and what goes wrong when cluster Secrets are duplicated, misnamed or managed from Git.

## The problem

One Argo CD instance usually deploys to more than one cluster. The application controller has to open long-lived watches against every destination's API server, the API server has to read live objects and logs from them, and both need a credential for each. That credential is powerful: whatever it can do on the target cluster, anyone who can make Argo CD sync to that cluster can do too. So the questions are where those credentials live, how Argo CD picks the right one for an Application, how to give it as little power and as short a lifetime as possible, and who else can read it.

This chapter answers those questions from the source. How the controller then caches each cluster is in [[06 - The Cluster Cache]]; how many clusters one controller replica handles is in [[04 - Controller Sharding and Dynamic Cluster Distribution]]; whether you should run one central instance at all is in [[03 - Hub-and-Spoke vs Instance per Cluster]]. Repository credentials follow a very similar Secret-based design, covered in [[08 - Private Repositories and Credential Templates]].

## What a cluster is to Argo CD

There is no `Cluster` custom resource. A cluster is a Kubernetes Secret in the Argo CD namespace with the label `argocd.argoproj.io/secret-type: cluster` (`common.LabelValueSecretTypeCluster` in `common/common.go`). `docs/operator-manual/declarative-setup.md` ("Clusters") puts it this way: "Cluster credentials are stored in secrets same as repositories or repository credentials." A Secret without the label, or in another namespace, does not exist for Argo CD.

### The keys

`SecretToCluster` in `util/db/cluster.go` (and its copy `secretToCluster` in `util/settings/cluster_informer.go`) reads these data keys:

| Key | Meaning | Parsing detail |
|---|---|---|
| `server` | API server URL; the cluster's identity | Trailing `/` is trimmed |
| `name` | Display name, used by `destination.name` | The docs call it required; `CreateCluster` through the API fills in the server URL when it is empty, a hand-written Secret does not |
| `config` | JSON `ClusterConfig`: credentials, TLS, proxy, exec plugin | A JSON error makes the Secret unusable (see below) |
| `namespaces` | Comma-separated list; turns on namespaced mode | Whitespace trimmed, empty items dropped |
| `clusterResources` | `"true"` lets a namespaced cluster manage cluster-scoped resources | Only the exact string `true` counts |
| `project` | Makes the cluster project-scoped | |
| `shard` | Pins the cluster to a controller shard | Integer; a parse error is logged and ignored ([[04 - Controller Sharding and Dynamic Cluster Distribution]]) |

Labels and annotations on the Secret become `Cluster.Labels` and `Cluster.Annotations`, minus the secret-type label, `kubectl.kubernetes.io/last-applied-configuration` and Argo CD's `managed-by` annotation. Two annotations have behaviour: `argocd.argoproj.io/refresh` (a timestamp written by the "invalidate cache" API, read into `RefreshRequestedAt`; see [[06 - The Cluster Cache]]) and `argocd.argoproj.io/skip-reconcile` (Alpha; the controller treats the cluster as unmanaged, see [[08 - Selective Sync, Sync Windows and Skip Reconcile]]). Labels are what the ApplicationSet cluster generator selects on ([[02 - List, Cluster and Git Generators]]).

The `config` JSON maps to `ClusterConfig` in `pkg/apis/application/v1alpha1/types.go`:

| Field | Purpose |
|---|---|
| `username`, `password` | HTTP basic authentication |
| `bearerToken` | A static bearer token, usually a ServiceAccount token |
| `tlsClientConfig.caData`, `certData`, `keyData` | Base64 PEM: the CA bundle that signs the API server's certificate, and a client certificate and key (mutual TLS) |
| `tlsClientConfig.insecure` | Skip server certificate verification |
| `tlsClientConfig.serverName` | Name used for SNI (Server Name Indication, the TLS field that says which host the client wants) and for checking the server certificate |
| `awsAuthConfig.clusterName`, `roleARN`, `profile` | EKS authentication through `argocd-k8s-auth aws` |
| `execProviderConfig` | A client-go exec credential plugin: `command`, `args`, `env`, `apiVersion`, `installHint`, `provideClusterInfo`, `config` |
| `proxyUrl` | `http`, `https` or `socks5` proxy for this cluster only (`ParseProxyUrl`) |
| `disableCompression` | Turn off gzip on requests |

### How the Secret becomes a Cluster

Every Argo CD process that reads clusters (controller, API server, ApplicationSet controller) gets them from a `ClusterInformer` (`util/settings/cluster_informer.go`, `NewClusterInformer`, created by the settings manager and, in the API server and ApplicationSet controller, also directly at startup): a filtered Secret informer on the label `argocd.argoproj.io/secret-type=cluster`, with a 3-minute resync and a transform that converts each Secret into a `*Cluster` once, when it is ingested. The informer keeps three indexes: by server URL (trailing slash trimmed), by name and by project.

If the transform fails, typically because `config` is not valid JSON, it logs `Failed to convert secret <name> to cluster: ...` and stores the raw Secret instead. That Secret is then invisible: the URL and name indexers return nothing for it, and `ListAvailableClusters` skips it with `Expected *appv1.Cluster in cache, got *v1.Secret (skipping)`. A typo in `config` makes the cluster silently disappear rather than fail loudly.

The controller additionally watches the same Secrets through `db.WatchClusters` (`util/db/cluster.go`), which feeds add, modify and delete events into the cluster cache ([[06 - The Cluster Cache]]).

## Resolving a destination to a cluster

An Application's `spec.destination` names its cluster by exactly one of `server` or `name`. `GetDestinationServer` in `util/argo/argo.go` decides:

```mermaid
flowchart TD
    A["spec.destination"] --> B{"both server and name set?"}
    B -->|"yes"| E1["error: can't have both name and server defined"]
    B -->|"no"| C{"server set?"}
    C -->|"yes"| S["trim trailing slash, use it"]
    C -->|"no"| D{"name set?"}
    D -->|"no"| E2["error: destination missing"]
    D -->|"yes"| F["GetClusterServersByName(name)"]
    F --> G{"how many servers?"}
    G -->|"0"| E3["error: there are no clusters with this name"]
    G -->|"more than 1"| E4["error: there are N clusters with the same name"]
    G -->|"1"| S
    S --> H["GetCluster(server) through the URL index"]
```

Then `GetCluster` looks the server up in the URL index. If there is no Secret, the error is `cluster "<server>" not found`, and the Application gets an `InvalidSpecError` condition. If two Secrets carry the same `server`, the index returns both and `GetClusterByURL` silently takes the first one, so which credential is used is undefined. Duplicate `name`s at least fail loudly with "there are N clusters with the same name".

### The in-cluster special case

The cluster Argo CD runs in has the fixed address `https://kubernetes.default.svc` (`KubernetesInternalAPIServerAddr`) and the name `in-cluster` (`KubernetesInClusterName`), both in `pkg/apis/application/v1alpha1/application_defaults.go`. It needs no Secret:

- `ListClusters` and `GetCluster` return a synthetic local cluster (`getLocalCluster`) when no Secret exists for that address. Its connection state comes from a discovery call to the local API server.
- `GetClusterServersByName("in-cluster")` returns the internal address when no Secret claims the name.
- A Secret with `server: https://kubernetes.default.svc` overrides the synthetic one. That is how you put the local cluster in namespaced mode, give it labels for the cluster generator, or rename it.
- `cluster.inClusterEnabled: "false"` in `argocd-cm` disables it. `IsInClusterEnabled` in `util/settings/settings.go` treats anything except the exact string `false` as enabled (default true). With it disabled, `GetCluster` returns `cluster "https://kubernetes.default.svc" is disabled`, `CreateCluster` refuses with `cannot register cluster: in-cluster has been disabled`, and `argocd cluster rm` cannot remove it any other way (`docs/operator-manual/cluster-management.md`).

Credentials for in-cluster are special too, as the next section shows: without a token in the Secret, Argo CD uses its own pod's ServiceAccount.

## How Argo CD authenticates to a cluster

`Cluster.rawRestConfig` in `pkg/apis/application/v1alpha1/types.go` turns a `Cluster` into a client-go `rest.Config`. It is a `switch` with a fixed order, so a Secret that sets several methods uses only the first that matches:

```mermaid
flowchart TD
    A["Cluster"] --> B{"server is kubernetes.default.svc?"}
    B -->|"yes, ARGOCD_FAKE_IN_CLUSTER=true"| K["local kubeconfig (development only)"]
    B -->|"yes, no username, password or bearerToken"| IC["rest.InClusterConfig: the pod's own ServiceAccount"]
    B -->|"yes, with credentials"| ICT["InClusterConfig, but replace the token or basic auth with the Secret's"]
    B -->|"no"| C{"awsAuthConfig set?"}
    C -->|"yes"| AWS["exec plugin: argocd-k8s-auth aws --cluster-name ..."]
    C -->|"no"| D{"execProviderConfig set?"}
    D -->|"yes"| EX["exec plugin: your command"]
    D -->|"no"| ST["static: bearerToken, username and password, client certificate"]
    AWS --> T["plus tlsClientConfig, proxyUrl, disableCompression"]
    EX --> T
    ST --> T
```

Three consequences are easy to miss:

- **For in-cluster, `tlsClientConfig`, `awsAuthConfig` and `execProviderConfig` are ignored.** Only `username`, `password` and `bearerToken` override the pod's ServiceAccount; CA and client certificates come from `rest.InClusterConfig`.
- **`awsAuthConfig` beats `execProviderConfig`.** If both are set, your exec plugin never runs.
- **Static credentials sit side by side.** In the default branch, `bearerToken`, `username`/`password` and the client certificate all go into the `rest.Config`, and client-go decides how to use them. `argocd cluster add` avoids the ambiguity: `cmdutil.NewCluster` stores the bearer token only when the kubeconfig has no client certificate and key, because, as its comment says, the bearer token "will preferentially be used for auth if present".

`RESTConfig` (used by the controller and the API server) then applies `SetK8SConfigDefaults`: client-side rate limits of 50 QPS (queries per second) and burst 100 (`ARGOCD_K8S_CLIENT_QPS`, `ARGOCD_K8S_CLIENT_BURST`), a custom HTTP transport with a 30-second TCP dial timeout, a 10-second TLS handshake timeout, up to 500 idle connections per host and a 5-minute idle timeout (`ARGOCD_K8S_TCP_TIMEOUT`, `ARGOCD_K8S_TLS_HANDSHAKE_TIMEOUT`, `ARGOCD_K8S_CLIENT_MAX_IDLE_CONNECTIONS`, `ARGOCD_K8S_TCP_IDLE_TIMEOUT`, all in `cluster_constants.go`). `HTTPWrappersForConfig` wraps the authentication, exec plugin included, into that transport before the config's own auth fields are cleared, so client-go's exec authenticator still fetches and refreshes tokens.

### Exec plugins

An exec credential plugin is a program client-go runs to get a short-lived token; it prints a `client.authentication.k8s.io` `ExecCredential` JSON document on standard output, and client-go reuses the token until the `expirationTimestamp` in it (Kubernetes documentation, "client-go credential plugins"). Argo CD maps `execProviderConfig` straight onto client-go's `ExecConfig`, always with `InteractiveMode: Never`, and passes `config` through to the plugin as cluster-specific data when `provideClusterInfo` is true.

Two practical rules from `declarative-setup.md`:

- The command "must be available in the Argo CD image". The stock image ships `argocd-k8s-auth`; anything else means building your own image ([[10 - Installation Flavours]]).
- The command runs inside the application controller and the API server (and the docs add the ApplicationSet controller for EKS), so every one of those pods needs the cloud identity the plugin uses.

`env` values in `execProviderConfig` are stored in the Secret in plain text. The API never returns them: `Cluster.Sanitized` sets `ExecProviderConfig: nil` with the comment "We can't know what the user has put into args or env vars on the exec provider that might be sensitive".

### argocd-k8s-auth: EKS, GKE and AKS

`argocd-k8s-auth` (`cmd/argocd-k8s-auth/commands`) is Argo CD's own exec plugin with three subcommands. Each prints an `ExecCredential` with a token and an expiry.

| Subcommand | How it gets a token | Identity it uses |
|---|---|---|
| `aws --cluster-name <n> [--role-arn <arn>] [--profile <p>]` | Presigns an STS (AWS Security Token Service) `GetCallerIdentity` request with the header `x-k8s-aws-id: <cluster name>`, base64url-encodes the URL and prefixes `k8s-aws-v1.`; the EKS API server verifies it by calling STS. Retries every 5 seconds for up to a minute. Reports the token as valid for 14 minutes (15-minute presign window minus one) | The AWS SDK default credential chain in the pod (IRSA or Pod Identity), optionally a shared-config profile, then `AssumeRole` into `roleARN` if set |
| `gcp` | `google.FindDefaultCredentials` with the `cloud-platform` and `userinfo.email` scopes, then an OAuth access token | Google Application Default Credentials, normally GKE Workload Identity |
| `azure` | Azure kubelogin's token library (`token.OptionsWithEnv`, `GetTokenProvider`) | The method in `AAD_LOGIN_METHOD`; if unset, the code defaults to `workloadidentity`. The server application ID defaults to `6dae42f8-4368-4678-94ff-3960e28e3630` (`AAD_SERVER_APPLICATION_ID`). A binary built without cgo exits with an error |

`awsAuthConfig` is shorthand: `rawRestConfig` builds the exec config for `argocd-k8s-auth aws` itself, with API version `client.authentication.k8s.io/v1beta1`. GKE and AKS use `execProviderConfig` with `command: argocd-k8s-auth` and `args: ["gcp"]` or `["azure"]`.

IRSA (IAM Roles for Service Accounts) lets an EKS pod exchange its projected ServiceAccount token for AWS credentials through the cluster's OIDC (OpenID Connect) provider; Pod Identity does the same through an EKS agent. The documented EKS setup is a two-hop role chain:

```mermaid
sequenceDiagram
    participant C as "controller pod (SA argocd-application-controller)"
    participant STS as "AWS STS"
    participant E as "EKS API server (prod)"
    C->>STS: "IRSA or Pod Identity: credentials for the management role"
    STS-->>C: "management role credentials"
    C->>STS: "AssumeRole into the per-cluster role (roleARN)"
    STS-->>C: "cluster role credentials"
    C->>C: "presign GetCallerIdentity with x-k8s-aws-id: prod"
    C->>E: "Authorization: Bearer k8s-aws-v1.<presigned URL>"
    E->>STS: "verify the presigned request"
    STS-->>E: "caller is the cluster role"
    E->>E: "access entry maps the role to Kubernetes permissions"
```

The pieces, all from `declarative-setup.md` ("EKS"): a management role trusted by the `argocd-application-controller`, `argocd-applicationset-controller` and `argocd-server` ServiceAccounts (through the OIDC provider or the Pod Identity service) and by itself; permission for the management role to `sts:AssumeRole` each cluster role; a per-cluster role with no IAM permissions of its own, trusting the management role; and an EKS access entry on each target cluster that maps the cluster role to Kubernetes permissions. The docs' example associates `AmazonEKSClusterAdminPolicy`, which makes Argo CD cluster admin on that cluster. The controller and server pods must be restarted after the ServiceAccount annotations change. The alternatives for Argo CD outside AWS are static AWS keys in `execProviderConfig.env` or a mounted credentials file referenced by `awsAuthConfig.profile`, which must be mounted in both the controller and the server.

For GKE, the docs require Workload Identity, a Google service account with a suitable IAM role, bound to the controller's and server's Kubernetes ServiceAccounts. For AKS, the docs describe the workload identity webhook (label the pods `azure.workload.identity/use: "true"`, annotate the ServiceAccounts with client and tenant IDs, create federated credentials) or a service principal with `AAD_LOGIN_METHOD: spn`.

## argocd cluster add and friends

`docs/operator-manual/cluster-management.md` says it plainly: `argocd cluster add <context>` "will connect to the cluster and install the necessary resources for Argo CD to connect to it", and "you will need privileged access to the cluster". What it installs is in `util/clusterauth/clusterauth.go`.

```mermaid
sequenceDiagram
    participant R as "Ravi's CLI (kubeconfig context staging)"
    participant T as "staging API server"
    participant A as "argocd-server"
    participant K as "Argo CD namespace (in-cluster)"
    R->>T: "create ServiceAccount kube-system/argocd-manager"
    R->>T: "upsert ClusterRole argocd-manager-role (all verbs on everything)"
    R->>T: "upsert ClusterRoleBinding argocd-manager-role-binding"
    R->>T: "create Secret argocd-manager-long-lived-token (type service-account-token)"
    T-->>R: "token filled in by the token controller"
    R->>A: "ClusterService.Create(server, name, bearerToken, caData)"
    A->>A: "RBAC: clusters, create, <server> or <project>/<server>"
    A->>T: "GET /version with the new credentials"
    A->>K: "create Secret cluster-<host>-<hash>, labelled secret-type: cluster"
```

Step by step, in `NewClusterAddCommand` (`cmd/argocd/commands/cluster.go`):

1. **Read the kubeconfig context** and build a client for the target cluster (`getRestConfig`). `--proxy-url` applies a proxy to this client.
2. **Choose the credential.** With `--aws-cluster-name`, store `awsAuthConfig`; with `--exec-command`, store `execProviderConfig`. In both cases nothing is installed on the target cluster. Otherwise:
   - with `--service-account <sa>`, only fetch or create a token for that existing ServiceAccount in `--system-namespace` (default `kube-system`);
   - without it, ask for confirmation ("WARNING: This will create a service account `argocd-manager` on the cluster referenced by context ... with full cluster level privileges", or "namespace level" with `--namespace`; skipped by `--yes` or when not on a terminal), then run `InstallClusterManagerRBAC`.
3. **`InstallClusterManagerRBAC`** creates the ServiceAccount `argocd-manager` in the system namespace. Without `--namespace`, it upserts the ClusterRole `argocd-manager-role` with `ArgoCDManagerClusterPolicyRules`: `apiGroups: ["*"], resources: ["*"], verbs: ["*"]` plus `nonResourceURLs: ["*"]`, and binds it with `argocd-manager-role-binding`. With `--namespace a --namespace b`, it creates a Role and RoleBinding of the same names with all verbs on all resources in each listed namespace instead.
4. **Get a token.** `getOrCreateServiceAccountTokenSecret` creates a Secret `<sa>-long-lived-token` of type `kubernetes.io/service-account-token` (needed since Kubernetes 1.24, which stopped generating such Secrets automatically) and polls every 500 ms for up to 30 seconds (`common.BearerTokenTimeout`) until the token controller fills it. This is a legacy ServiceAccount token: it does not expire on its own and stays valid until the Secret is deleted.
5. **Build the Cluster** (`cmdutil.NewCluster`): server from the kubeconfig, name from the context or `--name`, CA, client certificate and key (reading the kubeconfig's files into data), the token, `--namespace`, `--cluster-resources`, `--label`, `--annotation`, the proxy, `--shard` and `--project`. `--in-cluster` or `--cluster-endpoint internal` replaces the server with `https://kubernetes.default.svc`; `--cluster-endpoint kube-public` reads the endpoint and CA from the `kube-public/cluster-info` ConfigMap. `--server-proxy-url` overrides the proxy the Argo CD server will use, and an explicit empty value means none.
6. **Call the API** (`server/cluster/cluster.go`, `Create`). It enforces `clusters, create` on `<server>` or `<project>/<server>`, builds a REST config and calls `GetServerVersion` from the API server pod, so the Argo CD server must be able to reach the target API server over the network, not just your laptop. Then `db.CreateCluster` names the Secret with `URIToSecretName("cluster", server)`: `cluster-<lower-cased host without port>-<FNV-32a hash of the full URL>`, adds the label and the annotation `managed-by: argocd.argoproj.io`, and stores the data. If a Secret with that name exists and its content is equal, the call is idempotent; if it differs, it fails unless `--upsert` is set, which goes through `Update` and needs `clusters, update`.

The related commands:

- **`argocd cluster rm <server|name>`** deletes through the API, then connects to the kubeconfig context **named like the cluster's `name`** and runs `UninstallClusterManagerRBAC`. That function deletes only the ClusterRoleBinding, the ClusterRole and the ServiceAccount in the hard-coded `kube-system` namespace. Namespaced Roles and RoleBindings from `--namespace`, a ServiceAccount in another `--system-namespace`, and the `argocd-manager-long-lived-token` Secret are not touched by name; deleting the ServiceAccount does make Kubernetes garbage-collect its token Secret. If no context has that name, the command fails after the Argo CD side was already removed.
- **Deleting a Secret the API did not create.** `db.deleteSecret` (`util/db/secrets.go`) deletes the Secret only if it carries `managed-by: argocd.argoproj.io`. Otherwise it removes the `argocd.argoproj.io/secret-type` label and keeps the Secret. A cluster Secret created with `kubectl apply` therefore survives `argocd cluster rm` as an unlabelled Secret, still holding the credential.
- **`argocd cluster rotate-auth`** (`RotateAuth`) works only for bearer-token clusters whose token is a legacy Secret-based ServiceAccount token. It parses the JWT claims without verifying them, creates a new token Secret with the same annotations, tests it with `GetServerVersion`, saves it, then removes the old Secret from the ServiceAccount's list and deletes it. Anything else fails with `Cluster '<server>' does not use bearer token authentication` or a token parse error.
- **`argocd cluster set <name>`** updates name, namespaces (`'*'` means all), labels and annotations through the API.
- **`argocd admin cluster generate-spec <context>`** builds the same Secret offline against a fake in-memory clientset and prints it, for declarative setups. Without `--bearer-token` or `--generate-bearer-token` it writes the placeholder `bearer-token`; `--generate-bearer-token` creates or reuses the token Secret for `--service-account` (default `argocd-manager`), which must already exist with the permissions you want.
- **`argocd admin cluster kubeconfig <server> <output>`** reads a cluster Secret directly from Kubernetes and writes a kubeconfig with its credentials, which makes it a convenient way to test exactly what Argo CD uses, and a reason to restrict who can read those Secrets.
- **`argocd admin cluster namespaces enable-namespaced-mode <pattern>`** sets `namespaces` on clusters whose **server URL** matches the glob, based on the namespaces Applications actually use (dry run by default).

## Giving Argo CD less than cluster-admin

`argocd cluster add` hands Argo CD everything, including the right to grant itself more. Three levers reduce that, and they combine:

- **Namespaced mode.** `--namespace` (or the `namespaces` key) both limits the Roles `argocd cluster add` creates and tells the controller to list and watch only those namespaces; cluster-scoped resources are skipped unless `clusterResources` is true. The docs warn that each namespace gets its own list and watch per resource type, which can exhaust idle connections, fixed with `ARGOCD_K8S_CLIENT_MAX_IDLE_CONNECTIONS`. Details in [[06 - The Cluster Cache]].
- **Your own ServiceAccount and Role.** Create a ServiceAccount with exactly the permissions you want and register it with `--service-account` or a declarative Secret. Without further settings the controller still tries to list every resource type it discovers, and a forbidden list fails the cluster's cache sync. `resource.respectRBAC: normal` or `strict` in `argocd-cm` makes it drop types it may not list instead (`declarative-setup.md`, "Auto respect RBAC for controller"; [[06 - The Cluster Cache]]).
- **Per-sync impersonation** (Beta) uses the cluster credential only to impersonate a per-project ServiceAccount during sync ([[06 - Sync Impersonation and Multi-Tenant Designs]]).

Cloud identity improves lifetime, not scope: an EKS access entry with `AmazonEKSClusterAdminPolicy` is still cluster admin, it just has no static secret to steal.

## Project-scoped clusters and cluster RBAC

A cluster Secret with a `project` key belongs to that project (`docs/user-guide/projects.md`, "Project scoped Repositories and Clusters"):

- **It becomes an allowed destination automatically.** `GetAppProjectByName` in `util/argo/argo.go` appends, in memory, a destination for each project-scoped cluster: the server with namespace `*`, or one entry per namespace if the cluster is namespaced. The docs note that these implicit destinations do not show in the AppProject spec or the UI.
- **`permitOnlyProjectScopedClusters: true`** on the AppProject restricts destinations to clusters scoped to that project (`IsDestinationPermitted` in `app_project_types.go`): a destination that matches the project's `destinations` is still refused unless a project cluster has the same name or server.
- **RBAC object.** The API checks the `clusters` resource with the object `<project>/<server>` for scoped clusters and `<server>` for unscoped ones (`CreateClusterRBACObject` in `server/cluster/cluster.go`), with actions `get`, `create`, `update` and `delete`. `p, proj:shop:admin, clusters, create, shop/*, allow` lets the shop project's admins register clusters into their project only ([[02 - The RBAC Model and Policy Language]]).

Unlike repository credential templates, there is no cluster "template": every cluster is a Secret of its own.

## Who can see cluster credentials

| Who | What they can see |
|---|---|
| Anyone with `get` on Secrets in the Argo CD namespace | Every credential, including exec plugin `env` values. This is the real boundary |
| Argo CD API users with `clusters, get` | `Cluster.Sanitized()`: server, name, project, namespaces, labels, annotations (minus last-applied and managed-by), `awsAuthConfig`, proxy URL, `insecure` and `serverName`. No token, password, client key or exec config |
| The controller and API server | Full credentials through the cluster informer, and the power to use them |
| The ApplicationSet controller | Full cluster Secrets through its informer, to feed the cluster generator |
| Anyone who can create or update ApplicationSets | Cluster labels, annotations, name and server through generator parameters (credentials were exposed before GHSA-hr74-g9pw-j38m, below) |
| Anyone who can sync an Application to a cluster | The effect of the credential, limited by the AppProject |

Published advisories, all fixed at v3.6.3, show where this boundary has failed:

- GHSA-hr74-g9pw-j38m (published 2026-11-20, high): the ApplicationSet cluster generator passed `kubectl.kubernetes.io/last-applied-configuration` to templates as a parameter, and that annotation holds the full applied Secret, `config` included. Anyone who could create an ApplicationSet could read every cluster's credentials. It affected only Secrets written with client-side `kubectl apply`. Fixed in v3.6.0, v3.5.7, v3.4.13 and v3.3.19; the advisory's workaround is to remove the annotation and manage cluster Secrets with server-side apply.
- GHSA-fwr2-64vr-xv9m (CVE-2023-40029, published 2023-09-07, critical): the same annotation leaked through the cluster API to anyone with `clusters, get`. Fixed in v2.8.3, v2.7.14 and v2.6.15; `SecretToCluster` now strips it.
- GHSA-3jfq-742w-xg8j (CVE-2023-23947, published 2023-02-16, critical): a user allowed to update any one cluster could update every cluster Secret, removing `namespaces` and `clusterResources` restrictions, turning on `insecure`, or making an unscoped cluster project-scoped. Fixed in v2.6.2, v2.5.11, v2.4.23 and v2.3.17. Its lesson stands: "The `clusterResources` and `namespaces` fields are one line of defense", and AppProjects and RBAC must be the others.
- GHSA-3cqf-953p-h5cp (CVE-2024-36106, published 2024-06-06, medium): different error messages let any authenticated user enumerate cluster names. Fixed in v2.11.3, v2.10.12 and v2.9.17; the API now returns the same `permission denied` for missing and forbidden clusters (`getClusterWith403IfNotExist`).

> [!danger] Treat cluster create and update as administrator permissions
> A cluster Secret decides where Argo CD connects, with what identity, through which proxy, whether TLS is verified, and which command runs to fetch a token inside Argo CD's own pods. Grant `clusters, create` and `clusters, update` only to people you would trust with the Argo CD namespace itself, and keep Kubernetes write access to cluster Secrets equally narrow.

## Connection state and cluster info

The controller, not the API server, decides whether a cluster is healthy. `clusterInfoUpdater` (`controller/clusterinfoupdater.go`) runs every 10 seconds (`ARGO_CD_UPDATE_CLUSTER_INFO_TIMEOUT`, 10 s to 1 min) and writes a `ClusterInfo` per cluster into Redis:

| Cache state | `connectionState.status` | Message |
|---|---|---|
| Cache synced without error | `Successful` | Also server version, API count, resource count, last sync time |
| Cache sync failed | `Failed` | The sync error |
| Cache never synced | `Unknown` | |
| No cache for the cluster | `Unknown` | `Cluster has no applications and is not being monitored.` when no Application targets it |

A cluster with no Applications is never connected to, so `Unknown` is normal for a freshly added cluster. `argocd cluster add` writes a temporary `Successful` with the server version right after its own test call, which the next update replaces. If a cluster Secret carries the label `argocd.argoproj.io/auto-label-cluster-info: "true"`, the updater also keeps the label `argocd.argoproj.io/kubernetes-version` in sync with the cluster's version, which the cluster generator can then select on.

## Example

Ravi registers two clusters for the shop team. `staging` uses a dedicated ServiceAccount limited to two namespaces. `prod` is an EKS cluster reached through IRSA, scoped to the shop project, with no static secret at all. The `prod` cluster's access entry maps the role to a custom Kubernetes group rather than cluster admin.

On `staging`, a ServiceAccount whose RoleBindings in `shop` and `shop-jobs` grant what the shop team's manifests need, and a long-lived token for it (generated by Kubernetes into this Secret):

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: argocd-shop-deployer-token
  namespace: kube-system
  annotations:
    kubernetes.io/service-account.name: argocd-shop-deployer
type: kubernetes.io/service-account-token
```

In the Argo CD namespace, the `staging` cluster Secret. It is namespaced, so the controller watches only the two namespaces, and its credential is the token above:

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: cluster-staging
  namespace: argocd
  labels:
    argocd.argoproj.io/secret-type: cluster
    env: staging
type: Opaque
stringData:
  name: staging
  server: https://staging.k8s.example.com:6443
  namespaces: shop,shop-jobs
  config: |
    {
      "bearerToken": "<token from argocd-shop-deployer-token>",
      "tlsClientConfig": {
        "insecure": false,
        "caData": "<base64 PEM of the staging cluster CA>"
      }
    }
```

The `prod` cluster Secret, project-scoped, authenticating with `argocd-k8s-auth aws` through IRSA and a per-cluster role. Nothing in it is secret except the CA, which is public anyway:

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: cluster-prod
  namespace: argocd
  labels:
    argocd.argoproj.io/secret-type: cluster
    argocd.argoproj.io/auto-label-cluster-info: "true"
    env: prod
type: Opaque
stringData:
  name: prod
  project: shop
  server: https://ABCDEF0123456789.gr7.eu-west-1.eks.amazonaws.com
  config: |
    {
      "awsAuthConfig": {
        "clusterName": "prod",
        "roleARN": "arn:aws:iam::111122223333:role/argocd-cluster-prod"
      },
      "tlsClientConfig": {
        "insecure": false,
        "caData": "<base64 PEM of the EKS cluster CA>"
      }
    }
```

The controller's ServiceAccount (and, per the docs, the server's and ApplicationSet controller's) carries the management role:

```yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: argocd-application-controller
  namespace: argocd
  annotations:
    eks.amazonaws.com/role-arn: arn:aws:iam::111122223333:role/argocd-management
```

The shop project allows the two `staging` namespaces explicitly and gets `prod` implicitly from the project-scoped Secret:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: shop
  namespace: argocd
spec:
  sourceRepos:
    - https://git.example.com/shop/*
  destinations:
    - name: staging
      namespace: shop
    - name: staging
      namespace: shop-jobs
  permitOnlyProjectScopedClusters: false
  clusterResourceWhitelist: []
```

Asha's Application targets `prod` by name:

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: shop-api-prod
  namespace: argocd
spec:
  project: shop
  source:
    repoURL: https://git.example.com/shop/deploy.git
    targetRevision: main
    path: envs/prod/api
  destination:
    name: prod
    namespace: shop
```

`GetDestinationServer` finds exactly one server for `prod`; `GetAppProjectByName` adds `{server: <prod>, namespace: "*"}` to the shop project because the cluster is scoped to it; `rawRestConfig` takes the `awsAuthConfig` branch, so client-go runs `argocd-k8s-auth aws --cluster-name prod --role-arn arn:aws:iam::111122223333:role/argocd-cluster-prod` inside the controller and sends the resulting `k8s-aws-v1.` token. Ravi left `permitOnlyProjectScopedClusters` false because `staging` is shared and unscoped; if he scoped `staging` to the project too, setting it to true would stop shop Applications from ever reaching a cluster outside the project.

> [!info] Built from
> `argo-cd` `docs/operator-manual/declarative-setup.md` ("Clusters", "EKS"), `docs/user-guide/projects.md` ("Project scoped Repositories and Clusters"), `util/db/cluster.go`, `pkg/apis/application/v1alpha1/types.go` (`ClusterConfig`, `rawRestConfig`) and the AppProject and Application CRD schemas at v3.6.3 (validated by this book's checker). Account IDs, hostnames and role names are illustrative.

## Under the hood

From a cluster Secret to an authenticated request, in the order the code runs (all `argo-cd` at v3.6.3):

1. **`cmd/argocd/commands/cluster.go`, `NewClusterAddCommand`** (only for CLI registration). Builds a client from the kubeconfig, calls `clusterauth.InstallClusterManagerRBAC` or `GetServiceAccountBearerToken`, builds the `Cluster` with `cmdutil.NewCluster`, and calls the cluster service's `Create`.
2. **`server/cluster/cluster.go`, `Create`.** Enforces `clusters, create` on `CreateClusterRBACObject(project, server)`, calls `c.RESTConfig()` and `kubectl.GetServerVersion`, then `db.CreateCluster`; on `AlreadyExists`, compares with `Cluster.Equals` and either returns the existing cluster, calls `Update` when `Upsert` is set, or fails with the spec-differs message. Writes a `ClusterInfo` into the cache.
3. **`util/db/cluster.go`, `CreateCluster` and `clusterToSecret`.** Refuses the in-cluster address if disabled, names the Secret with `URIToSecretName`, serialises `server` (trimmed), `name` (server if empty), `namespaces`, `config` as JSON, `shard`, `clusterResources`, `project`, labels and annotations (rejecting a caller-supplied last-applied annotation), and `addSecretMetadata` adds the type label and `managed-by`.
4. **`util/settings/cluster_informer.go`, `NewClusterInformer`.** The label-filtered Secret informer's transform calls `secretToCluster` once per Secret version; indexes by URL, name and project.
5. **`util/argo/argo.go`, `GetDestinationServer` and `GetDestinationCluster`.** Resolve the Application's destination through `GetClusterServersByName` (with the in-cluster fallback in `db.GetClusterServersByName`) and `db.GetCluster` (`GetClusterByURL`, or the synthetic local cluster).
6. **`util/argo/argo.go`, `GetAppProjectByName` and `ValidatePermissions`.** Add implicit destinations for project-scoped clusters; `AppProject.IsDestinationPermitted` checks the destination and `permitOnlyProjectScopedClusters`.
7. **`util/db/cluster.go`, `WatchClusters`** (controller). Turns Secret events into `handleAddEvent`, `handleModEvent` and `handleDeleteEvent`; changes to the in-cluster Secret become modify events because the local cluster cannot be added or removed at runtime.
8. **`pkg/apis/application/v1alpha1/types.go`, `rawRestConfig`, `RESTConfig`, `SetK8SConfigDefaults`.** Choose the authentication branch, apply proxy and compression, then wrap TLS and auth in Argo CD's transport with QPS, burst and timeouts.
9. **`cmd/argocd-k8s-auth/commands`.** When client-go runs the exec plugin: `aws.go` (`getSignedRequestWithRetry`, `getSignedRequestWithConfig`, `formatJSON`), `gcp.go`, `azure_cgo.go` (`buildAzureTokenOptions`).
10. **`controller/clusterinfoupdater.go`, `updateClusters` and `getUpdatedClusterInfo`.** Every 10 seconds, convert cache state into `ConnectionState`, count Applications per server and maintain the Kubernetes version label.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Cluster missing from `argocd cluster list`, controller log `Failed to convert secret <name> to cluster` | `config` is not valid JSON; the informer keeps the raw Secret and every lookup skips it | Validate the JSON (a trailing comma is enough to break it) |
| Cluster missing, no log at all | Secret lacks the `argocd.argoproj.io/secret-type: cluster` label or lives in another namespace | Fix label and namespace |
| `there are no clusters with this name: prod` | Secret has no `name` key (declarative Secrets do not default it) or a different name | Add `name` |
| `there are 2 clusters with the same name` | Two Secrets with the same `name` | Rename or delete one |
| Applications intermittently use the wrong credential for one server | Two Secrets with the same `server`; `GetClusterByURL` takes whichever the index returns first | Keep one Secret per server URL; differing trailing slashes are trimmed, but `:443` versus no port are different URLs |
| `cluster "https://kubernetes.default.svc" is disabled` | `cluster.inClusterEnabled: "false"` in `argocd-cm` | Use a registered cluster, or re-enable in-cluster |
| `argocd cluster add` fails with `error getting server version` although `kubectl` works | The API server pod cannot reach the target API server (network, DNS, proxy), or the kubeconfig uses a local-only address such as `127.0.0.1` | Use `--cluster-endpoint kube-public`, `--server-proxy-url`, or a reachable server URL |
| `cluster ... already exists` with a spec diff | A different configuration is already registered for that server | Add `--upsert` (needs `clusters, update`) |
| All apps on a cluster `Unknown`, connection `Failed` with `Unauthorized` | Token deleted or rotated on the target cluster, exec plugin failing, or cloud identity missing on the pod | Test with `argocd admin cluster kubeconfig`; check pod identity annotations and restart pods after changing them |
| EKS: `timeout while trying to get signed aws request` in controller logs | No AWS credentials in the pod (IRSA or Pod Identity not applied), or `AssumeRole` denied | Check the ServiceAccount annotation, the trust policies of both roles, and that pods were restarted |
| Azure: `argocd-k8s-auth azure` exits immediately | Binary built without cgo, or `AAD_LOGIN_METHOD` defaulting to workload identity on a pod without it | Set `AAD_LOGIN_METHOD` explicitly; use an image built with cgo |
| Custom `execProviderConfig` never runs | `awsAuthConfig` is also set (it wins), or the server is the in-cluster address (exec config is ignored there) | Remove `awsAuthConfig`; register the local cluster by an external URL if it must use a plugin |
| `argocd cluster rm` leaves the Secret behind, now unlabelled | The Secret was created declaratively (no `managed-by` annotation), so `deleteSecret` only removes the label | Delete it with `kubectl`, or from Git if it is managed there |
| `argocd cluster rm` errors with `context ... does not exist` | The command looks up a kubeconfig context with the cluster's `name` to uninstall RBAC; the Argo CD side is already removed | Remove `argocd-manager` resources by hand |
| `argocd-manager` Roles remain after removal | `UninstallClusterManagerRBAC` deletes only the ClusterRole, ClusterRoleBinding and the ServiceAccount in `kube-system` | Delete namespaced Roles and RoleBindings, and anything in a custom system namespace, by hand |
| `rotate-auth` fails with `does not use bearer token authentication` | The cluster uses exec, AWS or client-certificate auth | Rotate in the identity provider instead |
| A cluster Secret managed from Git shows a diff after someone pressed "Invalidate cache" or ran `argocd cluster set` | API updates rewrite the whole Secret through `clusterToSecret`: they add `managed-by`, the refresh annotation and re-serialised `config` | Make Git the only writer, or ignore those fields ([[03 - Diff Customization and ignoreDifferences]]) |
| Cache sync fails with `forbidden` on a least-privilege ServiceAccount | The controller lists every discovered type by default | Set `resource.respectRBAC`, or use namespaced mode |

## Debugging

- **What Argo CD sees.** `argocd cluster list` shows server, name, version, status, message and project; `argocd cluster get <server|name> -o wide` shows TLS and which authentication types are set (basic, bearer, AWS). Exec configuration never appears in API output.
- **Test the exact credential.** As a cluster admin of the Argo CD cluster, `argocd admin cluster kubeconfig <server> /tmp/kc` writes a kubeconfig from the Secret (exec plugins included, so run it where the plugin and identity exist), then `kubectl --kubeconfig /tmp/kc auth can-i --list`. Delete the file afterwards.
- **Read the Secrets.** `kubectl -n argocd get secret -l argocd.argoproj.io/secret-type=cluster` and decode `server`, `name` and `config`. Look for duplicate servers and names, and for a `kubectl.kubernetes.io/last-applied-configuration` annotation.
- **Application conditions.** `InvalidSpecError` with "there are no clusters with this name", "there are N clusters with the same name", "error getting cluster by server", or "application destination server '...' and namespace '...' do not match any of the allowed destinations in project '...'".
- **Metrics** (controller, `controller/metrics/clustercollector.go`): `argocd_cluster_connection_status` (1 when the last cache sync had no error), `argocd_cluster_info{server,k8s_version,name}`, `argocd_cluster_cache_age_seconds`, `argocd_cluster_api_resources`, `argocd_cluster_api_resource_objects`, and `argocd_cluster_labels` for labels listed in `--metrics-cluster-labels` ([[03 - Argo CD Metrics and Alerting]]).
- **Logs.** Controller and server: `Failed to convert secret ... to cluster`, `Expected *appv1.Cluster in cache, got ... (skipping)`, `could not unmarshal cluster secret ...`, `Error while parsing shard in cluster secret ...`. Server: `Rotating auth` and `Rotated auth (old: ..., new: ...)`. `argocd-k8s-auth` errors appear wrapped in client-go's exec plugin errors in the controller log.
- **Refresh one cluster's cache.** `argocd cluster` has no subcommand for it; the UI's cluster page calls `POST /api/v1/clusters/{server}/invalidate-cache`, which needs `clusters, update` ([[06 - The Cluster Cache]]).

## When to use which credential

| Situation | Use | Trade-off |
|---|---|---|
| Argo CD deploys to its own cluster only | Built-in `in-cluster` with the controller's ServiceAccount | No Secret to manage; the controller's ClusterRole is the boundary ([[10 - Installation Flavours]] for namespace-scoped installs) |
| EKS target, Argo CD on EKS | `awsAuthConfig` with IRSA or Pod Identity and a per-cluster role | No static secret, 14-minute tokens; IAM and access entries to maintain per cluster |
| GKE or AKS target | `execProviderConfig` with `argocd-k8s-auth gcp` or `azure` and workload identity | No static secret; cloud-specific identity setup on every Argo CD pod that connects |
| Any other cluster, quick start | `argocd cluster add` | Cluster-admin wildcard role and a non-expiring token; acceptable for a lab, not as a production default |
| Any other cluster, production | Own ServiceAccount with scoped RBAC, registered declaratively or with `--service-account`, plus `respectRBAC` or namespaced mode | You design the Role; the token is still long-lived, so plan rotation |
| Tenants bring their own clusters | Project-scoped clusters with `clusters, create, <project>/*` | Tenants hold their own credentials; a cluster Secret can still change proxy, TLS and exec settings, so review what tenants may register |
| A custom identity provider or an internal token broker | `execProviderConfig` with your plugin in a custom image | Full control; you maintain the image, and `env` values sit in plain text in the Secret |

## Sources

- `argo-cd` `docs/operator-manual/declarative-setup.md` ("Clusters", "Skipping Cluster Reconciliation", "EKS", "GKE", "AKS", "Auto respect RBAC for controller") at v3.6.3
- `argo-cd` `docs/operator-manual/cluster-management.md` at v3.6.3
- `argo-cd` `docs/user-guide/projects.md` ("Project scoped Repositories and Clusters") at v3.6.3
- `argo-cd` `docs/operator-manual/feature-maturity.md` at v3.6.3
- `argo-cd` `util/db/cluster.go` (`ListClusters`, `CreateCluster`, `WatchClusters`, `GetCluster`, `GetClusterServersByName`, `UpdateCluster`, `DeleteCluster`, `clusterToSecret`, `SecretToCluster`, `getLocalCluster`) at v3.6.3
- `argo-cd` `util/db/secrets.go` (`URIToSecretName`, `addSecretMetadata`, `deleteSecret`, `watchSecrets`) at v3.6.3
- `argo-cd` `util/settings/cluster_informer.go` (`NewClusterInformer`, `GetClusterByURL`, `GetClusterServersByName`, `collectClusters`, `secretToCluster`) and `util/settings/settings.go` (`IsInClusterEnabled`) at v3.6.3
- `argo-cd` `pkg/apis/application/v1alpha1/types.go` (`Cluster`, `Sanitized`, `Equals`, `ClusterConfig`, `AWSAuthConfig`, `ExecProviderConfig`, `TLSClientConfig`, `rawRestConfig`, `RESTConfig`, `SetK8SConfigDefaults`, `ParseProxyUrl`), `cluster_constants.go`, `application_defaults.go`, `app_project_types.go` (`IsDestinationPermitted`) at v3.6.3
- `argo-cd` `cmd/argocd-k8s-auth/commands` (`aws.go`, `gcp.go`, `azure_cgo.go`, `azure_no_cgo.go`) at v3.6.3
- `argo-cd` `cmd/argocd/commands/cluster.go` (`NewClusterAddCommand`, `NewClusterRemoveCommand`, `NewClusterRotateAuthCommand`, `NewClusterSetCommand`) and `cmd/util/cluster.go` (`NewCluster`, `AddClusterFlags`, `GetKubePublicEndpoint`) at v3.6.3
- `argo-cd` `cmd/argocd/commands/admin/cluster.go` (`NewGenClusterConfigCommand`, `NewClusterConfig`, `NewClusterEnableNamespacedMode`, `GenerateToken`) at v3.6.3
- `argo-cd` `util/clusterauth/clusterauth.go` (`InstallClusterManagerRBAC`, `GetServiceAccountBearerToken`, `getOrCreateServiceAccountTokenSecret`, `UninstallClusterManagerRBAC`, `GenerateNewClusterManagerSecret`, `RotateServiceAccountSecrets`) at v3.6.3
- `argo-cd` `server/cluster/cluster.go` (`CreateClusterRBACObject`, `Create`, `getClusterWith403IfNotExist`, `RotateAuth`, `toAPIResponse`, `InvalidateCache`) at v3.6.3
- `argo-cd` `util/argo/argo.go` (`GetDestinationServer`, `GetDestinationCluster`, `GetAppProjectByName`, `ValidateRepo`) at v3.6.3
- `argo-cd` `controller/clusterinfoupdater.go` and `controller/metrics/clustercollector.go` at v3.6.3
- `argo-cd` `common/common.go` (secret type label, `BearerTokenTimeout`, `DefaultSystemNamespace`, auto-label keys) at v3.6.3
- Kubernetes documentation, "Managing Service Accounts" (token controller deletes a ServiceAccount's token Secrets when the ServiceAccount is deleted), https://kubernetes.io/docs/reference/access-authn-authz/service-accounts-admin/ (read 2026-11-30)
- Kubernetes documentation, "Authenticating", section "client-go credential plugins", https://kubernetes.io/docs/reference/access-authn-authz/authentication/ (read 2026-11-30)
- GitHub security advisories GHSA-hr74-g9pw-j38m, GHSA-fwr2-64vr-xv9m, GHSA-3jfq-742w-xg8j, GHSA-3cqf-953p-h5cp, from https://api.github.com/repos/argoproj/argo-cd/security-advisories (read 2026-11-30)

## Key takeaways

- A cluster is a Secret labelled `argocd.argoproj.io/secret-type: cluster` in the Argo CD namespace; the informer converts it to a `Cluster` once and indexes it by server, name and project.
- A broken `config` JSON or a missing label makes a cluster vanish silently; duplicate servers pick a credential arbitrarily, duplicate names fail loudly.
- `in-cluster` needs no Secret, uses the pod's own ServiceAccount unless a token is supplied, ignores exec and TLS settings, and can be disabled with `cluster.inClusterEnabled: "false"`.
- `rawRestConfig` tries in-cluster, then `awsAuthConfig`, then `execProviderConfig`, then static credentials; `argocd-k8s-auth` provides token-based auth for EKS, GKE and AKS without static secrets.
- `argocd cluster add` installs `argocd-manager` with a wildcard ClusterRole (or per-namespace Roles) and a non-expiring legacy token, tested from the API server pod. `rm` cleans up only part of it.
- Project-scoped clusters become implicit destinations of their project; `permitOnlyProjectScopedClusters` limits a project to them; `clusters` RBAC uses `<project>/<server>`.
- The API never returns tokens, keys or exec config, but anyone who can read Secrets in the Argo CD namespace gets everything, and client-side `kubectl apply` copies credentials into an annotation.

## Common misconceptions

- **"`argocd cluster add` gives Argo CD just what it needs."** It gives it all verbs on all resources and non-resource URLs, through a token that never expires.
- **"Removing the cluster cleans up the target cluster."** Only the ClusterRole, ClusterRoleBinding and `kube-system/argocd-manager`, and only if a kubeconfig context with the cluster's name exists.
- **"Cluster Secrets can be read through the Argo CD API by admins."** The API sanitises them; the Kubernetes Secrets are the boundary.
- **"IRSA makes Argo CD least privilege."** It removes the static secret, not the permissions; the access entry decides those.
- **"Setting `namespaces` is a security boundary."** It limits what the controller watches and syncs, but the credential's own RBAC on the target cluster is the real limit, as GHSA-3jfq-742w-xg8j showed.
- **"The cluster name is just a label."** It is how `destination.name` resolves, and it must be unique; the server URL must be unique too.
- **"A freshly added cluster showing Unknown is broken."** The controller connects only when an Application targets the cluster.

## Self-check questions

1. A cluster Secret has `name`, `server` and `config`, but the cluster does not appear anywhere and nothing is logged. List two causes.
2. Which credential does Argo CD use for a Secret with `server: https://kubernetes.default.svc` and only `tlsClientConfig.caData` in `config`?
3. A Secret sets both `awsAuthConfig` and `execProviderConfig`. Which runs, and where is that decided?
4. What exactly does `argocd cluster add staging --namespace shop` create on `staging`, and what does `argocd cluster rm staging` remove later?
5. Why can `argocd cluster add` fail with a version error when `kubectl --context staging version` works on your laptop?
6. How long does the EKS token from `argocd-k8s-auth aws` claim to be valid, and what is it made of?
7. A project has `permitOnlyProjectScopedClusters: true` and a destination entry for an unscoped cluster `staging`. Can its Applications deploy to `staging`?
8. Why did GHSA-hr74-g9pw-j38m affect only clusters registered with `kubectl apply`?

> [!success]- Answers
> 1. The Secret lacks the `argocd.argoproj.io/secret-type: cluster` label, or it is in a namespace other than Argo CD's; both make it invisible to the label-filtered informer in the Argo CD namespace. (A broken `config` JSON also hides it, but that does log `Failed to convert secret ...`.)
> 2. The application controller's own ServiceAccount, through `rest.InClusterConfig`. The in-cluster branch of `rawRestConfig` only overrides `username`, `password` and `bearerToken`; `tlsClientConfig` is ignored there.
> 3. `awsAuthConfig`. The `switch` in `Cluster.rawRestConfig` (`pkg/apis/application/v1alpha1/types.go`) checks it before `execProviderConfig`.
> 4. The ServiceAccount `kube-system/argocd-manager`, a Role `argocd-manager-role` with all verbs on all resources and a RoleBinding `argocd-manager-role-binding` in `shop`, and the Secret `kube-system/argocd-manager-long-lived-token`. `rm` deletes the Argo CD Secret, then, using a kubeconfig context named `staging`, tries to delete the ClusterRoleBinding and ClusterRole (absent here) and the ServiceAccount; the Role and RoleBinding in `shop` stay. The token Secret goes with the ServiceAccount through Kubernetes garbage collection.
> 5. The API server's `Create` calls `GetServerVersion` from the Argo CD server pod with the new credentials. If the kubeconfig's server address is reachable only from your laptop (a tunnel, `127.0.0.1`, a private DNS name), the server pod cannot reach it.
> 6. 14 minutes (`presignedURLExpiration` of 15 minutes minus one). It is `k8s-aws-v1.` followed by the base64url-encoded presigned STS `GetCallerIdentity` URL, signed with the header `x-k8s-aws-id: <cluster name>`.
> 7. No. `IsDestinationPermitted` first matches the destination, then, with `permitOnlyProjectScopedClusters`, also requires a cluster scoped to that project with the same name or server.
> 8. Client-side `kubectl apply` stores the whole applied manifest, including the Secret's `config`, in `kubectl.kubernetes.io/last-applied-configuration`, and the cluster generator passed annotations to templates. The API and `argocd cluster add` create Secrets without that annotation, and server-side apply does not add it.

## Exercises

1. Read `Cluster.rawRestConfig` and `SetK8SConfigDefaults` in `pkg/apis/application/v1alpha1/types.go`. Draw the resulting HTTP transport stack for an `awsAuthConfig` cluster with a `proxyUrl`, and list every environment variable that changes its behaviour.
2. Design a least-privilege registration for a cluster where Argo CD deploys only Deployments, Services, ConfigMaps and Ingresses in three namespaces, plus `Namespace` objects. Write the ServiceAccount, Roles, ClusterRole, the cluster Secret and the `argocd-cm` settings, and predict what the controller does with every other resource type.
3. Read `util/clusterauth/clusterauth.go` and write a cleanup script specification that removes everything `argocd cluster add --namespace a --namespace b --system-namespace argocd-system` created.
4. Read `server/cluster/cluster.go` `RotateAuth` and `util/clusterauth` `GenerateNewClusterManagerSecret`. Explain why rotation cannot work for a token created with `kubectl create token`, and design a rotation process for that case.
5. Read GHSA-3jfq-742w-xg8j. For your own instance, list which cluster Secret fields are the only thing preventing a team from deploying cluster-scoped resources, and what AppProject setting would back them up.

## What changed in your mental model?

Before: a cluster is something you add with one CLI command, after which Argo CD "has access". After: a cluster is a labelled Secret that the informer parses once and indexes by server, name and project; its `config` is turned into a client-go configuration by a fixed-order switch that may run a credential plugin inside Argo CD's own pods; and `argocd cluster add` is just one way to produce that Secret, one that installs a wildcard role and a token that never expires. The credential's power on the target cluster, the uniqueness of server and name, and who can write or read those Secrets are what actually matter.

## Can you explain this to a teammate?

A teammate added ten clusters with `argocd cluster add`, manages Argo CD from Git, and now wants "everything declarative". In two minutes, explain what each cluster Secret contains, what is installed on each target cluster, why exporting the Secrets with `kubectl apply` into Git is a bad idea, and what you would do instead (server-side apply, a secrets manager, cloud identity or scoped ServiceAccounts).

## Red-team this design

> Ravi manages 40 clusters from one Argo CD. All were added with `argocd cluster add` years ago, so each has `argocd-manager` with the wildcard ClusterRole and a legacy token. To make the setup declarative, he exported the cluster Secrets and now applies them from a private Git repository with `kubectl apply` in a CI job. Team leads have `clusters, update, *` so they can add labels for ApplicationSets themselves, and several teams create ApplicationSets in their own namespaces. One cluster is reached through a corporate proxy configured in its Secret. Argo CD is on v3.5.2.

What can go wrong?

> [!success]- Discussion
> - **Credentials in Git.** The private repository now holds 40 cluster-admin tokens that never expire; anyone with read access to it, or to CI logs, owns every cluster. Use a secrets manager or cloud identity, and rotate all tokens.
> - **last-applied-configuration.** Client-side `kubectl apply` copies the full Secret into the annotation. On v3.5.2, GHSA-hr74-g9pw-j38m (fixed in v3.5.7) lets anyone who can create an ApplicationSet read every cluster's credentials through the cluster generator. Upgrade, strip the annotation, and switch to server-side apply.
> - **`clusters, update, *` for team leads.** A cluster update can change the proxy (route traffic through a host the attacker controls), turn on `insecure`, swap the credential, remove `namespaces`, or scope the cluster into another project. Reserve cluster updates for admins; let teams propose label changes in Git.
> - **Wildcard ClusterRole everywhere.** Any AppProject mistake becomes cluster-admin on 40 clusters. Replace `argocd-manager` with scoped ServiceAccounts, `respectRBAC`, namespaced mode where possible, or impersonation.
> - **Two writers.** CI applies the Secrets while the API (labels, invalidate cache, `rotate-auth`) rewrites them; each overwrites the other.
> - **Fix:** upgrade; cloud identity or scoped, rotated tokens kept outside Git; server-side apply for any Secret applied from automation; admin-only cluster RBAC; one writer per Secret.

## Common interview and system-design question

*"How does a central Argo CD authenticate to the clusters it manages, and how would you secure it?"* A strong answer covers storage (labelled Secrets in the Argo CD namespace, sanitised by the API, Kubernetes Secret RBAC as the real boundary, server-side apply or a secrets operator instead of client-side apply), resolution (unique server and name, `destination.name` versus `server`, the in-cluster special case), authentication options in their precedence order (in-cluster ServiceAccount, AWS IAM through `argocd-k8s-auth`, exec plugins for GKE and AKS, static tokens and certificates), scope (scoped ServiceAccounts or access entries instead of `argocd-manager`'s wildcard role, namespaced mode, `respectRBAC`, impersonation), lifetime (short-lived cloud tokens versus non-expiring legacy tokens and `rotate-auth`), tenancy (project-scoped clusters, `permitOnlyProjectScopedClusters`, `clusters` RBAC treated as admin-level) and observability (connection status metrics and conditions). Strong candidates point out that the credential's power is what any Application on that cluster effectively has, so AppProjects and the credential's RBAC must both hold.

## What to build next

Read [[02 - App of Apps and Cluster Bootstrapping]] to see how a newly registered cluster gets its baseline applications, then [[03 - Hub-and-Spoke vs Instance per Cluster]] for whether one instance should hold all these credentials at all, and [[07 - The Argo CD Agent]] for a design that does not. If you run an instance, list its cluster Secrets and check each for the `last-applied-configuration` annotation, duplicate servers, and the permissions of the identity behind it.

**Next:** [[02 - App of Apps and Cluster Bootstrapping]]
