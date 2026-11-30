#argocd #events #rbac #secrets #multi-tenancy

# Argo Events security and service accounts

> [!abstract] What you will learn
> - The identities in an Argo Events installation (controller, admission webhook, EventSource pods, Sensor pods, triggered workloads, bus clients) and exactly what each one can do at v1.9.11.
> - Why the right to create or edit a Sensor or EventSource is close to the right to run a pod in that namespace with any of its service accounts and Secrets, and how Kubernetes RBAC aggregation hands that right to every `edit` user.
> - What the pod `template` still lets an author set after GHSA-hmp7-x699-cvhq (CVE-2025-32445), and how Pod Security Admission closes the rest.
> - How to give each Sensor and EventSource the smallest service account, following `docs/service-accounts.md` and the code paths that use it.
> - Why event data is untrusted input, and the four places it can turn into privilege: parameters, template-level parameters, trigger sources and logs.
> - How to protect the EventBus as a trust boundary with credentials, NetworkPolicy and one bus per tenant.
> - What the three published Argo Events advisories teach, and a hardening checklist you can apply namespace by namespace.

## The problem

Ravi has run Argo Events for a year in one namespace, `argo-events`, with the example service account `operate-workflow-sa` from the repository. Three teams now want their own Sensors. One asks for a Sensor that creates Deployments, another for one that calls an internal API with a token, the third for a webhook from a SaaS product. Before saying yes, Ravi needs answers he does not have: who can make a Sensor do what, which Secrets end up where, what an event sender on the internet can influence, and what stops one team from using another team's credentials.

Argo Events is unusual among Kubernetes add-ons because its custom resources describe pods (each EventSource and Sensor becomes a Deployment), carry references to credentials (every Secret a trigger names is mounted), and turn data from outside the cluster into API calls inside it. Security therefore has three faces: the people who write Argo Events resources, the events that flow through them, and the infrastructure between (controller, bus, webhook). The defaults are built for a single trusted team. This chapter maps each face to the code and to the controls that make a shared installation safe.

## Trust boundaries

```mermaid
flowchart LR
    subgraph OUT["Outside the cluster"]
        SND["Event senders (Git server, SaaS, anyone who reaches the endpoint)"]
        EXT["Trigger targets (HTTP APIs, Slack, Kafka, Lambda)"]
    end
    subgraph AUTH["Authors (Kubernetes API users)"]
        AU["Users with edit on the namespace or on Argo Events kinds"]
    end
    subgraph CP["Namespace argo-events: control plane"]
        CTRL["controller-manager (argo-events-sa, cluster-wide)"]
        WH["Optional admission webhook (argo-events-webhook-sa)"]
    end
    subgraph NS["Team namespace"]
        ES["EventSource pod (template SA)"]
        BUS["EventBus (credentials Secret)"]
        SE["Sensor pod (template SA, mounted Secrets)"]
        WL["Triggered Workflows and objects (their own SAs)"]
    end
    SND -->|"1 untrusted payload"| ES
    AU -->|"2 writes CRs"| CTRL
    CTRL -->|"creates Deployments, mounts Secrets"| ES
    CTRL --> SE
    ES -->|"3 bus credentials"| BUS
    BUS --> SE
    SE -->|"4 SA token"| WL
    SE -->|"5 credentials from Secrets"| EXT
```

The numbered edges are where trust changes: (1) the outside world talks to an EventSource; (2) authors ask the controller to build pods; (3) pods authenticate to the bus; (4) the Sensor acts in the cluster with its service account; (5) the Sensor acts outside the cluster with credentials from Secrets.

## The identities

| Identity | Defined in | What it can do at v1.9.11 |
|---|---|---|
| `argo-events-sa` (controller) | `manifests/install.yaml`, ClusterRole `argo-events-role` bound cluster-wide | All verbs on the three Argo Events kinds; create, get, list, watch, update, patch, delete on pods, `pods/exec`, ConfigMaps, Services, PersistentVolumeClaims, Deployments and StatefulSets; create, get, list, update, patch, delete on **Secrets in every namespace**; Leases; Events |
| `argo-events-sa` (namespaced install) | `manifests/namespace-install.yaml`, Role `argo-events-role` | The same verbs, limited to the controller's namespace |
| `argo-events-webhook-sa` | `manifests/install-validating-webhook.yaml` | Full access to Secrets cluster-wide (for its serving certificate), ValidatingWebhookConfigurations, read on Argo Events kinds, ConfigMaps, Deployments and ClusterRoles |
| EventSource pod | `spec.template.serviceAccountName` on the EventSource, else the namespace's `default` | Whatever you bind to it. Only the `resource` source type needs Kubernetes access |
| Sensor pod | `spec.template.serviceAccountName` on the Sensor, else `default` | Whatever you bind to it. Needed for `k8s` and `argoWorkflow` triggers |
| Triggered Workflow or object | The created object's own spec (for Workflows, `spec.serviceAccountName`) | Its own RBAC, independent of the Sensor |
| Bus client | The EventBus credential Secret, mounted at `/etc/eventbus/auth/auth.yaml` in every EventSource and Sensor pod that uses the bus | Publish and subscribe on the bus ([[02 - The EventBus]]) |

Two observations frame the rest of the chapter. The controller holds cluster-wide Secret access, so the controller pod is as sensitive as anything in the cluster; a namespaced install shrinks that to one namespace. And the controller never checks whether the author of a Sensor may use the service account or the Secrets the Sensor names: it simply creates a Deployment that uses them.

