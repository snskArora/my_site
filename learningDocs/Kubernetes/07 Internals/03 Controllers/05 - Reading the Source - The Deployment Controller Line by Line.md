#kubernetes #internals

# Reading the Source - The Deployment Controller Line by Line

> [!abstract] What you will learn
> - How the `kubernetes/kubernetes` repository is laid out, which files are generated, and where all the code for one resource lives.
> - How a component binary is assembled, and how kube-controller-manager finds, builds and starts the Deployment controller.
> - What `pkg/controller/deployment` does in v1.38.0, function by function: handlers, queue, `syncDeployment`, revisions, scaling, rolling update, `Recreate`, progress and status.
> - A complete rollout of five replicas computed through the real functions, including a status write that normally fails with a conflict.
> - Edge cases that only the code shows, such as a rollback that never reports its deadline.
> - A method you can reuse on any component: from an event, a field or a feature gate to the code, and from the code to its KEP, its tests and its history.

## Summary

Kubernetes is a large repository, but it is a regular one. Every component binary is built the same way, almost every controller has the same shape, and the code for an API type is spread over a fixed set of directories. Once you know the pattern, you can answer most questions of the form "what exactly happens when...?" in a few searches.

This file teaches that skill with one controller. The Deployment controller is a good choice: about 3,200 lines without tests, no expectations and no direct work on Pods, yet it has adoption, revisions, arithmetic, conditions and timers.

The whole controller fits in one sentence. An event on a Deployment, a ReplicaSet or (in one case) a Pod puts the key `namespace/name` of a Deployment into a queue. A worker takes the key, reads the Deployment and its ReplicaSets from local caches, makes **at most a small step**, writes the status, and relies on the next event to be called again.

Read this file with the source open. All paths are relative to the root of the GitHub repository `kubernetes/kubernetes` at tag v1.38.0. What a rollout looks like from the user's side is in [[04 - ReplicaSets and Deployments]]. Informers, workqueues, listers and rate limiters are explained in [[01 - Controllers, Informers and the Reconciliation Loop]]. Both are assumed here.

> [!info] What is derived
> This file is about the code, so it follows the v1.38.0 source. Statements about effects that no comment, test or document states are marked **derived**: I concluded them by reading the functions named, and nothing was run. Differences from the documentation are listed under Debugging.

## Part one: orientation

### The top-level directories

| Directory | What it holds | When you go there |
|---|---|---|
| `cmd/` | One directory per binary (`kube-apiserver`, `kube-controller-manager`, `kube-scheduler`, `kubelet`, `kube-proxy`, `kubeadm`, `kubectl`), plus small build tools | Flags, start-up order, which controllers run |
| `pkg/` | The code of the components that is not meant to be imported by others | Controllers, kubelet, kube-proxy, scheduler, validation, registry |
| `staging/src/k8s.io/` | Modules that are published as separate repositories: `api`, `apimachinery`, `apiserver`, `client-go`, `kubectl` and more | API types, the client library, the generic API server |
| `plugin/` | Admission plugins and authorizers that belong to kube-apiserver, including the built-in RBAC roles | Why a controller may or may not do something |
| `api/` | Generated descriptions of the API: `openapi-spec/`, `discovery/`, and lists of accepted API rule violations | The exact schema of a type |
| `test/` | Integration, end-to-end and node tests, and the feature gate list in `compatibility_lifecycle/` | Proof of intended behaviour |
| `hack/` | Scripts for developers: code generation, verification, test runs | How a generated file came to be |
| `vendor/` | Copies of third-party modules at the versions in `go.mod` | A stack trace that leaves Kubernetes |
| `build/`, `cluster/`, `CHANGELOG/` | Release builds, old deployment scripts, release notes | Finding the change behind a behaviour |

### Staging: one source, many repositories

`k8s.io/client-go` looks like an external dependency in every import. It is not. `staging/README.md` calls the code in `staging/` "authoritative, i.e. the only copy of the code". The published repositories, such as `kubernetes/client-go`, are read-only copies that a bot refreshes periodically. The rules are in `staging/publishing/rules.yaml`: for each destination repository, they map a branch to a source branch and directory of the main repository.

Why this construction? Users need small libraries with their own versions, while developers need to change an API type, the client and a controller in one commit. A single source with published copies gives both. The price is a rule for readers: **fix and read in `staging/`, import from the published module.**

Inside the main repository, a Go workspace (`go.work`) and `replace` lines in `go.mod` point the imports to the local directories:

```text
k8s.io/api v0.0.0
k8s.io/api => ./staging/src/k8s.io/api
```

So `import "k8s.io/client-go/tools/cache"` means `staging/src/k8s.io/client-go/tools/cache`. You will not find `client-go` under `vendor/k8s.io`. That directory holds only the `k8s.io` modules that are developed elsewhere, such as `klog`, `utils` and `kube-openapi`.

Versions follow a simple rule, documented in the README of `client-go`: Kubernetes `v1.x.y` is published as `v0.x.y`. For v1.38.0 that is `v0.38.0`.

### Generated code

A lot of the repository is written by programs. Reading it is rarely useful, and editing it is always wrong. Recognise it by:

1. **The header.** Go files say `// Code generated by <tool>. DO NOT EDIT.` The name of the tool tells you what it does.
2. **The file name.** `zz_generated.*.go`, `generated.pb.go`, `generated.proto` and `types_swagger_doc_generated.go`. The `.gitattributes` file at the root lists such patterns.
3. **The directory.** Everything for one type under `client-go/informers`, `client-go/listers`, `client-go/kubernetes/typed` and `client-go/applyconfigurations` is generated, although the file names look normal (`deployment.go`).

| Generated file for `apps/v1` | Tool in its header | Gives you |
|---|---|---|
| `zz_generated.deepcopy.go` | `deepcopy-gen` | `DeepCopy()` |
| `zz_generated.conversion.go` | `conversion-gen` | Versioned type to and from the internal type |
| `zz_generated.defaults.go` | `defaulter-gen` | Calls into the hand-written `SetDefaults_*` functions |
| `zz_generated.validations.go` | `validation-gen` | Declarative validation from tags in `types.go` |
| `generated.pb.go` | `protoc-gen-gogo` | Protobuf encoding |
| `informers/apps/v1/deployment.go` and its lister and client | `informer-gen`, `lister-gen`, `client-gen` | What the controller uses to read and write |

The input is nearly always `types.go` plus comment tags such as `+optional`. The entry point is `hack/update-codegen.sh`, and `hack/verify-codegen.sh` checks that nobody forgot to run it. The generators themselves are explained in [[02 - API Machinery - Schemes, Codecs, Conversion and Validation]].

### Where the code for one resource lives

This is the map for Deployment. Replace the group and the name, and it works for most built-in types.

| Question | File |
|---|---|
| Which fields does the API have? | `staging/src/k8s.io/api/apps/v1/types.go` |
| What is the internal type? | `pkg/apis/apps/types.go` |
| What are the defaults? | `pkg/apis/apps/v1/defaults.go`, `SetDefaults_Deployment` |
| What is rejected? | `pkg/apis/apps/validation/validation.go`, `ValidateDeployment` and `ValidateDeploymentUpdate`, plus `zz_generated.validations.go` |
| What does the API server change or reset on a write? | `pkg/registry/apps/deployment/strategy.go` |
| Which subresources exist, and what are the short names? | `pkg/registry/apps/deployment/storage/storage.go` |
| Under which version is it served? | `pkg/registry/apps/rest/storage_apps.go` |
| Which fields disappear when a gate is off? | `pkg/api/deployment/util.go`, `DropDisabledFields` |
| Which columns does `kubectl get` show? | `pkg/printers/internalversion/printers.go`, `printDeployment` |
| Who acts on it? | `pkg/controller/deployment/` |
| What may that controller do? | `plugin/pkg/auth/authorizer/rbac/bootstrappolicy/controller_policy.go` |
| How do `rollout undo`, `status` and `pause` work? | `staging/src/k8s.io/kubectl/pkg/polymorphichelpers/` |
| What does the kubelet do with it? | Nothing. A search for `Deployment` in the Go files of `pkg/kubelet` has no hit |

