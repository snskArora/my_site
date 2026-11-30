#argocd #workflows #rbac #multi-tenancy #troubleshooting

# Executors, the pod model and security context

> [!abstract] What you will learn
> - What a workflow pod contains: the `init`, `wait` and `main` containers, the shared `/var/run/argo` volume, and how `argoexec` gets into your container.
> - How the emissary executor (the only executor since v3.4) wraps your command, captures exit codes and outputs, handles signals and sidecars, and why it needs no privileges.
> - The Beta init-less pod layout in v4.1: the `supervisor` container, image volumes, and the trade-offs.
> - How outputs travel from the pod to the controller through `WorkflowTaskResult` objects, and how the controller stops containers with `pods/exec`.
> - Pod and container security contexts for workflow pods, the non-root executor image, executor settings in the controller ConfigMap, and what it takes to satisfy the Restricted Pod Security Standard.
> - Service accounts and RBAC: which identity each container uses, the minimal executor Role, `automountServiceAccountToken: false` with a separate executor service account, and why "can create Workflows" means "can create pods".
> - The pod build path in the controller at v4.1.7 and how to debug pods that never start, never finish or lose their outputs.

## The problem

Ravi's security team wants every workload in the cluster to run as non-root, with no service account token in containers that do not need one, under the Restricted Pod Security Standard. Asha's workflow pods fail that bar: they run as root by default, every container has a token for a service account bound to more than it needs, and a policy engine rejects the pods because of containers she never wrote, called `init` and `wait`. When she adds `runAsNonRoot`, her step fails on `mkdir /out`. When she turns off the token, the controller refuses to create the pod.

Fixing this needs a clear picture of what Argo Workflows puts into each pod, what each container does, which identity it uses, and which knobs control it. The workflow-pod-security-context page sets the starting point: "By default, all Workflow Pods run as root." The security page sets the scope: "Argo Workflows is a Pod controller. In the same way that a Kubernetes Deployment or Job can create arbitrary Pods, Argo Workflows can create arbitrary Pods." This chapter covers the pod model, the executor, and the security settings around them. Template types that create these pods are in [[02 - Template Types]]; artifact handling inside the pod is in [[05 - Artifacts and Artifact Repositories]].

## The pod model

Every container, script and container-set template becomes one pod ([[02 - Template Types]]). In the default (legacy) layout, the controller builds it like this:

```mermaid
flowchart LR
    subgraph POD["Workflow pod, restartPolicy Never"]
        INIT["init<br/>argoexec init"]
        WAIT["wait<br/>argoexec wait"]
        MAIN["main<br/>/var/run/argo/argoexec emissary -- your command"]
        SC["sidecars<br/>wrapped by emissary too"]
        VOL[("var-run-argo emptyDir<br/>/var/run/argo")]
    end
    INIT -->|"copies argoexec binary, writes template, stages script, downloads inputs"| VOL
    MAIN -->|"writes exitcode, stdout, outputs"| VOL
    WAIT -->|"waits for exitcode, saves outputs and logs"| VOL
    WAIT -->|"create and patch"| TR["WorkflowTaskResult"]
    CTRL["workflow controller"] -->|"reads"| TR
    CTRL -.->|"pods/exec: argoexec kill"| MAIN
```

| Container | Command | Job | Present when |
|---|---|---|---|
| `init` (init container) | `argoexec init` | Copies the `argoexec` binary to `/var/run/argo/argoexec` (mode `0555` "needs to be executable from non-root user in the main container"), writes the template JSON to `/var/run/argo/template` (mode `0444`), stages script source, downloads non-plugin input artifacts (`loadArtifacts` in `cmd/argoexec/commands/init.go`) | Always in the legacy layout: `newInitContainers` always adds it, plus one `init-artifact-<plugin>` container per input artifact plugin |
| `wait` | `argoexec wait` | Waits for the main containers to exit, then captures the script result, output parameters, output artifacts and logs, and reports them (`PostMain` in `workflow/executor/postmain.go`) | All pod templates except data templates and resource templates that do not archive logs |
| `main` | Your command, prefixed with `/var/run/argo/argoexec emissary ... --` | Runs your process as a child, records its exit code and output, copies declared outputs to the shared volume | Always (container sets have several named containers instead) |
| Sidecars | Your sidecar command, also prefixed with emissary | Run alongside `main`; terminate themselves when the main containers have exited | When the template declares `sidecars` |
| `artifact-plugin-<name>` | Plugin image | Saves output artifacts through an artifact plugin | When outputs use an artifact plugin |

Two `emptyDir` volumes are always added (`createVolumes` in `workflow/controller/workflowpod.go`): `var-run-argo`, mounted at `/var/run/argo` in every container, and `tmp-dir-argo`, mounted at `/tmp` in the executor containers. Data and resource templates are different: `argoexec` itself is the main container (`argoexec data`, `argoexec resource`), so there is nothing to wrap ([[02 - Template Types]]). HTTP and plugin templates run in the shared agent pod, not in a pod of their own.

The pod also carries the label `workflows.argoproj.io/workflow`, `workflows.argoproj.io/completed: "false"`, the annotations `workflows.argoproj.io/node-name` and `workflows.argoproj.io/node-id`, an owner reference to the Workflow, `restartPolicy: Never`, and `kubectl.kubernetes.io/default-container: main` so that `kubectl logs` and `kubectl exec` pick `main` by default.

## The emissary executor

The workflow-executors page: "Historically there were multiple available executor types, but as of 3.4 the only available executor is called `emissary`." The same page lists its properties: no `privileged` access, "Cannot escape the privileges of the pod's service account", supports running as non-root, "Output artifacts can be located on the base layer (e.g. `/tmp`)".

The emissary works through files, not through the container runtime or the Kubernetes API. The design comment at the top of `workflow/executor/emissary/emissary.go` describes the protocol:

| File under `/var/run/argo` | Written by | Meaning |
|---|---|---|
| `argoexec` | `init` | The executor binary, executed by `main` |
| `template` | `init` | The template JSON (inputs resolved) |
| `ctr/<container>/exitcode` | emissary in that container | The container's exit code; its creation tells others the container finished |
| `ctr/<container>/stdout`, `combined` | emissary | Copies of output, when needed for script results or logs |
| `ctr/<container>/signal` | `wait`, or a sidecar's own emissary | A signal number for the emissary to deliver to its child |
| `outputs/parameters/<path>` | emissary in `main` | Copies of output parameter files |
| `outputs/artifacts/<path>.tgz` | emissary in `main` | Compressed copies of output artifacts |