`install.yaml` also creates three ClusterRoles labelled `rbac.authorization.k8s.io/aggregate-to-admin`, `aggregate-to-edit` and `aggregate-to-view`. Kubernetes aggregates them into the built-in `admin`, `edit` and `view` roles, so **every user with `edit` in a namespace can create and change Sensors, EventSources and EventBuses there** without any further grant.

## What an author really gets

Writing a Sensor or an EventSource is writing a pod specification plus a list of credentials, executed by a controller with more rights than the author.

### Any service account in the namespace

`buildDeploymentSpec` (`pkg/reconciler/sensor/resource.go`, and the same in `pkg/reconciler/eventsource/resource.go`) copies `spec.template.serviceAccountName` into the pod spec. Kubernetes checks the controller's right to create the Deployment, not the author's right to use that service account. An author who can edit a Sensor can therefore run the Sensor, and every trigger in it, as any service account in the namespace, including one bound to broad roles for some other purpose.

### Any Secret and ConfigMap in the namespace

`VolumesFromSecretsOrConfigMaps` (`pkg/shared/util/util.go`) walks the whole Sensor or EventSource spec by reflection, collects every `SecretKeySelector` and `ConfigMapKeySelector`, and mounts each one into the pod at `/argo-events/secrets/<name>/<key>` or `/argo-events/config/<name>/<key>`. That is how triggers and sources read credentials (`GetSecretFromVolume`), and it is intended. Its consequence is that naming a Secret is enough to use it: an HTTP trigger with a `secureHeaders` entry pointing at `secretKeyRef: {name: billing-db, key: password}` sends that password as a header to whatever URL the trigger names. Kubernetes RBAC on `get secrets` is not consulted for the author. With a Kafka EventBus the Sensor pod also mounts the bus's own SASL and TLS Secrets.

### Most of the pod specification

`Template` (`pkg/apis/events/v1alpha1/template.go`) and `Container.ApplyToContainer` decide what the author can set:

| Settable by the author at v1.9.11 | Not settable |
|---|---|
| Pod: `serviceAccountName`, `volumes` (any volume type), `securityContext`, `nodeSelector`, `tolerations`, `affinity`, `imagePullSecrets`, `priorityClassName`, `priority`, pod labels and annotations | Container `image`, `command`, `args`, `ports` |
| Container: `resources`, `imagePullPolicy`, `securityContext`, `env`, `envFrom`, `volumeMounts` | |

The right-hand column is the fix for GHSA-hmp7-x699-cvhq (CVE-2025-32445, critical, published 2025-04-13, fixed in v1.9.6). The advisory explains that `spec.template.container` used to be a full Kubernetes `Container` merged over the generated one, so "any specification under `container` such as `command`, `args`, `securityContext`, `volumeMount` can be specified", and its proof of concept ran a different image with `privileged: true`, `SYS_ADMIN` and the host's root filesystem mounted. The patch, in the advisory's words, means "only limited properties under `spec.template.container` are allowed".

> [!danger] The template can still ask for a privileged pod
> After the fix, the author can no longer replace the image or the command, but `securityContext` (pod and container), `volumes` of any type including `hostPath`, and `volumeMounts` are still passed through. The controller will create a Sensor or EventSource pod that is privileged and mounts the node's filesystem if the spec asks for it. Nothing in the controller or the optional admission webhook (which runs the same `ValidateSensor` and `ValidateEventSource`) restricts these fields. Enforce Pod Security Admission at `baseline` or `restricted` on every namespace where untrusted or semi-trusted authors can write Argo Events resources.

### The trigger power of the service account

Finally, the author decides what the triggers do with the service account: create any object kind it may create, in any namespace it may reach, filled with event data. A Sensor is a long-running program whose behaviour is defined by whoever can edit it.

> [!warning] Treat Argo Events write access like pod creation plus Secret read
> For a user who can already create pods with any service account and read every Secret in the namespace, Argo Events adds nothing. For a user you meant to give "only Sensors", it adds all of it. Grant write access to Argo Events kinds only where you would grant those, and keep namespaces small enough that "any Secret in the namespace" is an acceptable blast radius.

## Service accounts done right

`docs/service-accounts.md` at v1.9.11 gives the rules; the code confirms them.

### EventSources

The doc says a service account is "not needed for all EventSource types except `resource`". A `resource` EventSource watches Kubernetes objects and needs `list` and `watch` on them, namespaced with a Role or cluster-wide with a ClusterRole. Two more cases need Kubernetes access that this sentence of the doc does not mention: a `calendar` source with catch-up `persistence` reads and writes a ConfigMap (`docs/eventsources/calendar-catch-up.md` asks for `get`, `create` and `update` on ConfigMaps, and says `create` can be dropped if the ConfigMap already exists), and any EventSource with the annotation `events.argoproj.io/leader-election: k8s` needs `get`, `create` and `update` on `leases` (`docs/eventsources/ha.md`). Every other source type talks only to external systems, the bus and its mounted Secrets.

For those, the pod still gets the namespace's `default` service account and, unless that account opts out, its API token. Create a dedicated service account with `automountServiceAccountToken: false` (a field of the Kubernetes ServiceAccount object) and name it in `spec.template.serviceAccountName`, so a compromised EventSource pod (it parses untrusted input from the internet) holds no Kubernetes credential at all.

### Sensors

The doc says a Sensor service account "is only needed when a `k8s` trigger or `argoWorkflow` trigger is defined", and lists:

- `argoWorkflow` with `submit`: `create` and `list` on `workflows.argoproj.io` (the `list` is used by `Execute` to find the Workflow it just created by its labels).
- `argoWorkflow` with `resubmit`, `retry`, `resume` or `suspend`: `update` and `get` on `workflows.argoproj.io`.
- `k8s`: `create` on the target resource. From the code (`standard-k8s.go`): `update` and `patch` operations first `get` the object and then `update` or `patch` it, and create it if it is missing, so they need `get`, `update` or `patch`, and `create`. `delete` needs `get` and `delete`. A `policy.k8s` needs `get` on the created object to poll its labels. `liveObject: true` needs `get`.
- AWS Lambda, HTTP, Slack, NATS, Kafka and OpenWhisk: no service account.

The repository's `examples/rbac/sensor-rbac.yaml` grants `operate-workflow-sa` the verbs `"*"` on `workflows`, `workflowtemplates`, `cronworkflows` and `clusterworkflowtemplates`, and the doc itself warns that it "has more permissions than needed". Do not copy it. With `*` on WorkflowTemplates, an event-controlled parameter or a compromised Sensor can rewrite the pipeline definitions every other Workflow uses.

If the Sensor uses the Kubernetes Lease election (annotation `events.argoproj.io/leader-election: k8s`), its service account also needs `get`, `create` and `update` on `leases` in `coordination.k8s.io`, as `docs/sensors/ha.md` shows.

### The triggered workload

The doc's last section is easy to skip: the Workflow a Sensor submits runs as the service account in its own spec, "**NOT** `spec.template.serviceAccountName`". Give pipeline Workflows their own least-privilege account ([[09 - Executors, the Pod Model and Security Context]]) and never let event data choose it (see parameters below).

## Hardening the pods

The controller sets no security context on EventSource and Sensor pods; only the user's template does. The image is built `FROM scratch` with no `USER` (the v1.9.11 `Dockerfile`), so by default the process runs as user 0. The controller-manager's own Deployment in `install.yaml` runs as non-root (`runAsNonRoot: true`, `runAsUser: 9731`), which shows the binary works as a non-root user.

Pod Security Admission is the Kubernetes built-in admission controller that applies the Pod Security Standards (three profiles: `privileged`, `baseline` and `restricted`) per namespace through labels such as `pod-security.kubernetes.io/enforce: restricted`. Its enforcement applies to the pods a controller creates, not to the Deployment, so a violating Sensor still gets a Deployment (with a warning) but no pods. Under `restricted`, pods must run as non-root, must not allow privilege escalation, must drop all capabilities, must set a `RuntimeDefault` or `Localhost` seccomp profile, and may use only a short list of volume types (no `hostPath`). The generated EventSource and Sensor pods use only `emptyDir`, `secret` and `configMap` volumes, so they can meet `restricted` once the template sets the security contexts.

```yaml
# not-validated: fragment of an EventSource or Sensor spec
template:
  serviceAccountName: deploy-gate-submitter
  securityContext:
    runAsNonRoot: true
    runAsUser: 9731
    seccompProfile:
      type: RuntimeDefault
  container:
    securityContext:
      allowPrivilegeEscalation: false
      capabilities:
        drop: ["ALL"]
      readOnlyRootFilesystem: true
```

`/tmp` is an `emptyDir` in both pod types (`buildDeployment`), and the Sensor writes its temporary files there (the Workflow temp file, Git clones, the graft election log `/tmp/graft.log`).

> [!question] Verify against current documentation
> Whether every EventSource type and the bundled `argo` CLI work with `readOnlyRootFilesystem: true` is not stated in the v1.9.11 docs. The Sensor's own temporary files go to `/tmp`; test your source and trigger types before enforcing it.

## Event data is untrusted input

Every byte of an event's data comes from whoever sent it to the EventSource. Webhook authentication ([[03 - EventSources and Webhook Authentication]]) narrows who that is, but even an authenticated Git server relays content (branch names, commit messages, pull-request titles) written by anyone who can open a pull request. Four places turn that data into power.

1. **Resource parameters.** A parameter copies event data into the object the Sensor's service account creates ([[05 - Triggers and Trigger Conditions]]). Write only into narrow value fields (a Workflow parameter value, a label value). Never write event data into `metadata.namespace`, `spec.serviceAccountName`, an `image`, `command` or `args`, a `workflowTemplateRef.name`, or into a whole block with `useRawData: true`. Inside the Workflow, treat the parameter as untrusted too: a branch name in a shell command is a command injection ([[04 - Parameters, Variables and Expressions]]).
2. **Template-level parameters.** `triggers[].parameters` rewrite the trigger template itself, including the source location, the target URL of an HTTP trigger, the `args` of an `argoWorkflow` trigger, and other parameters' `dataKey` and `dest` (the parameterization tutorial demonstrates exactly that). Feeding them from event data gives the event sender control over what is created and where. Avoid them for anything but constant inputs.
3. **Trigger sources.** A `url` source skips TLS verification unless `verifyCert: true`; a `git` source with `insecureIgnoreHostKey: true` skips SSH host key checks; any remote source moves the definition of what the trigger creates out of the reviewed Sensor. GHSA-qpgx-64h2-gc3c (CVE-2022-25856, fixed in v1.7.1) was a path traversal in the Git trigger source that let a crafted repository make the Sensor read files elsewhere in the pod; the fix refuses a final file that is a symlink. Prefer `resource` sources and `workflowTemplateRef` to Git-managed templates.
4. **Logs and downstream copies.** The webhook payload keeps request headers ([[01 - Event-Driven Architecture with Argo Events]]), and the Sensor's filter warnings print the whole event data ([[04 - Sensors, Dependencies and Filters]]). Project events down to the needed fields with a `transform`, keep production at `info` level, and do not copy headers into created objects.

Filters are part of this defence: an unanchored regex or a filter that passes events with no data lets through events you meant to drop ([[04 - Sensors, Dependencies and Filters]]).