The last row is typical and useful. The kubelet knows Pods, not Deployments. For a *Pod* field the acting code is in `pkg/kubelet` or `pkg/scheduler` instead of `pkg/controller`.

The registry strategy deserves a look before any controller, because it decides what a write *means*. Two lines of `strategy.go` matter later in this file:

- `PrepareForUpdate` of the main resource raises `metadata.generation` when `spec` **or the annotations** change. The comment gives the reason: annotations are copied to the ReplicaSets, so a change must be noticed.
- `PrepareForUpdate` of the *status* strategy restores `spec` and `metadata.labels` from the stored object, but **not the annotations**. A status write can therefore change annotations, and it does not raise the generation. The controller uses this to store the revision number.

### How a binary is assembled

All main components follow one pattern. `main` is a few lines, a cobra command (cobra is the Go library for command lines) holds the flags, *options* are turned into a *config*, and `Run` blocks until the end.

| Binary | Command constructor | Main function |
|---|---|---|
| `kube-controller-manager` | `NewControllerManagerCommand` | `Run` in `app/controllermanager.go` |
| `kube-apiserver` | `NewAPIServerCommand` | `Run` in `app/server.go` |
| `kube-scheduler` | `NewSchedulerCommand` | `runCommand`, then `Run`, in `app/server.go` |
| `kubelet` | `NewKubeletCommand` | `Run`, `run` and `RunKubelet` in `app/server.go` |
| `kube-proxy` | `NewProxyCommand` | `Options.Run` in `app/options.go` |

(All under `cmd/<binary>/`.) For kube-controller-manager the steps are:

1. **Defaults.** `NewKubeControllerManagerOptions` calls `NewDefaultComponentConfig`, which runs the defaulting functions of the versioned configuration type. For our controller that ends in `RecommendedDefaultDeploymentControllerConfiguration`: `ConcurrentDeploymentSyncs = 5` (`pkg/controller/deployment/config/v1alpha1/defaults.go`).
2. **Flags.** `KubeControllerManagerOptions.Flags` lets each controller add its own. `DeploymentControllerOptions.AddFlags` adds one, `--concurrent-deployment-syncs` (`cmd/kube-controller-manager/app/options/deploymentcontroller.go`).
3. **Feature gates** are set in `PersistentPreRunE`, before anything asks for them.
4. **Config.** `RunE` calls `s.Config`, which validates the options, builds the API client, and copies the options into the config with `ApplyTo`.
5. **Run.** `Run(ctx, c.Complete())` starts the event broadcaster, the health checks and the HTTPS server, and then the leader election ([[02 - Leader Election and Leases]]).

The separation has a purpose. Options are what a user may type, the config is what a program may use, and tests can build a config without any flags.

> [!tip] From a flag to its effect
> Search for the flag name in quotes to find the options field, then for the field name to find `ApplyTo`, then for the config field to find its reader. For `--concurrent-deployment-syncs` the chain is `ConcurrentDeploymentSyncs` in the options, the same name in `ComponentConfig.DeploymentController`, and finally the argument of `dc.Run`.

### How the controller is registered and started

A `ControllerDescriptor` (`cmd/kube-controller-manager/app/controller_descriptor.go`) is static metadata: a name, aliases, a constructor, required feature gates, and whether the controller is off by default. `NewControllerDescriptors` registers all of them, and panics on a duplicate. Ours is in `cmd/kube-controller-manager/app/apps.go`:

```go
func newDeploymentControllerDescriptor() *ControllerDescriptor {
	return &ControllerDescriptor{
		name:        names.DeploymentController,
		aliases:     []string{"deployment"},
		constructor: newDeploymentController,
	}
}
```

`names.DeploymentController` is the string `deployment-controller`. This is the name that `--controllers` accepts. The start function is `newDeploymentController`. It creates a client named `deployment-controller`, passes the shared informers to `deployment.NewDeploymentController`, and wraps `dc.Run` in a small loop object with the number of workers.

```mermaid
flowchart TB
    M["main()"] --> C["NewControllerManagerCommand: options, flags, gates"]
    C --> R["Run: servers, leader election"]
    R --> L["OnStartedLeading: NewControllerDescriptors"]
    L --> X["CreateControllerContext: client builders, shared informer factory"]
    X --> B["BuildControllers: calls each constructor"]
    B --> N["newDeploymentController: NewDeploymentController registers event handlers"]
    N --> I["InformerFactory.StartWithContext"]
    I --> G["RunControllers: one goroutine per controller"]
    G --> D["DeploymentController.Run: wait for caches, start 5 workers"]
```

The order of the last steps is a design rule. All constructors run **before** the informers start. A constructor asks the factory for an informer, and only informers that somebody asked for are started. Handlers are therefore registered before the first object arrives.

The client name matters for permissions. With `--use-service-account-credentials=true`, which kubeadm sets, the controller acts as the service account `deployment-controller` in `kube-system`. Its ClusterRole, `system:controller:deployment-controller`, is in `controller_policy.go`. It may create, update, patch and delete ReplicaSets, but it has **no right to create or delete Pods**. The rule "a Deployment never touches Pods" is enforced, not only intended.

## Part two: the walk through the controller

### The files

| File in `pkg/controller/deployment/` | Content |
|---|---|
| `deployment_controller.go` | Constructor, handlers, worker, `syncDeployment` |
| `sync.go` | Revisions, creation of the new ReplicaSet, scaling, cleanup, status |
| `rolling.go`, `recreate.go` | The two strategies |
| `progress.go` | Conditions and the deadline |
| `rollback.go` | Rollback by a deprecated annotation |
| `deployment_scheduling_manager.go` | New in v1.38: Workload objects for gang scheduling, behind the gate `WorkloadWithDeployment` (alpha, off) |
| `util/deployment_util.go` | Pure functions: arithmetic, conditions, annotations, comparisons |

The utility file is the easiest to read and to test, because its functions take objects and return numbers. When a controller has a `util` package, look there for the formulas.

### Construction: what is watched

`NewDeploymentController` creates an event recorder with the component name `deployment-controller`, a rate-limited queue named `deployment` with the default controller rate limiter, and handlers on three informers. It keeps listers for reading, and adds an index to the Pod informer (`AddPodControllerIndexer`), so that the Pods of one ReplicaSet can be found without scanning all Pods.

| Event | Handler | Which key is enqueued |
|---|---|---|
| Deployment added, updated, deleted | `addDeployment`, `updateDeployment`, `deleteDeployment` | Its own key, always |
| ReplicaSet added | `addReplicaSet` | With a controller reference: the owner. Without: every Deployment in the namespace whose selector matches |
| ReplicaSet updated | `updateReplicaSet` | The old owner if the reference changed, and the current owner. For an orphan: matching Deployments, if labels or reference changed |
| ReplicaSet deleted | `deleteReplicaSet` | The owner. A deleted orphan interests nobody |
| Pod deleted | `deletePod` | The owning Deployment, **only if its strategy is `Recreate`** |

Four details are worth a second look.

**Resolving the owner.** `resolveControllerRef` looks up the Deployment by *name*, because the lister has no index by UID, and then compares the UID. Without the second step, a ReplicaSet of a deleted Deployment `web` would wake a new Deployment that happens to have the same name.

**From a Pod to a Deployment takes two hops.** `getDeploymentForPod` follows the Pod's controller reference to a ReplicaSet, checks the UID, then follows that ReplicaSet's reference. If the ReplicaSet is already gone from the cache, the chain breaks and nothing is enqueued.

**There is no handler for new or changed Pods.** How does the controller learn that a Pod became available? The ReplicaSet controller counts Pods and writes `status.availableReplicas`. That is a ReplicaSet update, and it arrives through `updateReplicaSet`. For a rolling update the ReplicaSets hold everything the controller needs. `Recreate` is the exception, because it has to wait until old Pods are *gone*.

**Resync differs by type.** `updateReplicaSet` returns early if the `resourceVersion` did not change, so a periodic resync of ReplicaSets does nothing. `updateDeployment` has no such check. The resync of Deployments, every 12 to 24 hours by default, is the last safety net.