### What happens in `main`

`runEmissary` in `cmd/argoexec/commands/emissary.go`, in order:

1. Sets the exit code to `64` and defers writing it to `ctr/<name>/exitcode`, so any failure of the emissary itself is recorded. The executors page: "The emissary will exit with code 64 if it fails."
2. Creates `ctr/<name>` with mode `0777` ("important ... is writable by all, because multiple containers may want to write to it with different users").
3. Reads the template; reads offloaded arguments from a file if the controller offloaded them (below).
4. For a container set, waits for the `exitcode` files of the container's dependencies and stops if one is non-zero.
5. Honours `ARGO_DEBUG_PAUSE_BEFORE` (debug pause, `docs/debug-pause.md`).
6. Starts your command as a child process, forwards every signal it receives to the child, and watches its `signal` file. If this container is a sidecar, it also waits for the main containers' `exitcode` files and then terminates itself with SIGTERM, then SIGKILL after the termination grace period (`emissary.Kill`). A container set's own `retryStrategy` is applied here, re-running the command in the same container ([[02 - Template Types]]).
7. Honours `ARGO_DEBUG_PAUSE_AFTER`, records the child's exit code (137 if it was killed by a signal with no usable code), and in the container named `main` copies each `outputs.parameters[].valueFrom.path` and `outputs.artifacts[].path` to the shared volume (`saveParameter`, `saveArtifact`).

Because the copy happens inside your container after your process exits, outputs can live anywhere in the container's filesystem, including the image's base layer.

### Where the command comes from

The emissary needs your full command line. If a container has no `command`, the controller has to find the image's entrypoint before it builds the pod. The executors page gives the order: "Command specified in the workflow spec", "Command from the image index cache", "Command from the container image". The index is the `images` key of the controller ConfigMap; the registry lookup uses the workflow's service account and image pull secrets (`containerRegistryIndex` in `workflow/controller/entrypoint/`). Results are cached by image reference, and the docs warn that "you may get surprising behavior if you update the command in an image without changing its version tag". If the lookup fails, pod creation fails with "failed to look-up entrypoint/cmd for image ..., you must either explicitly specify the command, or list the image's command in the index". Always setting `command` avoids the lookup.

### What `wait` does

`argoexec wait` runs `PostMain`: it creates the node's `WorkflowTaskResult` with the label `workflows.argoproj.io/report-outputs-completed: "false"`, waits with inotify until every main container's `exitcode` file exists (`emissary.Wait`), captures the script result, reads output parameters from `outputs/parameters/`, uploads output artifacts from `outputs/artifacts/`, saves logs if log archiving is on, and patches the task result with the outputs and `report-outputs-completed: "true"`. The controller watches task results by the `workflows.argoproj.io/workflow` label and copies them into `status.nodes` (`taskResultReconciliation` in `workflow/controller/taskresult.go`). That is why the executor needs only `create` and `patch` on `workflowtaskresults` ([[01 - Workflow Concepts and Architecture]]).

### How the controller stops containers

Kubernetes has no API to stop one container. The sidecar-injection page describes how Argo mimics termination: SIGTERM to PID 1, wait `terminationGracePeriodSeconds` (30 s by default), then SIGKILL. The controller does this with `pods/exec` (`signal.Container` in `workflow/signal/`), which is why its ClusterRole has `create` on `pods/exec`. `killCommand` picks the command per container: `argoexec kill <sig> 1` for Argo's own containers, `/var/run/argo/argoexec kill <sig> 1` for containers that mount `/var/run/argo` (legacy layout), `/argo-bin/bin/argoexec kill <sig> 1` in the init-less layout, and `/bin/sh -c "kill -<sig> 1"` otherwise. A pod annotation `workflows.argoproj.io/kill-cmd-<container>` overrides it, which is how containers injected by a mutating webhook (for example a service-mesh proxy) can be stopped; the page notes that such injected sidecars are killed with `kubectl exec` and recommends "not using Istio with Argo Workflows".

## The init-less pod layout (Beta, v4.1)

> [!warning] Beta
> The init-less-pod page: "Init-less pod mode is a beta feature. It is off by default and may change in incompatible ways in future minor releases before being promoted to stable." The legacy layout remains the default.

```yaml
# not-validated: fragment of the workflow-controller-configmap data section
initlessPod: |
  enabled: true
```