## The EventBus is a trust boundary

The bus credential Secret is mounted into every EventSource and Sensor pod that uses the bus. Anyone who holds it, and can reach the bus, can publish a CloudEvent with any `source` and `subject` and thereby inject an event that looks exactly like one from an authenticated EventSource, bypassing webhook authentication entirely. They can also subscribe and read every event. That makes three controls necessary:

- **Restrict who can read the credential.** It is a Secret in the namespace, so it falls under the same "anyone who can name a Secret in a Sensor" rule as everything else.
- **Restrict who can reach the bus.** A NetworkPolicy (a Kubernetes object that limits which pods may connect to which) on the EventBus pods, allowing the client port 4222 only from EventSource and Sensor pods, and the cluster port only between bus pods. The JetStream client does not verify the server certificate on a native bus ([[02 - The EventBus]]), which makes network isolation the main protection against impersonation inside the cluster.
- **One bus per tenant.** Subjects, consumers and key-value buckets contain no namespace ([[02 - The EventBus]]), so a shared bus mixes tenants' events.

## Multi-tenant design

```mermaid
flowchart TB
    subgraph CP["argo-events (platform)"]
        C["controller-manager (cluster-wide) or one namespaced controller per tenant"]
    end
    subgraph A["team-a (PSA restricted, NetworkPolicy)"]
        A1["EventBus default"]
        A2["EventSources: SA without token"]
        A3["Sensors: one least-privilege SA per Sensor"]
    end
    subgraph B["team-b (PSA restricted, NetworkPolicy)"]
        B1["EventBus default"]
        B2["EventSources"]
        B3["Sensors"]
    end
    C --> A1
    C --> A2
    C --> A3
    C --> B1
    C --> B2
    C --> B3
```

- **A namespace per team** with its own EventBus, its own service accounts and its own Secrets. Within a namespace, every author can effectively use every service account and Secret, so the namespace is the tenant boundary.
- **Pod Security Admission** at `restricted` (or at least `baseline`, which already forbids privileged containers, host namespaces and `hostPath`) on every tenant namespace.
- **NetworkPolicy** around the bus, and egress limits on Sensor pods if triggers should only reach known endpoints.
- **Who may write Argo Events kinds.** Because of the `aggregate-to-edit` role, that is everyone with `edit`. If some users should have `edit` without Argo Events, remove the aggregation labels from the install or manage those users with narrower custom roles.
- **Manage Sensors through Git and Argo CD** with review, so the effective author is the review process rather than any individual with `kubectl` ([[06 - Sync Impersonation and Multi-Tenant Designs]] covers how Argo CD itself can be limited per tenant).
- **Controller scope.** The cluster-wide controller holds cluster-wide Secret access. Where that is unacceptable, run namespaced installs (`--namespaced`, one controller per managed namespace, [[07 - Argo Events HA, DR and Operations]]).

## Published advisories

The GitHub security advisory list for `argoproj/argo-events` (read 2026-11-30) contains three advisories:

| Advisory | Severity | Fixed in | What it was | Lesson |
|---|---|---|---|---|
| GHSA-hmp7-x699-cvhq (CVE-2025-32445) | Critical | v1.9.6 | EventSource and Sensor `spec.template.container` accepted any container field, so authors could run arbitrary images and commands, privileged, with host mounts | CR authors are pod authors; the fix removed image, command and args but left security context and volumes, so Pod Security Admission is still required |
| GHSA-5q86-62xr-3r57 (CVE-2022-31054) | High | v1.7.1 | Several webhook-style EventSources read request bodies with `ioutil.ReadAll`, so a large request could exhaust memory | Untrusted input needs size limits ([[03 - EventSources and Webhook Authentication]] covers the current body limits) |
| GHSA-qpgx-64h2-gc3c (CVE-2022-25856) | High | v1.7.1 | Path traversal in the Git trigger source through symlinks or `../` | Remote trigger sources are code supplied by someone other than the Sensor's reviewer |

The last two came from a security audit by Ada Logics, "sponsored by CNCF and facilitated by OSTIF", as both advisories credit. [[09 - Past Argo Advisories and What They Teach]] compares them with advisories across the Argo projects.

## Example

Ravi onboards team A into the namespace `team-a`. Everything below is applied by Argo CD from the team's Git repository; the namespace labels and NetworkPolicy come from the platform repository.

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: team-a
  labels:
    pod-security.kubernetes.io/enforce: restricted
    pod-security.kubernetes.io/warn: restricted
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: webhook-eventsource
  namespace: team-a
automountServiceAccountToken: false
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: ci-submitter
  namespace: team-a
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: ci-submitter
  namespace: team-a