### Run, worker and retries

`Run` waits until the caches of Deployments, ReplicaSets and Pods have synced, and then starts the workers. `worker` calls `processNextWorkItem` until the queue shuts down:

```go
	key, quit := dc.queue.Get()
	if quit {
		return false
	}
	defer dc.queue.Done(key)

	err := dc.syncHandler(ctx, key)
	dc.handleErr(ctx, err, key)
```

The field `syncHandler` normally points to `syncDeployment`. It exists so that a test can replace it. Such indirections (`enqueueDeployment`, `nowFn`, `rsControl`) look strange until you open the tests.

`handleErr` has three outcomes:

1. No error, or an error that says the namespace is terminating: `Forget` the key. Retrying a create in a dying namespace is pointless.
2. Fewer than `maxRetries` (15) requeues so far: log at verbosity 2 and `AddRateLimited`.
3. Otherwise: report the error, log "Dropping deployment out of the queue", and `Forget`.

The delays are 5 ms, 10 ms, and so on up to 81.92 s for the fifteenth. The sum is 5 ms x (2^15 - 1) = 163.8 s (derived). So after about three minutes of failures plus the time of the attempts, the controller gives up on the key. "Gives up" sounds worse than it is: any later event for the Deployment or its ReplicaSets starts again with a fresh counter.

### syncDeployment in source order

This function is the table of contents of the controller. Every line is a decision that ends the pass or falls through to the next.

```mermaid
flowchart TB
    A["Get Deployment from the lister, DeepCopy"] --> B{"Not found?"}
    B -- yes --> Z["return nil"]
    B -- no --> C{"Selector empty?"}
    C -- yes --> C1["Event SelectingAll, return"]
    C -- no --> D["getReplicaSetsForDeployment: adopt and release"]
    D --> E{"deletionTimestamp set?"}
    E -- yes --> E1["syncStatusOnly"]
    E -- no --> F["checkPausedConditions"]
    F --> G{"spec.paused?"}
    G -- yes --> S["sync: scale, status"]
    G -- no --> H{"Rollback annotation?"}
    H -- yes --> H1["rollback"]
    H -- no --> I{"isScalingEvent?"}
    I -- yes --> S
    I -- no --> J{"Strategy"}
    J -- Recreate --> J1["getPodMapForDeployment, rolloutRecreate"]
    J -- RollingUpdate --> J2["rolloutRolling"]
```

1. **Read and copy.** The Deployment comes from the lister, that is, from the cache. "Not found" means it was deleted, and there is nothing to do: the garbage collector removes the ReplicaSets ([[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]]). `DeepCopy` is essential, because the cached object is shared with every other controller in the process.
2. **Empty selector.** An empty selector would match everything. The controller records the warning event `SelectingAll`, updates `observedGeneration`, and stops. API validation already rejects such an object ("empty selector is invalid for deployment"). This is defence in depth: a mistake here would adopt every ReplicaSet in the namespace.
3. **Claim ReplicaSets.** `getReplicaSetsForDeployment`, see the next section.
4. **Deletion.** With a `deletionTimestamp`, only the status is updated. Creating or scaling now would work against the garbage collector.
5. **Workload.** Only with the alpha gate `WorkloadWithDeployment` and `spec.scheduling` set: `ensureWorkloadForDeployment` creates or updates the Workload object before any ReplicaSet can need it.
6. **`checkPausedConditions`.** Only if a progress deadline is set. If the Deployment was just paused or resumed, it sets `Progressing` to `Unknown` with the reason `DeploymentPaused` or `DeploymentResumed`. Setting it on *resume* gives the condition a new `lastUpdateTime`, so the time spent paused does not count against the deadline. An existing `ProgressDeadlineExceeded` is left alone.
7. **Paused.** `sync` scales and updates the status, but never creates a ReplicaSet.
8. **Rollback.** Only if the annotation `deprecated.deployment.rollback.to` holds a number. This is how the `rollbackTo` field of old API versions survives. `kubectl rollout undo` does not use it. `rollback` copies the template from the chosen ReplicaSet into the Deployment, removes the annotation in the same update, and returns. The rollout itself happens in a later pass.
9. **Scaling event.** If somebody changed `spec.replicas`, `sync` runs and the pass ends. The rollout continues in a later pass.
10. **Strategy.** One of the two rollout functions. Anything else is an error, which validation prevents.

Why is the order fixed like this? Each check protects the ones below. Ownership must be settled before anything is counted. Pausing must win over a rollout. Scaling must be separated from a rollout, because the two divide replicas by different rules.

### Adoption and release

`getReplicaSetsForDeployment` lists **all** ReplicaSets in the namespace, not only those that match. The comment explains it: a ReplicaSet that the Deployment owns but whose labels no longer match has to be found too, so that it can be released. The list goes to a `ReplicaSetControllerRefManager` (`pkg/controller/controller_ref_manager.go`), and `ClaimObject` decides for each one:

| Controller reference | Labels match | Result |
|---|---|---|
| Another UID | - | Ignored |
| This Deployment | Yes | Kept |
| This Deployment | No | Released: a patch removes the reference. Not while the Deployment is being deleted |
| None | Yes | Adopted: a patch adds the reference. Not if either object is being deleted |
| None | No | Ignored |

Before the first adoption in a pass, `RecheckDeletionTimestamp` reads the Deployment **live** from the API server and compares UID and `deletionTimestamp`. The code refers to issue 42639. The cache may not know yet that the Deployment was deleted. Adopting then would attach a ReplicaSet to an owner that is about to go, and the garbage collector would delete it. The check runs at most once per pass (`canAdoptOnce`) and only if there is something to adopt, so the normal pass costs no extra request.

This is a pattern to remember: **read from the cache by default, and read live only before a step that is hard to undo.**

`getPodMapForDeployment` groups Pods by the UID of their ReplicaSet, using the index from the constructor. Only the `Recreate` branch calls it.

### Revisions: getAllReplicaSetsAndSyncRevision

Every path needs to know which ReplicaSet is new and which are old. `getAllReplicaSetsAndSyncRevision(ctx, d, rsList, createIfNotExisted)` in `sync.go` answers that, and it keeps the revision numbers right as a side effect. The last argument decides whether a missing ReplicaSet is created. Only `rolloutRolling`, `rollback` and the second half of `rolloutRecreate` pass `true`.

**Finding the new one.** `FindNewReplicaSet` sorts by creation time and returns the oldest ReplicaSet whose template equals the Deployment's. `EqualIgnoreHash` removes the label `pod-template-hash` from both sides and compares the rest semantically. It does not compare hashes. The comment says why: the hash changes when the API adds a field to the Pod template. Comparing hashes would turn an upgrade of Kubernetes into a rollout of every Deployment. Everything else in the list is old (`FindOldReplicaSets`).

**If it exists,** `getNewReplicaSet` does this:

1. Compute the revision: the highest one among the *old* ReplicaSets plus 1.
2. `SetNewReplicaSetAnnotations`: copy the Deployment's annotations except those in `annotationsToSkip`, raise the revision if it is lower, and append the previous number to the history if this ReplicaSet already had one.
3. If an annotation or `minReadySeconds` changed, **update the ReplicaSet and return at once**.
4. Otherwise copy the revision to the Deployment, add the condition `FoundNewReplicaSet` if there is no `Progressing` condition at all, and write the status if something changed.

**If it does not exist** and creation is allowed:

1. `ComputeHash` (`pkg/controller/controller_utils.go`) runs a 32-bit FNV-1a hash over the template, plus `status.collisionCount` if it is set. `rand.SafeEncodeString` turns the decimal digits into letters and digits that cannot form words.
2. Build the ReplicaSet: the name from `generateReplicaSetName`, the hash label in labels, selector and template, and an owner reference.
3. `NewRSNewReplicas` computes the start size, so the first step of the rollout is part of the creation.
4. `Create`. Then the event, the revision on the Deployment, and the condition `NewReplicaSetCreated`.