With `initlessPod.enabled`, pods have no init containers. A `supervisor` container (`argoexec supervisor`) replaces `wait` and also does the old `init` work, and the `argoexec` binary reaches `main` through a Kubernetes image volume (a volume whose content is a container image's filesystem, KEP-4639) mounted read-only at `/argo-bin`:

| | Legacy | Init-less |
|---|---|---|
| Init containers | `init` plus one per input plugin | None |
| Auxiliary container | `wait` | `supervisor` |
| `argoexec` delivery | Copied to `/var/run/argo/argoexec` by `init` | Image volume at `/argo-bin/bin/argoexec` |
| Plugin containers | Init container for Load plus sidecar for Save | One sidecar per plugin, driven by `supervisor` |
| Input artifacts in `main` | `subPath` bind mounts (regular files) | Symlinks created by the emissary |

Because `supervisor` and `main` start at the same time, the emissary in `main` (with `ARGO_WAIT_FOR_READY=true`) blocks on `/var/run/argo/status`, which `supervisor` heartbeats every 5 s with `RUNNING` and then sets to `READY` or `FAILED`. A marker that does not appear or advance within 30 s is treated as a dead supervisor. A pre-main failure makes the emissary exit with code `65` so the controller can attribute it to the supervisor (`ExitCodeSupervisorPreMainFailure`).

The page lists the requirements and caveats worth knowing before enabling it:

- Image volumes must be available on every node: Beta and off by default in Kubernetes 1.33 and 1.34, Beta and on by default in 1.35, GA from 1.36. Otherwise pod creation fails with "unknown field" or "feature gate disabled"; "The controller does not probe the cluster".
- It is controller-wide, with no per-workflow override; in-flight pods keep their layout.
- `readOnlyRootFilesystem: true` on `main` breaks input artifacts whose path is on the root filesystem, because the symlink cannot be created (`EROFS`). Mount a writable `emptyDir` at the artifact's directory.
- Code that calls `lstat` or `readlink` on an input artifact, or removes or renames it, sees a symlink instead of a file.

> [!question] Verify against current documentation
> The Restricted Pod Security Standard allows only these volume types: `configMap`, `csi`, `downwardAPI`, `emptyDir`, `ephemeral`, `persistentVolumeClaim`, `projected` and `secret` (Kubernetes "Pod Security Standards" page, read 2026-11-30). `image` volumes are not on that list, and the init-less page does not discuss Pod Security Admission. Check whether your Kubernetes version's admission plugin accepts image volumes under `restricted` before enabling init-less mode in such namespaces.

## Security context

### Defaults and where to set them

| Setting | Applies to | Where | Notes |
|---|---|---|---|
| Pod `securityContext` (`runAsUser`, `runAsNonRoot`, `fsGroup`, `seccompProfile`, ...) | All containers in the pod, including `init` and `wait` | `spec.securityContext` on the Workflow, or `securityContext` on a template | The template's value replaces the workflow's entirely; they are not merged (`addSchedulingConstraints`) |
| Main container `securityContext` | `main` | `container.securityContext` in the template | Normal Kubernetes container field |
| Main container defaults | Every `main` | `mainContainer` in the controller ConfigMap | Strategic-merged under the template's container, so the template wins; "all fields are supported, including security context" since v3.4 |
| Executor container settings | `init`, `wait`, `supervisor`, plugin containers | `executor` in the controller ConfigMap: `image`, `imagePullPolicy`, `resources`, `securityContext`, `args`, `env` | Unset means the image's defaults (`GetExecutor` returns an empty container) |
| Workflow defaults | Any `WorkflowSpec` field | `workflowDefaults` in the controller ConfigMap | The pod-security page: "You can set these security context settings globally using workflow defaults" |

Argo applies a hardened container security context on its own in three places, all built from `MinimalCtrSC` in `workflow/common/security_context.go` (drop `ALL` capabilities, not privileged, `runAsNonRoot` as user 8737, read-only root filesystem, no privilege escalation, `RuntimeDefault` seccomp): the executor containers of resource templates when no executor security context is configured, the agent pod, and artifact-GC pods. Ordinary container and script pods get nothing unless you set it.

### The non-root executor image

"Argo provides a non-root executor image that runs by default as user 8737", published as `quay.io/argoproj/argoexec:<version>-nonroot`. It "is not the default executor for backwards compatibility, but using it is best practice". Set it with `executor.image` in the controller ConfigMap.

### Running as non-root in practice

The pod-security page warns: "It is easy to make a workflow need root unintentionally ... `mkdir /my-dir` would require root." Write to mounted volumes instead: an `emptyDir` for scratch space and outputs, as `docs/empty-dir.md` shows. Combined with `readOnlyRootFilesystem: true` on `main`, everything a step writes must go to a volume; the emissary itself only writes to `/var/run/argo`, which is an `emptyDir`.

### Meeting the Restricted Pod Security Standard

The Restricted profile (Kubernetes Pod Security Standards, read 2026-11-30) requires, for every container including init containers: `allowPrivilegeEscalation: false`, `runAsNonRoot: true` (or set at pod level), no `runAsUser: 0`, a `RuntimeDefault` or `Localhost` seccomp profile (pod or container level), capabilities `drop: [ALL]`, and only the allowed volume types. A workflow pod meets it when all three sources agree:

- the pod `securityContext` sets `runAsNonRoot`, a non-zero `runAsUser`, and `seccompProfile: RuntimeDefault`;
- `mainContainer` defaults (or each template) set `allowPrivilegeEscalation: false` and `capabilities.drop: [ALL]` for `main` and any sidecars;
- `executor.securityContext` sets the same for `init` and `wait`, ideally with the non-root executor image.

The legacy layout's volumes (`emptyDir`, `secret`, `configMap`) are all allowed; your own `hostPath` or other volumes are not.

## Service accounts and RBAC

### Who uses which identity

| Actor | Identity | Needs |
|---|---|---|
| Workflow controller | Its own service account (`argo-cluster-role` or `argo-role`) | Create, watch and delete pods, `pods/exec`, read templates and ConfigMaps, and so on ([[01 - Workflow Concepts and Architecture]]) |
| Every container in a workflow pod | `serviceAccountName` of the template, else of the Workflow, else the namespace's `default` (`setupServiceAccount`) | `create` and `patch` on `workflowtaskresults`, plus whatever the steps do |
| Executor containers only | Optionally `executor.serviceAccountName` (template or workflow) | Same executor permissions; lets `main` run without a token |
| The user who submits | Their own identity (Kubernetes RBAC or Argo Server auth, [[10 - The Argo Server]]) | `create` on `workflows`; the controller creates the pods |

The Workflow RBAC page: "All pods in a workflow run with the service account specified in `workflow.spec.serviceAccountName`, or if omitted, the `default` service account of the workflow's namespace", and "We do not recommend using the `default` service account in production. It is a shared account so may have permissions added to it you do not want." The minimum for the executor (v3.4 and later) is a Role with `create` and `patch` on `workflowtaskresults` in `argoproj.io`. Resource templates need RBAC for the objects they manage, and agent pods for HTTP and plugin templates need access to `workflowtasksets` ([[02 - Template Types]]).

### Creating a Workflow means creating pods

The security page is blunt about what submit rights imply: "The controller will then create workflow pods (config maps etc) on behalf of the users, even if the user does not have permission to do this themselves", "if the user has permission to create a workflow in a namespace, then it is OK to create pods or anything else for them in that namespace", and, for workflow pods, "There is no restriction on which service account in a namespace may be used." A user who can create Workflows in a namespace can therefore run any image, with any pod spec the cluster's admission policies allow, as any service account in that namespace. Three consequences:

- Treat `create` on `workflows` like `create` on `pods` plus "use every service account in the namespace". Keep powerful service accounts in namespaces where untrusted users cannot submit.
- "If you allow users to create workflows in the controller's namespace (typically `argo`), it may be possible for users to modify the controller itself." Never let tenants submit in the controller's namespace.
- Use admission policy (Pod Security Admission, or a policy engine) to bound what workflow pods may be, and workflow restrictions to bound which definitions run ([[08 - Synchronization, Parallelism and Workflow Restrictions]]).

### Keeping the token out of `main`

The security page: "The main container will have the service account token mounted ... Set `automountServiceAccountToken` to false to prevent this." Without a token the `wait` container could not report outputs, so Argo pairs the setting with an executor service account:

- `automountServiceAccountToken: false` (workflow or template) is copied to the pod only when false; `true` is ignored (`setupServiceAccount`).
- `executor.serviceAccountName` names a service account whose token Secret is mounted, read-only, at `/var/run/secrets/kubernetes.io/serviceaccount` in the executor containers only (volume `exec-sa-token`, `newExecContainer`).
- Setting `automountServiceAccountToken: false` without an executor service account fails pod creation with "executor.serviceAccountName must not be empty if automountServiceAccountToken is false".
- Since Kubernetes 1.24 no token Secret is created automatically. The service-account-secrets page says you must create one and make it discoverable, either by naming it `<serviceAccountName>.service-account-token` or by annotating the service account with `workflows.argoproj.io/service-account-token.name: <secret>` (`getServiceAccountTokenName`).

This gives the step code no Kubernetes credentials at all, while the executor can still report outputs.

## Example

Ravi's hardened setup: a non-root executor image with a Restricted-compatible security context, main-container defaults, an executor service account with a long-lived token Secret, and a Workflow whose `main` has no token.

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: workflow-controller-configmap
  namespace: argo
data:
  executor: |
    image: quay.io/argoproj/argoexec:v4.1.7-nonroot
    resources:
      requests:
        cpu: 50m
        memory: 64Mi
    securityContext:
      runAsNonRoot: true
      allowPrivilegeEscalation: false
      readOnlyRootFilesystem: true
      capabilities:
        drop: [ALL]
      seccompProfile:
        type: RuntimeDefault
  mainContainer: |
    securityContext:
      allowPrivilegeEscalation: false
      capabilities:
        drop: [ALL]
  workflowDefaults: |
    spec:
      securityContext:
        runAsNonRoot: true
        runAsUser: 8737
        fsGroup: 8737
        seccompProfile:
          type: RuntimeDefault
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: ci-executor
  namespace: pipelines
---
apiVersion: v1
kind: Secret
metadata:
  name: ci-executor.service-account-token
  namespace: pipelines
  annotations:
    kubernetes.io/service-account.name: ci-executor
type: kubernetes.io/service-account-token
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: executor
  namespace: pipelines
rules:
  - apiGroups: ["argoproj.io"]
    resources: ["workflowtaskresults"]
    verbs: ["create", "patch"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: ci-executor
  namespace: pipelines
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: executor
subjects:
  - kind: ServiceAccount
    name: ci-executor
    namespace: pipelines
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: ci-runner
  namespace: pipelines
automountServiceAccountToken: false
---
apiVersion: argoproj.io/v1alpha1
kind: Workflow
metadata:
  generateName: ci-hardened-
  namespace: pipelines
spec:
  entrypoint: build
  serviceAccountName: ci-runner
  automountServiceAccountToken: false
  executor:
    serviceAccountName: ci-executor
  templates:
    - name: build
      container:
        image: registry.example.com/build/golang:1.25
        command: [sh, -c]
        args: ["go build -o /work/out/app ./... && sha256sum /work/out/app | cut -d' ' -f1 > /work/out/digest"]
        env:
          - name: GOCACHE
            value: /work/cache
          - name: HOME
            value: /work
        securityContext:
          readOnlyRootFilesystem: true
        volumeMounts:
          - name: work
            mountPath: /work
      volumes:
        - name: work
          emptyDir: {}
      outputs:
        parameters:
          - name: digest
            valueFrom:
              path: /work/out/digest
```

What this achieves:

- `init` and `wait` run the non-root executor image with a Restricted-compatible container security context; `main` and any sidecars get `allowPrivilegeEscalation: false` and `drop: [ALL]` from `mainContainer`; the pod gets `runAsNonRoot`, user 8737 and `RuntimeDefault` seccomp from `workflowDefaults`.
- `main` has no service account token: the pod has `automountServiceAccountToken: false`, and only the executor containers mount `ci-executor`'s token Secret, which can do nothing but write task results.
- `main` has a read-only root filesystem and writes only to the `work` `emptyDir`; the emissary copies `/work/out/digest` to `/var/run/argo/outputs/` after the build exits.
- Because `command` is set, the controller never looks the image up in the registry.

> [!info] Built from
> `argo-workflows` `docs/workflow-pod-security-context.md`, `docs/service-accounts.md`, `docs/service-account-secrets.md`, `docs/workflow-rbac.md`, `docs/security.md`, `docs/workflow-controller-configmap.yaml` and `docs/empty-dir.md` at v4.1.7, checked against the `Workflow` full CRD at v4.1.7; Restricted profile from the Kubernetes "Pod Security Standards" page (read 2026-11-30). The image tag follows the `<version>-nonroot` format the docs give.

## Under the hood

How the controller builds a pod at v4.1.7, then what happens in it.

```mermaid
sequenceDiagram
    participant OP as executeContainer
    participant PB as podBuilder.build
    participant SUB as submitPod
    participant K as Kubernetes API
    participant P as Pod
    participant C as Controller
    OP->>PB: main containers, template, options
    PB->>PB: merge mainContainer defaults, deadlines, base pod
    PB->>PB: service account, wait, main, init, scheduling, security context
    PB->>PB: volumes, artifacts, sidecars, env, podSpecPatch
    PB->>PB: wrap commands with argoexec emissary, offload large template
    PB->>SUB: pod and extra ConfigMaps
    SUB->>K: create ConfigMap, then Pod (rate limited)
    K->>P: init: copy argoexec, write template, load inputs
    P->>P: main: emissary runs command, writes exitcode and outputs
    P->>K: wait: create and patch WorkflowTaskResult
    K->>C: task result and pod informers
    C->>C: taskResultReconciliation, podReconciliation
```

**1. `createWorkflowPod` and `newPodBuilder`** (`workflow/controller/workflowpod.go`). `executeContainer`, `executeScript` and the other pod-type executors call `createWorkflowPod` with the main containers. If the shutdown strategy forbids this pod (`ShouldExecute(onExitPod)` false) nothing is created. The builder captures an immutable snapshot of the execution spec and selects the layout once with `newPodLayout(initless)`.

**2. `build`, base pod.** Each main container is named `main` (except in container sets) and strategic-merged over the `mainContainer` defaults. `activeDeadlineSeconds` is the smaller of the template's and the remaining workflow deadline (exit-handler pods ignore the workflow deadline; debug-pause env vars remove it). The pod gets its name (`GeneratePodName`), the workflow and completed labels, node annotations, owner reference, `restartPolicy: Never`, the `var-run-argo` and `tmp-dir-argo` volumes and the workflow's image pull secrets. `hostNetwork`, DNS config and the instance-ID label follow.

**3. Identity.** `setupServiceAccount` sets `serviceAccountName` (template, then workflow), copies `automountServiceAccountToken: false`, and for an executor service account looks up its token Secret name and adds the `exec-sa-token` volume, or returns the "executor.serviceAccountName must not be empty" error.

**4. Containers.** The auxiliary container (`wait`, or `supervisor` in init-less mode) is added first unless the template is a data template or a resource template without log archiving, then the main containers; the default-container annotation is set. `newExecContainer` gives executor containers the executor image, pull policy, env (`ARGO_POD_NAME`, `ARGO_POD_UID`, `ARGO_WORKFLOW_UID`, instance ID, `executor.env`), resources, security context, args, an optional kubeconfig mount and the executor token mount, and applies `MinimalCtrSC` for resource templates. In the legacy layout `init` and plugin init containers are added.

**5. Scheduling and security** (`addSchedulingConstraints`, `addMetadata`). Node selector, affinity, tolerations (template, boundary template, then workflow), scheduler name, priority class, and the pod `securityContext` (template, else workflow). Then pod metadata, `podResources` and `resourceClaims` (v4.1).

**6. Volumes, artifacts, sidecars, environment.** Workflow volumes and PVCs are wired to the containers that mount them, input artifacts get their volumes, script templates get the `argo-staging` volume, user init containers and sidecars are added with mirrored volume mounts, output artifact volumes are added. Every container gets `ARGO_NODE_ID`, `ARGO_DEADLINE`, `ARGO_WORKFLOW_NAME`, `ARGO_INCLUDE_SCRIPT_OUTPUT` and the container name; the template JSON goes into `ARGO_TEMPLATE` on the init container (on `supervisor`, or on `main` when there is no supervisor, in init-less mode).

**7. Final substitution and `podSpecPatch`.** `substitutePodParams` resolves remaining variables; the archive location is checked for unresolved variables. `processPodSpecPatch` substitutes the workflow-level and then the template-level `podSpecPatch`, and `ApplyPodSpecPatch` applies them as strategic merge patches over the finished pod spec. A patch can therefore override anything above, including the security context, which is why `podSpecPatch` is blocked for submitters under workflow restrictions.

**8. Command wrapping.** For every container that is not an Argo container (`IsArgoSidecar`), a missing command is looked up (`lookupImage`), and the command becomes `[<argoexec path>, "emissary", --loglevel ..., --log-format ..., --gloglevel ..., "--", <original command...>]`, where the path is `/var/run/argo/argoexec` (legacy) or `/argo-bin/bin/argoexec` (init-less, plus `ARGO_WAIT_FOR_READY` and the image-volume mount). Executor containers get `/tmp` from `tmp-dir-argo`, and every container mounts `/var/run/argo`.

**9. Offloading.** If `ARGO_TEMPLATE` or a main container's JSON-encoded args exceed 128 KiB (`MaxEnvVarLen`, 131072), the values are moved into a ConfigMap named after the pod, mounted at `/argo/config/`, and replaced by a sentinel or by `ARGO_CONTAINER_ARGS_FILE`. The emissary reads them back and, for any single argument still over 128 KiB, writes it to `/tmp/argo_arg_<n>.txt` and passes `@/tmp/argo_arg_<n>.txt` (`docs/offloading-large-workflows.md`).

**10. Deadlines and retry placement.** The template's `timeout` can shorten `activeDeadlineSeconds`; retry anti-affinity is added for retried pods ([[07 - Retries, Exit Handlers, Lifecycle Hooks and Memoization]]).

**11. `submitPod`** (`workflowpod_submit.go`) creates the offload ConfigMap first ("the pod mounts them, AlreadyExists OK"), waits on the resource rate limiter ([[08 - Synchronization, Parallelism and Workflow Restrictions]]), creates the pod, and recovers from AlreadyExists by reading the existing pod.

**12. In the pod and back.** `init` runs `Init` (copy binary, write template), `StageFiles` and `LoadArtifactsWithoutPlugins`. `main` runs `runEmissary` as described above. `wait` runs `PostMain` and reports through the task result. The controller's task-result informer requeues the workflow; `taskResultReconciliation` copies outputs into the node and `podReconciliation` turns pod and container states into node phases. When `main` has exited and sidecars remain, or on shutdown and deadlines, the pod controller signals containers through `pods/exec` (`applyExecutionControl`, `signalContainers`).

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Pod rejected by admission: `init` or `wait` violates the Restricted policy | Executor containers have no security context by default | Set `executor.securityContext` and use the `-nonroot` executor image |
| Pod rejected: `main` or a sidecar violates the Restricted policy | No container security context | Set `mainContainer` defaults or per-template `securityContext` |
| Step fails with "Permission denied" creating a directory after enabling non-root | The step writes to the image filesystem as root used to allow | Write to an `emptyDir` or other volume |
| Every step fails reporting outputs: forbidden on `workflowtaskresults` | The pod's service account (or executor service account) lacks the executor Role | Bind `create` and `patch` on `workflowtaskresults` |
| Pod not created: "executor.serviceAccountName must not be empty if automountServiceAccountToken is false" | Token disabled without an executor service account | Set `executor.serviceAccountName` |
| Pod stuck `ContainerCreating` on the `exec-sa-token` volume | No token Secret for the executor service account (none are created since Kubernetes 1.24) | Create `<sa>.service-account-token` or annotate the service account with `workflows.argoproj.io/service-account-token.name` |
| "failed to look-up entrypoint/cmd for image ..." | No `command`, and the registry lookup failed (private registry, missing pull secret, rate limit) | Set `command`, or add the image to the `images` index |
| Step runs an old command after an image update | Entrypoint cache keyed by image reference | Set `command` explicitly, or use a new tag |
| Container exits with code 64 | The emissary itself failed (bad template, missing binary, file errors) | Read the `main` container log; the executors page says it "may indicate a bug in the emissary" |
| Exit code 65 in init-less mode, node `Error` | `supervisor` pre-main failure, for example an input artifact download | Read the `supervisor` log and `/var/run/argo/status` |
| Init-less pods rejected with "unknown field" or "feature gate disabled" | Image volumes not available | Enable `ImageVolume` or upgrade; or turn init-less off |
| Init-less step fails with `EROFS` before the command runs | `readOnlyRootFilesystem` with an input artifact on the root filesystem | Mount a writable `emptyDir` at the artifact's directory |
| Pod never finishes after `main` exits | An injected sidecar (service mesh) ignores SIGTERM or cannot be exec'd | Annotate `workflows.argoproj.io/kill-cmd-<container>`, disable injection for workflow pods |
| Outputs missing although the step succeeded | Output path not under the declared path, `wait` failed, or the task result never completed | Check the `wait` log and the WorkflowTaskResult's `report-outputs-completed` label |
| Very large template or args fail at pod creation | Offload ConfigMap could not be created | See the note below; grant the controller `create` on ConfigMaps if needed |
| A tenant runs a privileged or host-mounting pod through a Workflow | Workflow submitters can create any pod spec with any service account in the namespace | Admission policy on workflow namespaces, workflow restrictions, separate namespaces for powerful service accounts |

> [!question] Verify against current documentation
> The offload ConfigMap is created by the controller with its own service account (`submitPod`). The shipped controller roles at v4.1.7 (`argo-cluster-role` and the namespace-install `argo-role`) grant only `get`, `watch` and `list` on `configmaps`, and `docs/offloading-large-workflows.md` does not mention extra RBAC. Check whether offloading works in your installation before relying on templates or arguments larger than 128 KiB.

## Debugging

- **Pod layout.** `kubectl -n pipelines get pod <pod> -o jsonpath='{range .spec.initContainers[*]}{.name}{" "}{end}{"| "}{range .spec.containers[*]}{.name}{" "}{end}{"\n"}'` shows `init | wait main` (legacy) or `| supervisor main` (init-less).
- **The wrapped command.** `kubectl -n pipelines get pod <pod> -o jsonpath='{.spec.containers[?(@.name=="main")].command}'` shows `/var/run/argo/argoexec emissary ... -- <your command>`.
- **Logs per container.** `kubectl logs <pod> -c main` for your output and emissary messages ("sub-process exited", "not saving outputs - not main container"); `-c init` for artifact download; `-c wait` for output saving; a sidecar's own log shows "main container(s) exited, terminating container" and "emissary: killing containers" when it stops itself; `-c supervisor` in init-less mode. `argo logs` shows `main` by default.
- **Inspect the shared volume while it runs.** `kubectl exec <pod> -c main -- ls -R /var/run/argo/ctr /var/run/argo/outputs` shows exit codes, captured output and copied outputs.
- **Pause a step for debugging.** Set `ARGO_DEBUG_PAUSE_BEFORE` or `ARGO_DEBUG_PAUSE_AFTER` to `true` in the container's env; release it by creating `/var/run/argo/ctr/main/before` or `.../after` (`docs/debug-pause.md`, `runEmissary`). Debug pause also removes the pod deadline.
- **Task results.** `kubectl -n pipelines get workflowtaskresults -l workflows.argoproj.io/workflow=<wf> -L workflows.argoproj.io/report-outputs-completed` shows which nodes have reported; the object's `outputs` is what the controller copies.
- **Identity and token.** `kubectl -n pipelines get pod <pod> -o jsonpath='{.spec.serviceAccountName}{" "}{.spec.automountServiceAccountToken}{"\n"}'`; check the `exec-sa-token` volume and mounts. `kubectl auth can-i create workflowtaskresults.argoproj.io -n pipelines --as system:serviceaccount:pipelines:ci-executor` checks the Role.
- **Security context in effect.** `kubectl -n pipelines get pod <pod> -o jsonpath='{.spec.securityContext}{"\n"}{range .spec.containers[*]}{.name}{": "}{.securityContext}{"\n"}{end}'`.
- **Admission rejections.** The Workflow node message carries the API server's error from pod creation; `kubectl -n pipelines get events --field-selector involvedObject.name=<wf>` and the controller log show it too.
- **Controller side.** Logs "Offloaded container args to configmap. Args >128KB will use @filename syntax", "Terminating pod as part of workflow shutdown", "Terminating pod which has exceeded workflow deadline", and "signaled container" with the container's stdout and stderr from `pods/exec`.

## When to use which setting

| Goal | Use | Instead of |
|---|---|---|
| Non-root everywhere | Pod `securityContext` via `workflowDefaults`, `-nonroot` executor image, `executor.securityContext` | Per-workflow settings that teams forget |
| Restricted Pod Security Standard | The three sources above plus volumes to write to | Exempting workflow namespaces from PSA |
| Steps that need no Kubernetes access | `automountServiceAccountToken: false` plus `executor.serviceAccountName` | Binding the executor Role to the step's own service account and leaving the token in `main` |
| Steps that deploy or manage objects | A dedicated service account per workflow type with exactly those permissions, in a namespace only trusted submitters use | The namespace `default` service account bound to `admin` |
| Avoid registry lookups and surprises | Always set `command` | Relying on the image's entrypoint |
| Faster pod start, no init containers, recent Kubernetes | Init-less layout (Beta), after checking image-volume support and admission policy | Enabling it cluster-wide without testing artifacts and `readOnlyRootFilesystem` |
| Change one pod field the API does not expose | Template `podSpecPatch` in admin-owned templates | Letting submitters set `podSpecPatch` |
| Bound what any Workflow can create | Admission policy on workflow namespaces, plus workflow restrictions | Trusting submitters' manifests |

## Sources

- `argo-workflows` `docs/workflow-executors.md`, `docs/initless-pod.md`, `docs/workflow-pod-security-context.md`, `docs/empty-dir.md`, `docs/debug-pause.md`, `docs/sidecar-injection.md` at v4.1.7
- `argo-workflows` `docs/service-accounts.md`, `docs/service-account-secrets.md`, `docs/workflow-rbac.md`, `docs/security.md` at v4.1.7
- `argo-workflows` `docs/workflow-controller-configmap.yaml`, `docs/offloading-large-workflows.md`, `docs/new-features.md` at v4.1.7
- `argo-workflows` `workflow/controller/workflowpod.go` at v4.1.7: `createWorkflowPod`, `newPodBuilder`, `build`, `processPodSpecPatch`, `newInitContainers`, `newWaitContainer`, `newSupervisorContainer`, `newExecContainer`, `createEnvVars`, `createVolumes`, `addSchedulingConstraints`, `setupServiceAccount`, `executorServiceAccountName`
- `argo-workflows` `workflow/controller/workflowpod_layout.go` (`legacyLayout`, `initlessLayout`), `workflow/controller/workflowpod_submit.go` (`submitPod`) at v4.1.7
- `argo-workflows` `workflow/controller/operator.go` (`getServiceAccountTokenName`), `workflow/controller/exec_control.go` (`applyExecutionControl`), `workflow/controller/taskresult.go` (`taskResultReconciliation`), `workflow/controller/pod/queue.go` (`signalContainers`), `workflow/controller/entrypoint/` at v4.1.7
- `argo-workflows` `workflow/signal/signal.go` (`Container`, `killCommand`) at v4.1.7
- `argo-workflows` `workflow/executor/emissary/emissary.go`, `workflow/executor/emissary/binary.go` (`copyBinary`), `workflow/executor/postmain.go` (`PostMain`), `workflow/executor/taskresult.go` at v4.1.7
- `argo-workflows` `cmd/argoexec/commands/emissary.go` (`runEmissary`), `cmd/argoexec/commands/init.go` (`loadArtifacts`), `cmd/argoexec/commands/wait.go`, `cmd/argoexec/commands/root.go` at v4.1.7
- `argo-workflows` `workflow/common/security_context.go` (`MinimalCtrSC`, `MinimalPodSC`), `workflow/common/common.go` (container names, paths, `MaxEnvVarLen`, `AnnotationKeyKillCmd`) at v4.1.7
- `argo-workflows` `config/config.go` at v4.1.7: `Executor`, `MainContainer`, `Images`, `KubeConfig`, `InitlessPodConfig`, `GetExecutor`
- `argo-workflows` `pkg/apis/workflow/v1alpha1/workflow_types.go` at v4.1.7: `WorkflowSpec` and `Template` fields `serviceAccountName`, `automountServiceAccountToken`, `executor`, `securityContext`, `podSpecPatch`, `ExecutorConfig`
- `argo-workflows` `manifests/cluster-install-no-crds/workflow-controller-rbac/workflow-controller-clusterrole.yaml`, `manifests/namespace-install/workflow-controller-rbac/workflow-controller-role.yaml` at v4.1.7
- Kubernetes documentation, "Pod Security Standards" (`content/en/docs/concepts/security/pod-security-standards.md` in `kubernetes/website`), read 2026-11-30

## Key takeaways

- A legacy workflow pod has `init` (copies `argoexec`, writes the template, downloads inputs), `main` (your command run by `argoexec emissary`), and `wait` (saves outputs and logs), sharing the `/var/run/argo` `emptyDir`.
- The emissary is the only executor since v3.4. It needs no privileges and no API access; it communicates through files, writes exit code 64 on its own failure, and copies outputs from anywhere in your container's filesystem.
- Outputs reach the controller through a per-node `WorkflowTaskResult` written by `wait`, so the executor Role is just `create` and `patch` on `workflowtaskresults`. The controller stops containers through `pods/exec`.
- The init-less layout (Beta, v4.1) replaces `init` and `wait` with `supervisor` and an image volume; check image-volume support, `readOnlyRootFilesystem` with input artifacts, and admission policy first.
- Workflow pods run as root by default. Non-root and the Restricted profile need the pod security context, `mainContainer` defaults and `executor.securityContext`, ideally with the `-nonroot` executor image.
- All containers use the template's or workflow's service account, else `default`. `automountServiceAccountToken: false` plus `executor.serviceAccountName` (with a token Secret) keeps credentials out of `main`.
- Permission to create Workflows in a namespace is permission to create arbitrary pods as any service account there.

## Common misconceptions

- **"The executor needs privileged access or the Docker socket."** That was true of removed executors; the emissary is unprivileged and file-based.
- **"`init` only appears when there are input artifacts."** In the legacy layout the controller always adds it, because it copies the `argoexec` binary that `main` runs.
- **"Setting `runAsNonRoot` on my container is enough for Restricted."** The policy checks every container, including `init` and `wait`, which take their settings from the executor configuration.
- **"`automountServiceAccountToken: false` is a free hardening switch."** Without an executor service account and its token Secret, the pod is not created.
- **"A template's `securityContext` adds to the workflow's."** It replaces it.
- **"Only cluster admins can create privileged pods."** Anyone who can submit Workflows can create whatever pods admission allows in that namespace, with any service account there.
- **"Outputs are read from the pod by the controller."** The `wait` container uploads artifacts and reports parameters in a task result; the controller never reads the pod's filesystem.

## Self-check questions

1. Name the three containers of a legacy workflow pod and one file each writes under `/var/run/argo`.
2. Why can an output artifact live at `/tmp/result` in the image's base layer, with no volume?
3. A step's container has no `command`. What must happen before the pod is created, and what error appears if it fails?
4. Ravi sets `runAsNonRoot: true` on Asha's `main` container, but Pod Security Admission in `restricted` mode still rejects the pod. Which containers are likely failing, and which setting fixes them?
5. What does the controller need `pods/exec` for?
6. Asha sets `automountServiceAccountToken: false` on her Workflow and the controller refuses to create the pod. What is missing, and what else must exist in the namespace?
7. What changes for input artifacts when init-less mode is on, and why does `readOnlyRootFilesystem` matter?
8. Why does the security page say that permission to create a Workflow is like permission to create pods "or anything else" in the namespace?

> [!success]- Answers
> 1. `init` writes `argoexec` and `template`; `main` (its emissary) writes `ctr/main/exitcode` and `outputs/parameters/...` or `outputs/artifacts/....tgz`; `wait` writes `ctr/<name>/signal` when it needs to stop a container (and reads the outputs to upload them).
> 2. The emissary runs inside `main` and, after your process exits, copies each declared output path from the container's own filesystem to `/var/run/argo/outputs/` on the shared `emptyDir`, where `wait` picks it up.
> 3. The controller must find the image's entrypoint and cmd, from the `images` index in its ConfigMap or from the registry using the workflow's service account and pull secrets, because the emissary needs the full command line. On failure: "failed to look-up entrypoint/cmd for image ..., you must either explicitly specify the command, or list the image's command in the index".
> 4. `init` and `wait` (and possibly sidecars): they have no security context by default, so they fail `allowPrivilegeEscalation`, capabilities and possibly seccomp and non-root checks. Set `executor.securityContext` (and use the `-nonroot` executor image), plus pod-level `runAsNonRoot` and `seccompProfile`.
> 5. To deliver signals to containers, since Kubernetes cannot stop a single container: it execs `argoexec kill <sig> 1` (or a shell `kill`, or a command from the `kill-cmd-<container>` annotation) on shutdown, deadlines, and to stop sidecars.
> 6. `executor.serviceAccountName`: without it `setupServiceAccount` fails with "executor.serviceAccountName must not be empty if automountServiceAccountToken is false". The namespace also needs that service account, a token Secret for it (named `<sa>.service-account-token` or referenced by the `workflows.argoproj.io/service-account-token.name` annotation), and a Role binding with `create` and `patch` on `workflowtaskresults`.
> 7. Input artifacts are no longer `subPath` bind mounts but symlinks the emissary creates inside `main`'s filesystem, pointing into a shared `emptyDir`. Creating the symlink needs a writable path, so with `readOnlyRootFilesystem: true` an artifact path on the root filesystem fails with `EROFS`; mount a writable volume at its directory.
> 8. The controller creates the pods with its own permissions, any pod spec in the Workflow is passed through (only workflow restrictions limit this), and "There is no restriction on which service account in a namespace may be used", so the submitter can run any image as any service account the namespace holds, within admission policy.

## Exercises

1. Read `build` in `workflow/controller/workflowpod.go` at v4.1.7 and list, in order, every place a security-relevant field of the pod (`serviceAccountName`, token mount, `securityContext`, `hostNetwork`, volumes) is set or can be overridden. Mark which ones a `podSpecPatch` can still change afterwards.
2. Read `runEmissary` and `emissary.Kill` and describe exactly what happens, with timings, to a pod with `main` and one sidecar when `main` exits with code 1.
3. Design the namespace, service accounts, Roles and controller ConfigMap settings for a team that runs both untrusted CI builds (no Kubernetes access) and trusted deploy workflows (create Deployments in two namespaces), on a cluster that enforces `restricted` everywhere.
4. Take a workflow you know and list every write it makes to the container filesystem; rewrite it so it runs with `readOnlyRootFilesystem: true` and `runAsNonRoot: true` in both the legacy and the init-less layout.
5. Compare the default `argo-cluster-role` with what the controller does in this chapter (`pods/exec`, ConfigMaps, secrets for token names and registry lookups) and write down which permissions you could remove in a namespaced install, and what would break.
6. Optional, on your own test cluster: run a workflow with `ARGO_DEBUG_PAUSE_AFTER=true`, exec into `main`, and inspect `/var/run/argo` before releasing the pause.

## What changed in your mental model?

Before: a workflow step is "my container in a pod", and security is whatever the image does. After: every step is a pod the controller assembles from several sources (template, workflow, defaults, controller ConfigMap, `podSpecPatch`), with Argo's own `init` and `wait` containers and an unprivileged emissary wrapped around your command that talks through files on a shared `emptyDir`. Outputs leave through task-result objects, signals arrive through `pods/exec`, and identity comes from a service account that any submitter in the namespace can choose. Hardening means configuring all of those sources, not just the container you wrote.

## Can you explain this to a teammate?

A teammate asks why their "simple" workflow pod has three containers, why the security scanner flags two of them, and why turning off the service account token broke it. In two minutes, explain what `init`, `wait` and the emissary do, where their security settings come from, and how the executor service account pattern works.

## Red-team this design

> A platform team lets every developer submit Workflows in a shared `ci` namespace. The namespace has three service accounts: `default` (bound to `edit` "so builds can create test resources"), `deployer` (bound to `cluster-admin` for production deploys), and `ci-executor` with the executor Role. Workflows run as `default`. To satisfy the security team, `workflowDefaults` sets `runAsNonRoot: true`, and `podSpecPatch` is allowed "for flexibility". The namespace is labelled `pod-security.kubernetes.io/enforce: baseline`. Workflow pods have their tokens mounted. Init-less mode is enabled because "fewer containers is more secure".

What can go wrong?

> [!success]- Discussion
> - **`deployer` in a shared namespace:** any developer can set `serviceAccountName: deployer` on a Workflow and get `cluster-admin`; the docs say there is no restriction on which service account in a namespace may be used. Move privileged service accounts to namespaces only trusted pipelines (or admin-owned WorkflowTemplates under `Strict`) can use.
> - **`default` bound to `edit`:** every step, including third-party build tools, gets `edit` through the mounted token. Use a step service account with no permissions, `automountServiceAccountToken: false`, and `executor.serviceAccountName: ci-executor`.
> - **`podSpecPatch` allowed:** a patch applied after everything else can set `hostPath` volumes, host namespaces, privileged containers (where admission allows) or a different service account. Under `baseline` many of these are still rejected, but service account changes and risky-but-allowed fields are not. Block it for submitters with workflow restrictions.
> - **`baseline` instead of `restricted`:** containers may still run with added capabilities and privilege escalation; `runAsNonRoot` in workflow defaults is a default, not an enforcement, and a Workflow can override it. Enforce `restricted` and configure the executor and main-container security contexts to match.
> - **Init-less for "security":** fewer containers is not a security property; it is a Beta layout that needs image volumes, changes artifact semantics and may conflict with `restricted` admission because of the `image` volume type. Enable it for start-up speed after testing, not as hardening.

## Common interview and system-design question

*"How would you run untrusted build steps on a shared Kubernetes cluster with a workflow engine?"* A strong answer starts from the fact that a workflow engine is a pod factory: whoever can submit work can create pods with any service account in the namespace, so trust boundaries are namespaces, service accounts and admission policy. It describes per-step pods running as non-root with a read-only root filesystem, dropped capabilities and a default seccomp profile enforced by Pod Security Admission, writes going only to `emptyDir` volumes, no Kubernetes token in the step container, and a separate minimal identity for the engine's own helper containers that report results through a narrow API object. It adds approved-template enforcement so submitters cannot change the pod spec, network policy for egress, and separate namespaces for privileged deploy pipelines. Strong candidates map these to Argo's emissary pod model, `executor` and `mainContainer` settings, the `-nonroot` executor image, `automountServiceAccountToken: false` with `executor.serviceAccountName`, workflow restrictions, and the WorkflowTaskResult-only executor Role.

## What to build next

Read [[10 - The Argo Server]], which covers the API and UI that most users submit through, its authentication modes and how it maps users to Kubernetes RBAC. The security themes of this chapter come together in [[07 - Threat Model - Argo Workflows]].

**Next:** [[10 - The Argo Server]]