rules:
  - apiGroups: ["argoproj.io"]
    resources: ["workflows"]
    verbs: ["create", "list"]
  - apiGroups: ["coordination.k8s.io"]
    resources: ["leases"]
    verbs: ["get", "create", "update"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: ci-submitter
  namespace: team-a
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: ci-submitter
subjects:
  - kind: ServiceAccount
    name: ci-submitter
    namespace: team-a
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: eventbus-clients-only
  namespace: team-a
spec:
  podSelector:
    matchLabels:
      controller: eventbus-controller
      eventbus-name: default
  policyTypes: ["Ingress"]
  ingress:
    - from:
        - podSelector:
            matchExpressions:
              - key: controller
                operator: In
                values: ["eventsource-controller", "sensor-controller"]
      ports:
        - port: 4222
          protocol: TCP
    - from:
        - podSelector:
            matchLabels:
              controller: eventbus-controller
              eventbus-name: default
---
apiVersion: argoproj.io/v1alpha1
kind: EventSource
metadata:
  name: git-push
  namespace: team-a
spec:
  template:
    serviceAccountName: webhook-eventsource
    securityContext:
      runAsNonRoot: true
      runAsUser: 9731
      seccompProfile:
        type: RuntimeDefault
    container:
      securityContext:
        allowPrivilegeEscalation: false
        capabilities:
          drop: ["ALL"]
  webhook:
    push:
      port: "12000"
      endpoint: /push
      method: POST
      authSecret:
        name: git-webhook-token
        key: token
---
apiVersion: argoproj.io/v1alpha1
kind: Sensor
metadata:
  name: ci-on-push
  namespace: team-a
  annotations:
    events.argoproj.io/leader-election: k8s
spec:
  replicas: 2
  template:
    serviceAccountName: ci-submitter
    securityContext:
      runAsNonRoot: true
      runAsUser: 9731
      seccompProfile:
        type: RuntimeDefault
    container:
      securityContext:
        allowPrivilegeEscalation: false
        capabilities:
          drop: ["ALL"]
  dependencies:
    - name: push
      eventSourceName: git-push
      eventName: push
      transform:
        jq: '{body: {ref: .body.ref, after: .body.after}}'
      filters:
        data:
          - path: body.ref
            type: string
            value:
              - "^refs/heads/main$"
          - path: body.after
            type: string
            value:
              - "^[0-9a-f]{40}$"
  triggers:
    - template:
        name: run-ci
        argoWorkflow:
          operation: submit
          source:
            resource:
              apiVersion: argoproj.io/v1alpha1
              kind: Workflow
              metadata:
                generateName: ci-build-
              spec:
                serviceAccountName: ci-runner
                workflowTemplateRef:
                  name: ci-build
                arguments:
                  parameters:
                    - name: revision
                      value: unknown
          parameters:
            - src:
                dependencyName: push
                dataKey: body.after
              dest: spec.arguments.parameters.0.value
```

What each piece buys:

- **Namespace labels** make Pod Security Admission reject any pod in `team-a` that does not meet `restricted`, including a Sensor pod whose template asks for `privileged` or `hostPath`.
- **`webhook-eventsource`** has no token, so the internet-facing EventSource pod holds no Kubernetes credential. It still mounts `git-webhook-token`, because the spec names it.
- **`ci-submitter`** can create and list Workflows and maintain the election Lease, nothing else: no WorkflowTemplates, no Secrets, no other namespaces.
- **The NetworkPolicy** lets only EventSource and Sensor pods reach the bus client port, and bus pods reach each other.
- **The Sensor** projects the event to two fields, anchors both filters, writes the only event-derived value into a Workflow parameter value, and pins the Workflow's own service account (`ci-runner`) in the source rather than taking it from the event.

> [!info] Built from
> `argo-events` `docs/service-accounts.md`, `docs/sensors/ha.md`, `examples/rbac/sensor-rbac.yaml`, `manifests/install.yaml` and `pkg/reconciler/sensor/resource.go` at v1.9.11, the advisories GHSA-hmp7-x699-cvhq, GHSA-5q86-62xr-3r57 and GHSA-qpgx-64h2-gc3c, and the Kubernetes Pod Security Standards and Pod Security Admission pages (read 2026-11-30). Argo Events fields checked against `api/jsonschema/schema.json` at v1.9.11; the Kubernetes objects are standard `v1`, `rbac.authorization.k8s.io/v1` and `networking.k8s.io/v1` manifests.

## Under the hood

Where the security-relevant decisions are made, in the order the code runs at v1.9.11.

1. **Admission.** The API server checks the author's RBAC on `sensors.argoproj.io` (granted to `edit` and `admin` through aggregation). The CRD schema preserves unknown fields ([[01 - Event-Driven Architecture with Argo Events]]). If the optional webhook is installed, `pkg/webhook/validator/sensor.go` `ValidateCreate` fetches the EventBus and runs `ValidateSensor`; `ValidateUpdate` does the same only when `metadata.generation` changed. Neither looks at `template`.
2. **`pkg/reconciler/sensor/controller.go`, `reconcile`.** Adds the finalizer, finds the EventBus, runs `ValidateSensor`, labels the Deployment `controller: sensor-controller`, `sensor-name` and `owner-name`.
3. **`pkg/reconciler/sensor/resource.go`, `buildDeployment`.** Mounts the bus credential (`/etc/eventbus/auth`, file `auth.yaml`) and bus TLS Secrets; calls `VolumesFromSecretsOrConfigMaps` on the Sensor (and, for Kafka, on the EventBus) to mount every referenced Secret and ConfigMap; puts the Sensor spec in `SENSOR_OBJECT`.
4. **`buildDeploymentSpec`.** Creates container `main` from the controller's image with args `sensor-service`, applies `template.container` through `Container.ApplyToContainer` (merge resources; set security context and pull policy if not set; append env, envFrom and volume mounts), and copies `serviceAccountName`, `volumes`, `securityContext`, `nodeSelector`, `tolerations`, `affinity`, `imagePullSecrets`, `priorityClassName` and `priority` into the pod spec. The controller creates the Deployment with its own service account; Pod Security Admission evaluates the pods when the ReplicaSet creates them.
5. **In the pod.** Credentials are read from the mounted files: `GetSecretFromVolume` and `GetConfigMapFromVolume` (`pkg/shared/util`) for trigger and source credentials, `GetAuth` (`pkg/eventbus/driver.go`) for the bus. Kubernetes API calls (`k8s` and `argoWorkflow` triggers, the `argo` CLI, Lease election) use the pod's service account token.
6. **Triggers.** `ApplyTemplateParameters` and `ApplyResourceParameters` (`pkg/sensors/triggers/params.go`) write event data into the template and the resource before `Execute`; nothing between them and the API call limits which fields may be written.

The EventSource path is the same with `pkg/reconciler/eventsource/resource.go` and `pkg/webhook/validator/eventsource.go`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| A user with only "Sensor edit" rights exfiltrates a database password | Naming a Secret in a trigger mounts it, and an HTTP trigger can send it anywhere | Treat Argo Events write access as Secret read in the namespace; separate namespaces; review Sensors in Git |
| A Sensor runs with a powerful service account its author was never granted | `serviceAccountName` is not checked against the author | Keep powerful service accounts out of namespaces where others author Sensors |
| Sensor Deployment exists, zero pods, Sensor status `Deployed` true | Pod Security Admission rejected the pods (template lacks the required security context) | `kubectl -n <ns> describe replicaset` shows the rejection; add the security contexts to `spec.template` |
| Sensor pod runs as root | No security context in the template; the scratch image has no `USER` | Set `runAsNonRoot` and `runAsUser` in `spec.template.securityContext` |
| `argoWorkflow` trigger fails with "forbidden" listing Workflows | Service account has `create` but not `list` | Add `list`, as `docs/service-accounts.md` says for `submit` |
| A `k8s` trigger with `operation: patch` fails with "forbidden" on create | The object was missing and the trigger tried to create it | Grant `create`, or make sure the object exists |
| A Workflow runs with a privileged service account chosen by an event | A parameter writes event data into `spec.serviceAccountName` | Never parameterise identity fields; pin them in the source |
| Forged events appear that no EventSource received | A pod with the bus credential, or a client that reached port 4222, published directly | NetworkPolicy on the bus, protect the credential, one bus per tenant |
| A tenant's Sensor receives another tenant's events | Shared bus with the same EventSource names | One bus per namespace |
| Users with `edit` create Sensors although the platform team wanted to own them | Aggregated ClusterRoles from `install.yaml` | Remove the aggregation labels or use custom roles |

## Debugging

- **Who can write Sensors here?** `kubectl auth can-i create sensors.argoproj.io -n team-a --as <user>`; `kubectl get clusterrole -l rbac.authorization.k8s.io/aggregate-to-edit=true` lists what is aggregated into `edit`.
- **What can a Sensor's service account do?** `kubectl auth can-i --list -n team-a --as system:serviceaccount:team-a:ci-submitter`.
- **Which Secrets does a Sensor mount?** `kubectl -n team-a get deploy -l sensor-name=ci-on-push -o jsonpath='{range .items[0].spec.template.spec.volumes[*]}{.name}{" "}{.secret.secretName}{"\n"}{end}'`. Every Secret listed is readable by the Sensor process.
- **Is the pod hardened?** `kubectl -n team-a get pod -l sensor-name=ci-on-push -o jsonpath='{.items[0].spec.securityContext}{"\n"}{.items[0].spec.containers[0].securityContext}'`.
- **Is Pod Security Admission rejecting pods?** `kubectl -n team-a get events --field-selector reason=FailedCreate` and `kubectl -n team-a describe rs -l sensor-name=ci-on-push` show the admission rejection of the pods.
- **Which advisories affect a version?** The advisory list at `https://github.com/argoproj/argo-events/security/advisories`; the running version is in the `build_info` metric (registered without the `argo_events_` prefix in `pkg/metrics/metrics.go`) and in the Sensor log line "starting sensor server" with `version`.

## When to use which control

| Risk | Control | Why |
|---|---|---|
| Authors using service accounts or Secrets they were not granted | Namespace per team; only trusted authors get write access to Argo Events kinds; changes through Git review | The controller cannot tell authors apart; the namespace is the boundary |
| Privileged or host-mounting Sensor and EventSource pods | Pod Security Admission `restricted` (minimum `baseline`) | The template still passes security context and volumes; admission is the only gate |
| Broad Sensor permissions | One service account per Sensor, verbs per trigger type from `docs/service-accounts.md` | Limits what a compromised Sensor or a bad parameter can do |
| Internet-facing EventSource compromise | Service account without token, PSA, egress limits | The pod parses untrusted input; give it nothing to steal |
| Event data steering actions | Narrow parameter destinations, no template-level parameters from events, anchored filters, transforms | Event senders control the data, not the structure |
| Forged events on the bus | NetworkPolicy on port 4222, credential protection, bus per tenant | The bus trusts any client with the credential |
| Controller compromise exposing every Secret | Namespaced installs where the cluster-wide Secret grant is unacceptable | `argo-events-role` reads Secrets in every namespace |
| Remote trigger definitions | `resource` sources or `workflowTemplateRef` to Git-managed templates | Keeps what runs under review |

## Sources

- `argo-events` `docs/service-accounts.md`, `docs/eventsources/calendar-catch-up.md`, `docs/eventsources/ha.md`, `docs/security.md`, `SECURITY.md`, `docs/sensors/ha.md`, `docs/tutorials/02-parameterization.md`, `docs/validating-admission-webhook.md` at v1.9.11
- `argo-events` `manifests/install.yaml` (`argo-events-role`, `argo-events-aggregate-to-*`, controller-manager security context), `manifests/namespace-install.yaml`, `manifests/install-validating-webhook.yaml` at v1.9.11
- `argo-events` `examples/rbac/sensor-rbac.yaml` at v1.9.11
- `argo-events` `Dockerfile` at v1.9.11
- `argo-events` `pkg/apis/events/v1alpha1/template.go` (`Template`, `Container`, `ApplyToContainer`) at v1.9.11
- `argo-events` `pkg/reconciler/sensor/controller.go`, `pkg/reconciler/sensor/resource.go` (`buildDeployment`, `buildDeploymentSpec`), `pkg/reconciler/eventsource/resource.go` at v1.9.11
- `argo-events` `pkg/shared/util/util.go` (`VolumesFromSecretsOrConfigMaps`, `GetSecretFromVolume`), `pkg/eventbus/driver.go` (`GetAuth`) at v1.9.11
- `argo-events` `pkg/metrics/metrics.go` (`build_info`) at v1.9.11
- `argo-events` `pkg/webhook/validator/sensor.go` (`ValidateCreate`, `ValidateUpdate`) at v1.9.11
- `argo-events` `pkg/sensors/triggers/standard-k8s/standard-k8s.go`, `pkg/sensors/triggers/argo-workflow/argo-workflow.go`, `pkg/sensors/triggers/params.go`, `pkg/sensors/artifacts/url.go`, `pkg/sensors/artifacts/git.go` at v1.9.11
- GitHub security advisories for `argoproj/argo-events`, https://api.github.com/repos/argoproj/argo-events/security-advisories (read 2026-11-30): GHSA-hmp7-x699-cvhq (CVE-2025-32445), GHSA-5q86-62xr-3r57 (CVE-2022-31054), GHSA-qpgx-64h2-gc3c (CVE-2022-25856)
- Kubernetes documentation, Pod Security Standards: https://kubernetes.io/docs/concepts/security/pod-security-standards/ (read 2026-11-30)
- Kubernetes documentation, Pod Security Admission: https://kubernetes.io/docs/concepts/security/pod-security-admission/ (read 2026-11-30)
- `argo-events` `api/jsonschema/schema.json` at v1.9.11 (used to check the example)

## Key takeaways

- The controller holds cluster-wide Secret access and creates pods on behalf of authors without checking the authors' own rights.
- Writing a Sensor or EventSource lets the author run a pod with any service account in the namespace, mount any Secret or ConfigMap in it, and set most of the pod spec. `install.yaml` aggregates this right into the built-in `edit` role.
- GHSA-hmp7-x699-cvhq removed `image`, `command` and `args` from the template, but `securityContext`, `volumes` and `volumeMounts` remain; Pod Security Admission is the control for privileged and host-mounting pods.
- EventSources need Kubernetes permissions only for the `resource` type, calendar catch-up persistence and Lease election; give the rest one without a token. Sensors need one only for `k8s` and `argoWorkflow` triggers, with the verbs those triggers use, never the example's `"*"`.
- Event data is untrusted: keep parameter destinations narrow, do not feed template-level parameters from events, anchor filters, project payloads, and keep remote trigger sources out of the path.
- The bus trusts any client with its credential: protect the Secret, restrict port 4222 with a NetworkPolicy, and give each tenant its own bus.
- The namespace is the tenant boundary for Argo Events.

## Common misconceptions

- **"Only users who can read a Secret can use it in a Sensor."** The controller mounts any Secret the spec names; the author's RBAC on Secrets is never checked.
- **"The CVE-2025-32445 fix stops privileged Sensor pods."** It stops custom images and commands. Privileged security contexts and `hostPath` volumes still pass through the template.
- **"Sensor pods run as non-root like the controller."** The controller's Deployment sets a non-root user; generated pods get only what the template sets, and the image has no `USER`.
- **"The admission webhook enforces security policy."** It runs the same validation as the controller, which does not look at the pod template.
- **"Webhook authentication means only the Git server can create events."** Anyone with the bus credential and network access to the bus can publish events directly.
- **"The Sensor's service account is what the Workflow runs as."** The Workflow runs as its own `spec.serviceAccountName`.

## Self-check questions

1. Ravi gives Mallory a Role with full access to `sensors.argoproj.io` in `team-a` and nothing else. List three things Mallory can do that the Role does not mention.
2. Why does Pod Security Admission reject a non-compliant Sensor's pods but not its Deployment, and what does the Sensor's status show?
3. Which template fields did the fix for GHSA-hmp7-x699-cvhq remove, and which security-relevant ones remain?
4. Which EventSource types need a service account with Kubernetes permissions, and what should the others use?
5. A Sensor uses an `argoWorkflow` trigger with `submit` and a `policy.k8s`. Which verbs does its service account need?
6. Name three event-controlled parameter destinations that turn event data into privilege.
7. How could an attacker inject an event that bypasses an EventSource's `authSecret` completely?

> [!success]- Answers
> 1. Run a Sensor pod as any service account in `team-a` (via `spec.template.serviceAccountName`) and act with its permissions through triggers; read any Secret or ConfigMap in `team-a` by naming it in a trigger and sending it out (for example in an HTTP trigger's `secureHeaders`); request a privileged pod with a `hostPath` volume through the template, unless Pod Security Admission blocks it.
> 2. Enforcement applies to pods, not to workload objects. The controller creates the Deployment (Pod Security Admission only warns), and the ReplicaSet's pod creations are rejected. The Sensor's `Deployed` condition is true because the Deployment was created; the pods simply never appear.
> 3. The container `image`, `command` and `args` (and ports) are no longer settable; `template.container` is now a restricted struct. Pod and container `securityContext`, `volumes` of any type and `volumeMounts` remain, along with `env`, `envFrom`, the service account and node placement.
> 4. The `resource` type, which needs `list` and `watch` on the watched kind; also a calendar source with ConfigMap catch-up persistence, and any EventSource using Kubernetes Lease election. The others should use a dedicated service account with `automountServiceAccountToken: false`.
> 5. `create` and `list` on `workflows.argoproj.io` for the submit and the lookup by labels, and `get` on Workflows for the policy's label polling. Add Lease verbs if it uses Kubernetes leader election.
> 6. Any three of: `metadata.namespace`, `spec.serviceAccountName`, a container `image`, `command` or `args`, `workflowTemplateRef.name`, a whole block with `useRawData: true`, and, through template-level parameters, the trigger's source, URL or `args`.
> 7. By publishing directly to the EventBus with its credential (from any pod that mounts the bus Secret, or anyone who can read it) on the subject `default.<eventSourceName>.<eventName>`. The Sensor cannot distinguish that from a real event. NetworkPolicy and credential protection are the defence.

## Exercises

1. Read `buildDeploymentSpec` in `pkg/reconciler/sensor/resource.go` and `ApplyToContainer` in `pkg/apis/events/v1alpha1/template.go` at v1.9.11. Write the complete list of pod and container fields an author controls, and for each say which Pod Security Standards level restricts it.
2. Take `examples/rbac/sensor-rbac.yaml` and rewrite it for three Sensors: one that submits Workflows, one that patches a ConfigMap, one that only posts to Slack. Justify every verb.
3. Design the namespace and bus layout for five teams that share one cluster and one Argo Events controller. Decide who may write Sensors, how Secrets are scoped, how Pod Security Admission and NetworkPolicy are applied, and how changes are reviewed.
4. Audit a Sensor in your environment for every parameter destination. Classify each as safe (a value field), risky (a name or label that affects routing) or dangerous (identity, image, namespace, structure), and rewrite the dangerous ones.
5. Read GHSA-hmp7-x699-cvhq in full. Explain why the proof of concept needed `image`, `command` and `args` as well as `securityContext`, and what an attacker would need today to get the same impact from the remaining fields.

## What changed in your mental model?

Before: Argo Events resources are configuration, and the Sensor's service account is the main security knob. After: an Argo Events resource is a pod specification plus a credential list, executed by a controller with cluster-wide Secret access, and the right to write one is aggregated into `edit`. The service account, the Secrets, the pod's security context and the trigger's reach are all chosen by the author, so the controls that matter are the namespace boundary, Pod Security Admission, who may author, and narrow parameter destinations for the untrusted data that flows through.

## Can you explain this to a teammate?

A teammate asks for "just Sensor permissions" in the shared `platform` namespace so they can automate a Slack notification. In two minutes, explain why that is effectively access to every service account and Secret in `platform`, why the CVE fix did not change that, and what you would offer instead: their own namespace with its own bus, a Sensor service account with no Kubernetes permissions, Pod Security Admission, and changes through Git.

## Red-team this design

> A company runs Argo Events cluster-wide. All teams share the `argo-events` namespace and one EventBus "to save resources". The Sensors use the example `operate-workflow-sa`, extended with `create` on Deployments "for a few teams". Team leads have `edit` on `argo-events`. The namespace has no Pod Security Admission labels because "the controller creates the pods, not users". An HTTP trigger posts build results to a vendor URL with an API key from a Secret. Event data is copied into Workflow `spec.serviceAccountName` so that "each repository can choose its runner".

What can go wrong?

> [!success]- Discussion
> - **Shared namespace and `edit` for team leads:** every team lead can create Sensors that use any service account and mount any Secret in `argo-events`, including other teams' API keys and the bus credential, and send them anywhere.
> - **No Pod Security Admission:** a Sensor template can request a privileged pod with the node filesystem mounted. "The controller creates the pods" is exactly why authors' requests must be checked at admission.
> - **`operate-workflow-sa` with `*` on WorkflowTemplates plus Deployments:** any Sensor can rewrite shared pipeline templates and create workloads; one compromised or careless Sensor affects everyone.
> - **Shared bus:** any pod with the credential can inject events for every team's Sensors, and same-named Sensors collide in the key-value store.
> - **Event-chosen `serviceAccountName`:** anyone who can get an event accepted (a pull request to any repository, a forged webhook if authentication is weak) chooses the identity the Workflow runs as.
> - **Vendor URL with an API key:** acceptable on its own, but the Secret is mounted in a pod every team lead can reconfigure; a changed URL leaks the key.
> - **Fix:** namespace and bus per team, Pod Security Admission `restricted`, one least-privilege service account per Sensor, identity fields pinned in sources, Sensor changes through Git review.

## Common interview and system-design question

*"You operate a shared event-driven automation platform on Kubernetes. How do you stop one team's automation from abusing another team's credentials or the cluster?"* A strong answer identifies that a controller creating pods from user resources is a confused deputy (it acts with its own rights for authors whose rights it does not check), and therefore makes the namespace the tenant boundary, restricts who can author, and enforces pod policy at admission. It separates identities (internet-facing adapters with no API credentials, consumers with least-privilege accounts per action, workloads with their own accounts), protects the broker as a trust boundary with credentials and network policy, treats event payloads as untrusted input that may only fill narrow value fields, and reviews automation definitions through Git. With Argo Events it names the aggregated `edit` role, the Secret mounting by reference, the template fields left after CVE-2025-32445, Pod Security Admission, `docs/service-accounts.md` and a bus per namespace.

## What to build next

Read [[07 - Argo Events HA, DR and Operations]] to run the hardened setup reliably: replicas and leader election, backups of the bus, metrics, the namespaced install and the admission webhook. Then work through [[08 - Threat Model - Argo Events Webhooks]] for a full attacker's view of an internet-facing EventSource.

**Next:** [[07 - Argo Events HA, DR and Operations]]