| Annotation (`deployment.kubernetes.io/...`) | On | Written by | Read by |
|---|---|---|---|
| `revision` | ReplicaSet, and a copy on the Deployment | `SetNewReplicaSetAnnotations`, `SetDeploymentRevision` | `MaxRevision`, `cleanupDeployment`, kubectl |
| `revision-history` | ReplicaSet | `SetNewReplicaSetAnnotations` | kubectl users. Limited to 2,000 characters |
| `desired-replicas` | ReplicaSet | `SetReplicasAnnotations` | `isScalingEvent`, `IsSaturated` |
| `max-replicas` | ReplicaSet | `SetReplicasAnnotations` | `getReplicaSetFraction` |

**`AlreadyExists` has three meanings,** and the code separates them. The name is deterministic, so a create that repeats after a crash or with a stale cache hits the same name.

- The existing ReplicaSet is owned by this Deployment and has the same template: this is our ReplicaSet. Carry on.
- The lister does not know it yet: return the lookup error and try again later.
- Its template or its owner differs: a real collision. Increase `status.collisionCount`, write it, and return the error. The next pass gets another hash and so another name.

> [!tip] Why hashes look alike
> The encoder maps each byte to one of 27 characters. Its input is a decimal number, so there are only ten possible inputs, and only `4`, `5`, `6`, `7`, `8`, `9`, `b`, `c`, `d` and `f` can appear. A 32-bit number has at most ten digits, so the hash has at most ten characters. (Derived from `SafeEncodeString` in `apimachinery/pkg/util/rand/rand.go`.)

### Detecting a scaling event

`isScalingEvent` compares `spec.replicas` with the annotation `desired-replicas` of every ReplicaSet that has replicas. A difference means that the Deployment was scaled since the annotation was written. The controller cannot ask "what was the value before?", because a queue key carries no history. So it stores the last value it acted on in the objects themselves. This is the usual way to detect a change in a level-triggered system.

Note that the function starts with `getAllReplicaSetsAndSyncRevision(..., false)`. A function whose name begins with `is` can write to the API server. Read bodies, not names.

### Scaling: scale and scaleReplicaSet

`scale` in `sync.go` has three cases, tested in this order:

1. **At most one ReplicaSet has replicas** (`FindActiveOrLatest`): give it the full number. If none has any, use the newest.
2. **The new ReplicaSet is saturated** (`IsSaturated`: right size, right annotation, all available): scale the old ones to 0.
3. **Several are active** and the strategy is `RollingUpdate`: scale proportionally.

The proportional case computes, for a Deployment with N replicas:

- `allowedSize` = N + surge, or 0 if N is 0.
- `deploymentReplicasToAdd` = `allowedSize` minus the sum of all `spec.replicas`. It can be negative.
- The ReplicaSets are sorted by size, largest first. Equal sizes: newer first when growing, older first when shrinking.
- For each one, `getReplicaSetFraction` returns `round(size x (N + surge) / max-replicas annotation) - size`. `GetReplicaSetProportion` limits this to what is still left.
- The rest, positive or negative, goes to the first ReplicaSet in the list.

The divisor is the *old* maximum, taken from the annotation. That is why the annotation exists: at this moment the Deployment only knows its new size.

`scaleReplicaSet` is the only function that changes the size of an existing ReplicaSet. It writes `spec.replicas` and both annotations in one update, and records the event `ScalingReplicaSet` only if the size changed. In the proportional case `forceUpdate` is `true`, so that annotations are refreshed even where the size stays the same. Otherwise the next pass would see a scaling event again.

### Rolling update: rolling.go

`rolloutRolling` gets the ReplicaSets with creation allowed, calls `reconcileRollingReplicaSets`, and then **always** calls `syncRolloutStatusAfter`, even if the first call failed. The inner function makes one kind of change per pass:

```go
	// Scale up, if we can.
	scaledUp, err := dc.reconcileNewReplicaSet(ctx, allRSs, newRS, d)
	if err != nil || scaledUp {
		return err
	}
```

Then follow the same pattern for `reconcileOldReplicaSets`, and `cleanupDeployment` if the stored status says that the rollout is complete.

**The two limits.** `ResolveFenceposts` turns `maxSurge` and `maxUnavailable` into numbers. The first rounds up, the second rounds down, and if both are 0, `maxUnavailable` becomes 1. The comment gives the reason for choosing that one: a surge might be blocked by a quota.

**Growing.** `reconcileNewReplicaSet` does nothing if the size is right, shrinks if it is too large, and otherwise asks `NewRSNewReplicas`:

`new size = size + min(N + surge - total, N - size)`, where `total` is the sum of `spec.replicas` over all ReplicaSets, and nothing happens if `total` has reached the ceiling.

**Shrinking.** `reconcileOldReplicaSets` first computes an upper bound:

`maxScaledDown = total - (N - maxUnavailable) - (new size - new available)`

If it is 0 or less, the pass ends here. Otherwise two steps follow:

1. `cleanupUnhealthyReplicas` walks through the old ReplicaSets, oldest first, and removes replicas that are not available, up to the bound. This relies on the ReplicaSet controller to delete unready Pods first.
2. `scaleDownOldReplicaSetsForRollingUpdate` recounts. It removes `available - (N - maxUnavailable)` replicas, oldest ReplicaSet first.

The two formulas are the same statement. `total` is all available plus all unavailable replicas. Subtract the unavailable new ones, and the bound is "available surplus plus unavailable old replicas". The first step takes the unavailable part, the second the surplus (derived).

The bound uses `spec.replicas`, while the second step uses `status.availableReplicas` and is not limited by the bound. The two agree as long as the ReplicaSet status is current. The race that follows is under Failure modes.

### Recreate: recreate.go

`rolloutRecreate` uses the same helpers in a different order:

1. Get the ReplicaSets **without** creating one. The comment says why: creating it first would scale up before scaling down.
2. `scaleDownOldReplicaSetsForRecreate` sets every active old ReplicaSet to 0.
3. If something was scaled, an error occurred, or `oldPodsRunning` is true, update the status and stop.
4. Create the new ReplicaSet if it is missing. `NewRSNewReplicas` returns N for this strategy.
5. Scale the new ReplicaSet to N if it is not there yet, which matters when an old ReplicaSet is reused. Then clean up and update the status.

`oldPodsRunning` checks two sources. First `status.replicas` of the old ReplicaSets, which does not include terminating Pods. Then the Pods themselves: any old Pod that is not `Failed` or `Succeeded` counts as running, and so a terminating Pod blocks the next step. The wake-up at the end comes from `deletePod`, the only reason why the controller watches Pods.

### Status: calculateStatus

`calculateStatus` in `sync.go` derives all counters from the ReplicaSets. It never counts Pods.

| Field | Source |
|---|---|
| `observedGeneration` | `metadata.generation` of the copy this pass worked on |
| `replicas` | Sum of `status.replicas` |
| `updatedReplicas` | `status.replicas` of the new ReplicaSet |
| `readyReplicas`, `availableReplicas` | Sums of the same status fields |
| `unavailableReplicas` | Sum of **`spec.replicas`** minus available, not below 0 |
| `terminatingReplicas` | Sum, with the gate `DeploymentReplicaSetTerminatingReplicas` (beta, on). Unset if one observed ReplicaSet does not report it |
| `collisionCount` | Copied |

`unavailableReplicas` mixes both sides on purpose. During a rollout of five replicas, with 7 wanted in total and 5 available, it is 2, although no Pod of the old version is missing.

The condition `Available` is true if `availableReplicas >= N - maxUnavailable`. For `Recreate`, `MaxUnavailable` returns 0, so all replicas are needed.

### Progress and the deadline: progress.go

`syncRolloutStatus` is the status function for rollouts. It calls `calculateStatus` and then decides about `Progressing`, unless there is no deadline, or the last rollout is complete and all replicas still belong to the new ReplicaSet. The first case that applies wins:

| Test | Condition | Reason |
|---|---|---|
| `DeploymentComplete`: updated, total and available replicas all equal N, and the generation is observed | `True` | `NewReplicaSetAvailable` |
| `DeploymentProgressing`: more updated, fewer old, more ready or more available than in the *stored* status | `True` | `ReplicaSetUpdated`, with a new `lastUpdateTime` |
| `DeploymentTimedOut`: `lastUpdateTime` plus the deadline has passed | `False` | `ProgressDeadlineExceeded` |

Progress is thus defined as a difference between two statuses, old and new. The stored status is the memory of the controller, as the annotation was for scaling.

A deadline needs a clock, but a stuck rollout produces no events. `requeueStuckDeployment` solves that. It runs only if the status did **not** change:

- Rollout complete or already timed out: no timer.
- `after = lastUpdateTime + progressDeadlineSeconds - now`. If it is at least one second, `enqueueAfter(after + 1s)`. The extra second avoids waking up a few milliseconds early.
- Otherwise put the key back at once, rate-limited.

If the status *did* change, no timer is needed: the status write causes an update event, and the next pass sets the timer. The timer lives in memory. After a restart or a change of leader, the initial list of Deployments enqueues every key, and each pass sets its timer again.

Finally, `getReplicaFailures` copies a `ReplicaFailure` condition from the new ReplicaSet, or else from any other. That is how "exceeded quota" reaches the Deployment.

`syncRolloutStatusAfter` is new in v1.38. It writes the status even if the reconcile step failed, and returns both errors. How it came to be is a good exercise in reading history, see Example 5.

### Cleanup

`cleanupDeployment` deletes old ReplicaSets beyond `revisionHistoryLimit`, lowest revision first. It skips any ReplicaSet that still has replicas in `spec` or `status`, that has not been observed at its latest generation, or that is already being deleted. The count is taken before the skipping, so a skipped ReplicaSet is not replaced by the next one in the list.

## Part three: the method

### From a message or event to the code

1. **Take the constant part of the text.** Names and numbers are filled in at run time. Search for the words between them.
2. **If nothing is found, search for less.** The text may be assembled from pieces.
3. **Search for the event reason.** It is often a constant, so search twice: once for the string, once for the name of the constant.

An example with a trap. You see the event `Scaled down replica set web-... from 5 to 4`.

```text
git grep -n "Scaled down replica set" -- pkg cmd      # no hit
git grep -n "Scaled up replica set" -- pkg cmd        # one hit, only the creation path
git grep -n '"ScalingReplicaSet"' -- pkg cmd          # both places in sync.go
```

The second place uses the format `Scaled %s replica set %s from %d to %d`, and the word "up" or "down" is a variable. From the hit, go up to the function (`scaleReplicaSet`), then find its callers. There are nine call sites, all in functions you now know, and the numbers in the event usually tell you which one it was.

The *source* of an event narrows the search. The component `deployment-controller` is the string given to `NewRecorder` in the constructor.

### From a field to its readers

YAML names and Go names differ in the first letter: `progressDeadlineSeconds` is `ProgressDeadlineSeconds`.

```text
git grep -n "ProgressDeadlineSeconds" -- pkg cmd plugin ':!*_test.go' ':!*zz_generated*'
```

Sort the hits by directory, using the map from part one: `defaults.go` sets it, `validation.go` limits it, `strategy.go` may reset it, and what is left are the readers. Here there are only two files, `progress.go` and `util/deployment_util.go`. The helper `HasProgressDeadline` shows a detail that users miss: the value 2147483647 (`math.MaxInt32`) means "no deadline".

If a field has no readers in `pkg` and `staging`, it does nothing. That is a finding too.

### From a feature gate to its uses

1. Look up the stage in `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`. If the gate is missing there, it no longer exists: the feature is always on, or gone.
2. Find the definition. Most are in `pkg/features/kube_features.go`. Others are in `staging/src/k8s.io/apiserver/pkg/features`, `client-go/features` and `controller-manager/pkg/features`. The comment names the owner and the KEP. The same file has a map of gates that a gate depends on.
3. Search for the name of the constant. For `WorkloadWithDeployment` you find a complete picture of a feature: `strategy.go` and `pkg/api/deployment/util.go` (drop the field when off), `controller_policy.go` (extra rights), `app/apps.go` (extra informer), the controller, and the tests.

That list is also a checklist of the places a new API field has to touch.

### From the code to the reason

- **The KEP** (Kubernetes Enhancement Proposal, the design document of a feature). Follow the number from the gate comment into `keps/sig-<name>/<number>-<title>/` in the GitHub repository `kubernetes/enhancements`. `kep.yaml` has the stages, and the README has motivation, risks, rejected alternatives and the test plan. For `terminatingReplicas` it is KEP-3973. The process is described in [[01 - The Kubernetes Project - SIGs, KEPs and Releases]].
- **Issue numbers in comments.** They mark hard-won lines. `#42639` at the adoption check is an example.
- **`git blame` and `git log -S`.** `git log -S'syncRolloutStatusAfter' -- pkg/controller/deployment` lists the commits that added or removed that text. From the commit you get to the pull request, where the discussion is.
- **Release notes.** Every user-visible change has a line with a pull request number in `CHANGELOG/CHANGELOG-1.38.md`.

A KEP states an intention at a point in time. Where the KEP and the code differ, the code runs.

### From the code to its tests

Tests tell you what the authors guarantee. There are three levels:

| Level | Where | What is real | For Deployments |
|---|---|---|---|
| Unit | Beside the code, `*_test.go` | One package with fake clients | `TestScale`, `TestResolveFenceposts`, `TestRequeueStuckDeployment` |
| Integration | `test/integration/deployment/` | API server, etcd and the controllers under test. No scheduler, no kubelet | `TestDeploymentHashCollision`, `TestFailedDeployment` |
| End-to-end | `test/e2e/apps/deployment.go` | A whole cluster | "deployment should support proportional scaling" |

- **Unit tests are tables of edge cases.** `TestResolveFenceposts` is a faster explanation of rounding than any prose.
- **Integration tests show races and object states.** There is no kubelet, so the tests set Pods to ready themselves (`markUpdatedPodsReady`). Look at `TestDeploymentHashCollision`: it does not search for two templates with the same hash. It changes the template *inside* the existing ReplicaSet, so that the next create finds the name taken by something different.
- **`ConformanceIt` marks a promise.** An end-to-end test with this wrapper belongs to the conformance suite and is listed in `test/conformance/testdata/conformance.yaml`. This is the strongest statement a test can make about intended behaviour.

If you find a behaviour with no test at any level, treat it as an implementation detail.

The Makefile has targets for the first two: `make test WHAT=./pkg/controller/deployment` and `make test-integration WHAT=./test/integration/deployment`. The second needs an etcd binary. For a single test, plain `go test -run` works in the package directory.

### Reading a diff between two releases

Before an upgrade, or when something changed after one, compare the two tags for one component:

```text
git diff --stat v1.37.0 v1.38.0 -- pkg/controller/deployment
git diff v1.37.0 v1.38.0 -- pkg/controller/deployment ':!*_test.go'
```

Then sort the changes into groups, because each group needs different attention:

1. **Behaviour behind a gate.** Look up the default. Off means it does not concern you yet.
2. **Behaviour without a gate.** Usually bug fixes. Read these line by line.
3. **Refactoring and plumbing.** Loggers, helper replacements, renamed parameters. Skim them.

A component also changes through its surroundings. Add the files from the resource map (`types.go`, `defaults.go`, `validation.go`, `strategy.go`), the feature list, and `staging/src/k8s.io/client-go/tools/cache` for anything about informers. Finish with "Urgent Upgrade Notes" and "Changes by Kind" in the changelog. In v1.38.0 the changelog file is split by pre-release, so read all sections back to `v1.38.0-alpha.1`. How to use this in an upgrade plan is in [[06 - Upgrades, Version Skew and API Deprecations]].

## Worked examples

> [!info] How these examples were built
> All are illustrative. I computed the numbers with a small re-implementation of the functions `ResolveFenceposts`, `NewRSNewReplicas`, `reconcileOldReplicaSets` and the proportional part of `scale` from v1.38.0. The order of API calls comes from reading the code. Nothing was run on a cluster. The hashes are encodings of invented hash values.

The object for the first three examples:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: shop
spec:
  replicas: 5
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels:
        app: web
    spec:
      containers:
        - name: web
          image: registry.example.com/web:1.5.0
```

The defaults apply. `ResolveFenceposts("25%", "25%", 5)` gives surge = ceil(1.25) = 2 and unavailable = floor(1.25) = 1. The ceiling is 5 + 2 = 7, and the floor is 5 - 1 = 4.

### Example 1: a full rollout through the functions

Before: the ReplicaSet `web-6c5d6d5d6d` (old, revision 1) has 5 of 5 available. The image is changed from `1.4.2` to `1.5.0`. The new Pods become available one after the other.

**The first pass in detail:**

| Call | Result |
|---|---|
| `updateDeployment` | Enqueues `shop/web` |
| `isScalingEvent` | `FindNewReplicaSet` finds none. The old one has `desired-replicas: 5`, equal to `spec.replicas`: no scaling event |
| `getNewReplicaSet(create)` | Revision = 1 + 1 = 2. `NewRSNewReplicas`: min(7 - 5, 5 - 0) = 2. **POST** ReplicaSet `web-75859f6b97` with 2 replicas, `revision: 2`, `desired-replicas: 5`, `max-replicas: 7` |
| Same function | Event `Scaled up replica set web-75859f6b97 from 0 to 2`. **PUT** Deployment status: revision annotation, `NewReplicaSetCreated` |
| `reconcileNewReplicaSet` | Total 5 + 2 = 7, ceiling reached: no change |
| `reconcileOldReplicaSets` | Bound 7 - 4 - 2 = 1. No unhealthy old replicas. Available 5 - 4 = 1: **PUT** old 5 to 4, with an event |
| `syncRolloutStatus` | **PUT** Deployment status again, see Example 2 |

**All following passes that change something**, and the waits between them. "Bound" is `maxScaledDown`:

| After | Function that acts | Arithmetic | Old | New (available) |
|---|---|---|---|---|
| First pass | - | - | 4 | 2 (0) |
| Next pass | `reconcileNewReplicaSet` | min(7 - 6, 5 - 2) = 1 | 4 | 3 (0) |
| | Nothing | Bound 7 - 4 - 3 = 0 | 4 | 3 (0) |
| 1st Pod available | `reconcileOldReplicaSets` | Bound 7 - 4 - 2 = 1, surplus 5 - 4 = 1 | 3 | 3 (1) |
| | `reconcileNewReplicaSet` | min(7 - 6, 5 - 3) = 1 | 3 | 4 (1) |
| 2nd Pod available | Old, then new | Bound 7 - 4 - 2 = 1, then min(1, 1) = 1 | 2 | 5 (2) |
| 3rd Pod available | `reconcileOldReplicaSets` | Bound 7 - 4 - 2 = 1, surplus 1 | 1 | 5 (3) |
| | Nothing | Bound 6 - 4 - 2 = 0 | 1 | 5 (3) |
| 4th Pod available | `reconcileOldReplicaSets` | Bound 6 - 4 - 1 = 1, surplus 1 | 0 | 5 (4) |
| 5th Pod available | `syncRolloutStatus` | `DeploymentComplete` is true: `NewReplicaSetAvailable` | 0 | 5 (5) |
| Next pass | `cleanupDeployment` | 1 old ReplicaSet, limit 10: nothing to delete | 0 | 5 (5) |

The controller makes nine writes to ReplicaSets, one create and eight updates, and each changes a size. So there are nine `ScalingReplicaSet` events: three for growth (2 to 3, 3 to 4, 4 to 5), five for shrinking, and one for the creation.

Two things become visible. Each available Pod releases exactly one step, so the rollout moves at the speed of the readiness probe. And cleanup happens one pass *after* completion, because `reconcileRollingReplicaSets` tests the status it read, not the one it is about to write.

**A variation:** one old Pod is unready at the start, so 4 are available. The bound in the first pass is again 1. Now `cleanupUnhealthyReplicas` takes the unready replica (5 to 4). `scaleDownOldReplicaSetsForRollingUpdate` then finds 4 available, which is not more than the floor of 4, and does nothing. The numbers are the same, but the cause and the function are different.

### Example 2: the conflict in the first pass

Look again at the two status writes in the first pass. `UpdateStatus` returns the new object, but `getNewReplicaSet` discards it. The local copy `d` keeps the old `resourceVersion`. The second write therefore fails with a conflict:

```mermaid
sequenceDiagram
    participant W as Worker
    participant A as API server
    W->>A: "POST ReplicaSet web-75859f6b97"
    A-->>W: "201 Created"
    W->>A: "PUT deployments/web/status (version 100)"
    A-->>W: "200, version is now 105"
    W->>A: "PUT ReplicaSet web-6c5d6d5d6d (5 to 4)"
    A-->>W: "200"
    W->>A: "PUT deployments/web/status (still version 100)"
    A-->>W: "409 Conflict"
    W->>W: "handleErr: AddRateLimited, retry in 5 ms"
```

This is derived from `getNewReplicaSet`, `syncRolloutStatus` and the generated client. (The version numbers are invented.) The error text is `Operation cannot be fulfilled on deployments.apps "web": the object has been modified; please apply your changes to the latest version and try again`. It is logged as "Error syncing deployment" at verbosity 2, so you see it only with `--v=2` or higher.

**It is harmless.** The conflict is optimistic locking at work, and the retry reads fresh data. The same happens when a pass updates the annotations of a reused ReplicaSet: `isScalingEvent` writes it, `rolloutRolling` starts from the same cached copy and writes it again, and the second write gets a 409. A log full of single conflicts at each rollout is normal. The same key failing many times in a row is not.

### Example 3: rollover

The rollout from Example 1 is at old = 4 (all available) and new = 3 (none available), because `1.5.0` crashes. You push `1.5.1`.

1. `FindNewReplicaSet` finds nothing. Both existing ReplicaSets are now old. The highest old revision is 2, so the next is 3.
2. `NewRSNewReplicas`: the total is 7, the ceiling is 7. The third ReplicaSet is created with **0** replicas. No `ScalingReplicaSet` event appears, because the code records it only for a start size above 0.
3. `reconcileOldReplicaSets` in the same pass: bound = 7 - 4 - 0 = 3. `cleanupUnhealthyReplicas` starts with the oldest ReplicaSet, which has no unavailable replicas, and skips it. It then takes all three replicas of `1.5.0`.
4. The next pass: total 4, so the third ReplicaSet grows by min(7 - 4, 5 - 0) = 3.

The broken version is gone after one pass, and the healthy one never lost a Pod.

### Example 4: proportional scaling with a remainder

A Deployment has 10 replicas with `maxSurge: 25%`, so 10 + 3 = 13 at most. It was paused in the middle of a second update, and three ReplicaSets are active: v1 with 5, v2 with 5 and v3 with 3. All carry `max-replicas: 13`. Somebody scales it to 15.

1. `syncDeployment` takes the paused branch: `sync`, then `scale`. More than one is active, and v3 is not saturated.
2. Surge for 15 is ceil(3.75) = 4, so `allowedSize` is 19 and `deploymentReplicasToAdd` is 19 - 13 = 6.
3. Growing, so equal sizes are sorted newer first: v2, v1, v3.

| ReplicaSet | `size x 19 / 13` | Rounded | Share |
|---|---|---|---|
| v2 | 7.31 | 7 | +2 |
| v1 | 7.31 | 7 | +2 |
| v3 | 4.38 | 4 | +1 |

4. The shares add up to 5. The remaining 1 goes to the first in the list, v2.

The result is v2 = 8, v1 = 7, v3 = 4, in total 19. All three now have `desired-replicas: 15` and `max-replicas: 19`, so the next pass sees no scaling event.

### Example 5: a release diff that explains a bug

Compare v1.37.0 with v1.38.0 for `pkg/controller/deployment`, without tests: 329 added and 52 removed lines. Sorted into the three groups:

1. **Behind a gate:** `deployment_scheduling_manager.go` and the calls into it. This is most of the added code. The gate is `WorkloadWithDeployment`, alpha and off (KEP-6276).
2. **Plumbing:** `AddEventHandlerWithOptions` with a logger, and `math.Round` instead of a helper package.
3. **No gate:** two lines in `reconcileOldReplicaSets`, and a new function.

```diff
 	oldRSs, cleanupCount, err := dc.cleanupUnhealthyReplicas(ctx, oldRSs, deployment, maxScaledDown)
 	if err != nil {
-		return false, nil
+		return false, err
 	}
```

In v1.37.0, a failed scale-down was swallowed. The pass counted as successful, the key was forgotten, and the rollout waited for the next event. The changelog has the matching line: "The Deployment controller now retries when scaling down an old ReplicaSet fails during a rolling update, instead of treating that failure as success" (pull request 142650).

But now the error reaches `rolloutRolling`, and in v1.37.0 that function returned on an error *before* updating the status. With only the first fix, a scale-down that keeps failing would never reach the deadline check. This explains the second changelog line, "deployment rollouts fail to report timeouts after old ReplicaSet scale-down errors" (142902), and the function `syncRolloutStatusAfter`. (That the second change repairs a consequence of the first is my reading of the two diffs.)

The lesson for readers is general. In a controller, look at every `return nil` after an error and at every return that skips the status update. Many controller bugs are one of these two.

### Example 6: the deadline timer

The last progress of a rollout is recorded at 12:00:00, and `progressDeadlineSeconds` is 600.

1. The status write triggers a pass at 12:00:02 (assumed). Nothing changed, so `requeueStuckDeployment` runs: `after` = 600 - 2 = 598 s. The key is added with a delay of 599 s.
2. At 12:10:01 the pass starts. `DeploymentTimedOut` tests 12:00:00 + 600 s < now, which is true. Without the extra second the two times could be equal, and the test would fail.
3. The condition becomes `False` with `ProgressDeadlineExceeded`. The write triggers another pass, and `requeueStuckDeployment` sets no new timer.

## Good practice

**Documented:**

- To change an API type, edit `types.go` in `staging/` in the main repository, then regenerate (Contributing to the Upstream Kubernetes Code page). The published repositories do not take direct contributions (`staging/README.md`).
- Do not edit the `deployment.kubernetes.io/*` annotations by hand (Well-Known Labels, Annotations and Taints page). The code above shows why: they are the controller's memory.

**Rules of thumb**, with the reason and a way to test:

- **Check out the exact tag your cluster runs.** The default branch moves on every day. Test: compare `kubectl version` with `git describe --tags`.
- **Read the sync function first, then the helpers.** It lists the cases in order of priority. Test yourself: can you name every early return?
- **Mark every write.** For each `Create`, `Update`, `Patch` and `Delete` ask what happens if it fails, and what happens if it succeeds and the process dies right after.
- **Ask where the memory is.** A level-triggered controller must store what it needs to remember in an object: here in annotations, in `collisionCount` and in condition timestamps. Finding these fields explains half of the design.
- **Trust in this order: code, tests, comments, names.** Comments age. The table under Debugging has four examples from this one package.
- **Do not depend on what you find.** Only documented and conformance-tested behaviour is a contract. Internal details change between minor versions without notice.

## Failure modes

| Symptom | Cause in the code | Fix |
|---|---|---|
| Template changed, but no new ReplicaSet appears. The Deployment is not paused, and `observedGeneration` is current | The `desired-replicas` annotation of the only active ReplicaSet was edited and differs from `spec.replicas`, while its size is right. `isScalingEvent` stays true, `scale` sees the right size and returns without repairing the annotation, and `sync` never creates a ReplicaSet (derived; the tests were not searched systematically for this case) | Scale the Deployment to another size and back, which rewrites the annotation, or restore the value |
| A rollback hangs, `ReplicaFailure` is set, but `ProgressDeadlineExceeded` never comes | See the warning below | Alert on `ReplicaFailure` and on the counters too |
| A Deployment stands still after minutes of API errors | The key was dropped after 15 retries | Fix the cause, then touch the object, for example with an annotation |
| `status.collisionCount` grows | Something changes the template or owner of ReplicaSets, or creates objects with their names. Real 32-bit collisions are rare | Find the writer in `managedFields` or the audit log |
| During a rollover, fewer available Pods than the floor for a moment | The status of an old ReplicaSet was one step behind, in the special case described below | None needed, it recovers. Plan with a small margin |
| `Recreate` rollout does not continue | `oldPodsRunning` sees a Pod that is not in a terminal phase | Find the Pod. Often its node is unreachable |

> [!warning] A rollback to an existing ReplicaSet can miss its deadline
> Creating a ReplicaSet writes the condition `NewReplicaSetCreated`. *Reusing* one writes no condition, so `Progressing` still says `NewReplicaSetAvailable` from the last completed rollout. `DeploymentTimedOut` returns false for that reason, whatever the age. Normally the first Pod or the first scale-down counts as progress and replaces the reason. But take 3 replicas with the defaults (`maxUnavailable` = 0) and a full quota: no new Pod can be created, no old one may go, and nothing ever progresses. `Progressing` stays `True`, and `kubectl rollout status` keeps waiting. In this state `requeueStuckDeployment` also finds the time already past, and puts the key back again and again, limited only by the queue's rate limiter. Derived from `getNewReplicaSet`, `syncRolloutStatus`, `DeploymentTimedOut` and `requeueStuckDeployment`. I found no test for the whole situation. Give `kubectl rollout status` a `--timeout`.

**The status race.** `scaleDownOldReplicaSetsForRollingUpdate` sums `status.availableReplicas`, and it has no check of a ReplicaSet's `observedGeneration`. A status that lags behind a scale-down could therefore make it count too many available replicas. In the simple case the first step prevents that. Suppose that an old ReplicaSet was just scaled from 5 to 4, but its status still says 5, and at that moment a new Pod becomes available (new: 3, one available). The bound is 7 - 4 - 2 = 1. `cleanupUnhealthyReplicas` computes min(1, 4 - 5) = -1 for that ReplicaSet, which would be a change from 4 to 5, and returns the error `when cleaning up unhealthy replicas, got invalid request to scale down ...`. The pass ends, and the key is retried until the status is current. The second step can see the stale count only if the first step stops before it reaches the lagging ReplicaSet. That needs an older ReplicaSet whose unavailable replicas use up the whole bound, so it can happen only in a rollover. It then removes one healthy replica too many for a moment. The window is the time that the ReplicaSet controller needs to update the status, normally very short. Derived from `reconcileOldReplicaSets` and `cleanupUnhealthyReplicas`; the tests were not searched systematically for this case, and no `StaleControllerConsistency*` gate covers the Deployment controller in v1.38.

## Debugging

### Watching the controller

```text
kubectl -n shop get rs -l app=web -o yaml        # annotations: desired-replicas, max-replicas, revision
kubectl -n shop get deployment web -o yaml       # generation, observedGeneration, collisionCount, conditions
kubectl -n kube-system logs <kube-controller-manager pod of the leader>
```

What the log verbosity (`--v`) of kube-controller-manager adds:

| Level | Lines from this controller |
|---|---|
| 0 | "Starting controller", and errors after the last retry |
| 2 | "Error syncing deployment", "Dropping deployment out of the queue", "Found a hash collision for deployment - bumping collisionCount to resolve it" |
| 3 | Its events, also written as log lines |
| 4 | "Started syncing deployment" and "Finished syncing deployment" with the duration, handler lines, counts of scaled-down replicas, "Queueing up deployment for a progress check" |

The metrics of the queue carry the label `name="deployment"`, the name from the constructor. Which metrics exist is in [[01 - Controllers, Informers and the Reconciliation Loop]].

### From symptom to line, in order

1. Which object *should* have changed, and which one did? This tells you the component.
2. Read `managedFields` of the changed object: which client wrote last?
3. Search for the event text or the condition reason.
4. Go up to the sync function, and list the early returns above the line you found.
5. Compare each early return with the object. One of them explains what you see.

### Where comments and code differ

These are comments in v1.38.0 that no longer describe the code beside them. They cost nothing except the reader's time:

| Comment | Code |
|---|---|
| `deletePod` "will enqueue a Recreate Deployment once all of its pods have stopped running" | It enqueues on every deleted Pod. The sync checks whether any are left |
| `syncStatusOnly` "doesn't take any mutating actions" | Through `getNewReplicaSet` it can update annotations and `minReadySeconds` of the new ReplicaSet |
| `getDeploymentsForReplicaSet`: "for now we just return the older one" | It returns all matching Deployments |
| `getNewReplicaSet`: "the pod-template-hash will be added to adopted RSes and pods" | The label is only added on creation |

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Progress deadline | The Deployment page: once the deadline is exceeded, the `Progressing` condition is updated with the reason | Not when a rollout reuses an existing ReplicaSet and nothing progresses at all (`util/deployment_util.go`, `DeploymentTimedOut`) | Do not rely on this condition alone after a rollback |
| Annotation `max-replicas` | The well-known annotations page: the maximum number of replicas that *this ReplicaSet* may have, used to implement `maxSurge` | The value is `spec.replicas` plus surge of the whole Deployment, and it is only read to compute shares when scaling (`getReplicaSetFraction`). The surge limit is computed fresh from `spec` | It is not a limit. Reading it as one gives wrong conclusions |
| Annotation `revision` | Same page: used on ReplicaSet | It is also copied to the Deployment (`SetDeploymentRevision`) | You can read the current revision from either |
| `pod-template-hash` | The Deployment page: added to every ReplicaSet that is created or adopted | Only on creation (`getNewReplicaSet`) | An adopted ReplicaSet can lack the label |
| History cleanup | The Deployment page: starts after the Deployment is complete | Also runs while paused (`sync`) | A pause does not protect old revisions |
| Rollback event | The Deployment page: a `DeploymentRollback` event is generated | Only for the deprecated annotation (`rollback.go`). `kubectl rollout undo` patches the template itself | Do not alert on this event |
| Scaling event text | Examples on the Deployment page: `Scaled up replica set X to 3` | `Scaled up replica set X from 0 to 3` (`sync.go`) | Search for the constant part only |

## Checklist

Use this for any controller:

- [ ] I have the tag that my cluster runs.
- [ ] I found the descriptor and constructor in `cmd/`, and I know the number of workers and the permissions.
- [ ] I listed every event handler and the key it enqueues.
- [ ] I know what is *not* watched, and how that information arrives instead.
- [ ] I can list the early returns of the sync function in order.
- [ ] I marked each read as cached or live, and each write with its error handling.
- [ ] I know where the controller keeps its memory: annotations, status, timers.
- [ ] I know when it runs again if nothing happens.
- [ ] I found the unit test table for the arithmetic and an integration test for the behaviour.
- [ ] I read the KEP or the pull request for anything that looks odd.
- [ ] I compared the code with the documentation, and I rely only on what is documented.

## Try it yourself

These need only a clone of the repository, except the last one.

1. **Repeat the walk with another controller.** Goal: use the checklist without help. Take the ReplicaSet controller in `pkg/controller/replicaset`. Find what it watches that the Deployment controller does not, and why it needs expectations while the Deployment controller does not.
2. **Trace a field.** Goal: go from YAML to the reader. Follow `minReadySeconds` of a Deployment to the place where a Pod is judged available. Observe how many components pass the value on.
3. **Predict, then check.** Goal: use the unit tests as an oracle. Cover the expected values in the table of `TestResolveFenceposts` or `TestNewRSNewReplicas`, work them out by hand, then compare.
4. **Watch the passes.** Goal: connect log lines with functions. This needs a throwaway cluster that you can afford to break, with kube-controller-manager at `--v=4`. Start a rollout, and match every log line of the Deployment controller to a function in this file. Look for the conflict of Example 2.

## Sources

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/controller/deployment/`: all files named above, with their tests. For Example 5 also at tag v1.37.0
- `pkg/controller/controller_ref_manager.go`, `pkg/controller/controller_utils.go`
- `cmd/kube-controller-manager/app/`: `controllermanager.go`, `controller_descriptor.go`, `apps.go`, `options/options.go`, `options/deploymentcontroller.go`. `cmd/kube-controller-manager/names/controller_names.go`
- `cmd/kube-apiserver/app/server.go`, `cmd/kube-scheduler/app/server.go`, `cmd/kubelet/app/server.go`, `cmd/kube-proxy/app/`
- `cmd/kubeadm/app/phases/controlplane/manifests.go` (service account credentials)
- `staging/README.md`, `staging/publishing/rules.yaml`, `staging/src/k8s.io/client-go/README.md`, `go.mod`, `go.work`, `.gitattributes`, `Makefile`, `hack/update-codegen.sh`
- `staging/src/k8s.io/api/apps/v1/`, `pkg/apis/apps/`, `pkg/registry/apps/`, `pkg/api/deployment/util.go`, `pkg/printers/internalversion/printers.go`
- `staging/src/k8s.io/apiserver/pkg/registry/rest/update.go` (generation), `staging/src/k8s.io/client-go/gentype/type.go` (what `UpdateStatus` returns), `staging/src/k8s.io/apimachinery/pkg/util/rand/rand.go`
- `plugin/pkg/auth/authorizer/rbac/bootstrappolicy/controller_policy.go`
- `pkg/features/kube_features.go`, `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`
- `test/integration/deployment/`, `test/e2e/apps/deployment.go`
- `CHANGELOG/CHANGELOG-1.38.md` (pull requests 142650 and 142902)

Kubernetes documentation (kubernetes.io, source of 2026-12-27):

- Deployments: `/docs/concepts/workloads/controllers/deployment/`
- Well-Known Labels, Annotations and Taints: `/docs/reference/labels-annotations-taints/`
- kube-controller-manager: `/docs/reference/command-line-tools-reference/kube-controller-manager/`
- Contributing to the Upstream Kubernetes Code: `/docs/contribute/generate-ref-docs/contribute-upstream/`

Kubernetes Enhancement Proposals (the GitHub repository `kubernetes/enhancements`):

- KEP-3973: Consider Terminating Pods in Deployments
- KEP-6276: Integrate Workload APIs with Deployment Controller

## Self-check questions

1. You need to fix a bug in `k8s.io/client-go`. In which repository and directory do you make the change, and why?
2. How does the Deployment controller learn that a new Pod has become available, although it has no handler for Pod updates?
3. Why does `getReplicaSetsForDeployment` list all ReplicaSets of the namespace and not only those that match the selector?
4. A Deployment has 10 replicas, `maxSurge: 3` and `maxUnavailable: 2`. The old ReplicaSet has 8 replicas, all available, and the new one has 5, of which 2 are available. What does the next pass do?
5. How does the controller know that `spec.replicas` was changed, when the queue holds only a key?
6. Who wakes the controller when a rollout is stuck and no events arrive?
7. A search for the text of an event finds nothing. What do you try next?
8. Why can a status update change the revision annotation of a Deployment, and why does that not cause an endless loop of new generations?

> [!success]- Answers
> 1. In `kubernetes/kubernetes`, under `staging/src/k8s.io/client-go`. That is the only authoritative copy. The published repository is overwritten by a bot.
> 2. The ReplicaSet controller updates `status.availableReplicas` of the ReplicaSet. That update reaches `updateReplicaSet`, which enqueues the owner.
> 3. It must also find ReplicaSets that it owns but that no longer match, in order to release them.
> 4. The total is 13, which is the ceiling, so nothing grows. The bound is 13 - 8 - 3 = 2. There are no unhealthy old replicas, and 10 are available, 2 above the floor. The old ReplicaSet goes from 8 to 6.
> 5. Each active ReplicaSet has the annotation `desired-replicas` with the value of the last time the controller acted. `isScalingEvent` compares it with `spec.replicas`.
> 6. The controller itself. If a pass finds an unchanged status, `requeueStuckDeployment` adds the key again for one second after the deadline.
> 7. A shorter constant part of the text, because pieces may be variables. Then the event reason, first as a string and then as the name of a constant.
> 8. The status strategy resets only `spec` and labels, not annotations. The API server keeps the old generation on a status write, so the controller does not see a new generation. It gets one more update event, finds nothing to change, and stops.

**Next:** [[Kubernetes/07 Internals/04 Nodes/_landing]]
