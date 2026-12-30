#kubernetes #internals

# Kubelet Pod Startup and Shutdown - From Spec to Processes

> [!abstract] What you will learn
> - Every step of `Kubelet.SyncPod` in source order, what can fail in it, and what the Pod's status shows then.
> - The admission handlers on the node, in their real order, and the exact rejection reasons.
> - How `computePodActions` decides to keep, kill, start or resize a container, or to replace the whole sandbox.
> - The exact CRI calls of a pod start, with the configuration structures that carry the pod spec to the runtime.
> - How probes, init containers, sidecars, ephemeral containers and static pods fit into the same loop.
> - The termination path, from `deletionTimestamp` to the last API delete, with its timers.
> - What the pod startup SLI counts, what it leaves out, and where to measure each stage of a slow start.

## Summary

The kubelet starts a pod by running one function again and again. `Kubelet.SyncPod` looks at the desired state (the Pod) and at the observed state (what the container runtime reports), does what can be done now, and returns. It does not wait for an init container to end or for a probe to pass. When something changes, it is called again. A normal start of a pod with an init container and a sidecar therefore takes about six calls.

The work is split between two functions with the same name:

| Function | Where | Its job |
|---|---|---|
| `Kubelet.SyncPod` | `pkg/kubelet/kubelet.go` | Everything around the containers: status, cgroup, mirror pod, directories, volumes, pull secrets, probe workers |
| `kubeGenericRuntimeManager.SyncPod` | `pkg/kubelet/kuberuntime/kuberuntime_manager.go` | The containers: compute the difference, then call the runtime |

Shutdown is a one-way street with two more functions. `SyncTerminatingPod` stops every container. `SyncTerminatedPod` waits for the volumes, removes the cgroup and gives the final word to the status manager, which deletes the Pod object from the API.

This file starts where a pod worker calls `SyncPod`. The worker, its state machine and the event sources are in [[01 - The Kubelet - Architecture and the Sync Loop]]. What users see of the same process is in [[02 - Pod Lifecycle, Probes and Termination]] and [[03 - Init Containers, Sidecars and Multi-Container Patterns]]. The runtime's side of each call is in [[04 - Container Runtimes - CRI, containerd and runc]].

It describes Kubernetes v1.38.0 on Linux. Unless a claim names a documentation page, it is derived from the source paths given beside it. Feature stages come from `pkg/features/kube_features.go`.

### Terms used here

| Term | Meaning |
|---|---|
| CRI | Container Runtime Interface, the gRPC API between the kubelet and the container runtime |
| Sandbox | The shared environment of a pod. On Linux mainly its Linux network namespace |
| PLEG | Pod Lifecycle Event Generator, the kubelet part that lists the runtime's containers and turns differences into events |
| Pod worker | One goroutine per pod. It calls the sync functions, never two at once for the same pod |
| Allocated | The part of the pod spec that the kubelet has admitted and saved on disk |
| Actuated | The resource settings that the runtime has accepted from the kubelet |
| SLI, SLO | Service level indicator (what is measured) and objective (the target for it) |

## Why a function that is called again and again

The comment above `SyncPod` calls it "reentrant and expected to converge a pod towards the desired state of the spec". Three things follow from this design:

- **A crash costs nothing.** The kubelet keeps no "step 4 of 9" record. After a restart it asks the runtime what exists and continues from there.
- **One slow pod does not stop the others.** Each pod has its own worker, and a function that returns quickly leaves its worker free to see a deletion.
- **Every action needs an observation first.** The kubelet starts the second init container because the runtime *reports* that the first one exited, not because it remembers starting it.

The price is delay between steps. Something has to notice each change and trigger the next call:

| What wakes the pod | Delay |
|---|---|
| A successful `SyncPod` that did something asks the PLEG for a relist of this one pod (`RequestPodRelist`). Feature gate `PLEGOnDemandRelist`, stable since 1.37 | Close to immediate |
| Any other container change, such as an init container that exits by itself | Up to the relist period of 1 second, plus the time of the relist |
| A probe result changes | Immediate, through a channel |
| `SyncPod` returned an error | 10 to 15 seconds, or the crash backoff if the error carries one |
| The error is `network is not ready` | 1 to 1.5 seconds |
| Nothing happened | A full resync 60 to 90 seconds after the last one (`syncFrequency`, default 1 minute, plus up to 50% jitter) |

The delays are in `completeWork` in `pkg/kubelet/pod_workers.go` and in the constants of `kubelet.go`. A work queue is checked once per second, so a retry can come up to a second later still.

While `SyncPod` runs, the PLEG holds back its observations of that pod (`SuspendRelist`), and catches up afterwards. Otherwise it could cache a half-finished picture, and the next call would act on it.

## Before the first SyncPod: admission on the node

The scheduler has chosen the node, but the kubelet decides for itself. `HandlePodAdditions` in `kubelet.go` first sorts the new pods: pods that already have an allocation on disk come first, then by creation time. After a kubelet restart, a new pod therefore cannot take the place of one that was already running. For each pod it calls `allocationManager.AddPod` (`pkg/kubelet/allocation/allocation_manager.go`), which holds one lock, so pods are admitted strictly one after the other.

`canAdmitPod` walks a list of handlers. For a new pod it stops at the first rejection. The order is set in `NewMainKubelet`:

| # | Handler | Checks | Reasons it can give |
|---|---|---|---|
| 1 | `podResizesAdmitHandler` | Only updates. A new pod passes | None for a new pod |
| 2 | Eviction manager | The node has a pressure condition. Critical pods pass, and under memory pressure alone so do all pods that are not BestEffort | `Evicted` |
| 3 | Sysctl allowlist | Unsafe sysctls that the node does not allow | `SysctlForbidden` |
| 4 | Topology Manager | **Allocates** devices, CPUs and memory | `TopologyAffinityError`, `SMTAlignmentError`, `OutOfcpu`, `OutOfmemory`, `EmptyPodSharedPoolError`, `UnexpectedAdmissionError` |
| 5 | `predicateAdmitHandler` | Operating system, supplemental groups policy, then resource fit, node affinity, node name, host ports, `NoExecute` taints | `InvalidNodeInfo`, `PodOSSelectorNodeLabelDoesNotMatch`, `PodOSNotSupported`, `SupplementalGroupsPolicyNotSupported`, `OutOfcpu`, `OutOfmemory`, `OutOfephemeral-storage`, `OutOfpods`, `OutOf<resource>`, `NodeAffinity`, `NodeName`, `NodePorts`, `TaintToleration`, `UnexpectedAdmissionError`, `UnknownReason`, `UnexpectedPredicateFailureType` |
| 6 | AppArmor | The requested profile can be enforced. Only for pods in phase `Pending` | `AppArmor` |
| 7 | Pod features | Pod-level resources and per-pod PID limits are supported here | `PodLevelResourcesNotSupported`, `PerPodPIDLimitNotSupported` |
| 8 | OCI security profiles | Only with the gate `SecurityProfileOCI` (alpha, off) | `SecurityProfileOCIUnsupported` |
| 9 | Declared features | The node has the features that the pod needs (`NodeDeclaredFeatures`, stable since 1.37) | `PodFeatureUnsupported` |
| 10 | Node shutdown manager | The node is not shutting down | `NodeShutdown` |

A rejected pod gets phase `Failed`, the reason above, a message that begins with `Pod was rejected: ` and a warning event with the same reason (`rejectPod`). The kubelet never tries it again. If a controller owns the Pod, it creates a new one, and the scheduler may well choose the same node. The counter `kubelet_admission_rejections_total` counts these by reason, with unlisted reasons grouped as `Other`.

One more rejection comes later, during the volume wait: `VolumeAttachmentLimitExceeded` (see below).

### Allocation comes before the fit check

Handler 4 hands out exclusive resources before handler 5 asks whether the requests fit at all. Within handler 4 the order is that in which the three managers register with the Topology Manager in `pkg/kubelet/cm/container_manager_linux.go`: **device manager, then CPU manager, then memory manager**. With the policy `none` or the scope `container`, the loop runs container by container, init containers first, and calls all three managers for each (`allocateAlignedResources` in `pkg/kubelet/cm/topologymanager/scope.go`).

Two consequences:

- `OutOfcpu` has two possible sources. A message that begins with `not enough cpus available to satisfy request` comes from the CPU manager: there are too few free exclusive CPUs. `Node didn't have enough resource: cpu` comes from the fit check: the sum of the requests is too high.
- A pod can be given CPUs in step 4 and be rejected in step 5. The comment in `pkg/kubelet/lifecycle/interfaces.go` says what happens then: the handler releases the assignment as it does for any pod that is no longer active.

The managers and their policies are explained in [[07 - Node Resource Managers - CPU, Memory and Topology]].

### A critical pod may push others out

If the only problem is a lack of resources and the pod is critical (a static pod, or a priority of 2000000000 or more), handler 5 calls `CriticalPodAdmissionHandler` (`pkg/kubelet/preemption/preemption.go`). It kills enough other pods, waits until each one is dead, and then admits the critical one. The victims become `Failed` with reason `Preempting` and message `Preempted in order to admit critical pod`. This happens inside the kubelet's main loop, so the loop waits for the victims too. It is separate from the scheduler's preemption ([[04 - Priority and Preemption]]).

### What is saved

An admitted pod's spec is written to the checkpoint `allocated_pods_state`. From now on the pod workers get the *allocated* pod, not the one from the API. Some fields pass through at once: `activeDeadlineSeconds`, `tolerations`, `terminationGracePeriodSeconds`, ephemeral containers and, with default gates, container images. A change of CPU or memory waits until it is admitted (`copyPassthroughFields`). This is the basis of in-place resize, which is described below.

## Kubelet.SyncPod step by step

```mermaid
flowchart TD
  A["Generate API status"] --> B{"Phase terminal?"}
  B -- "yes" --> Z["Return terminal"]
  B -- "no" --> C["Hand status to the status manager"]
  C --> D{"Network ready?"}
  D -- "no" --> E1["Error, retry in 1 to 1.5 s"]
  D -- "yes" --> F["Register Secrets and ConfigMaps"]
  F --> G["Pod cgroup"]
  G --> H["Mirror pod, directories"]
  H --> I["Wait for volumes, at most 2m3s"]
  I --> J["Pull secrets, probe workers"]
  J --> K["Runtime SyncPod: 9 steps"]
  K --> L["Store errors, request relist"]
```

The table follows the source. "Status" means what a user sees while the step is failing.

| # | Step | What can fail | What the status shows |
|---|---|---|---|
| 1 | Record `kubelet_pod_worker_start_duration_seconds`, on the first call only | Nothing | Unchanged |
| 2 | Compare the allocated and actuated resources, set or clear the condition `PodResizeInProgress` | Nothing | Events `ResizeStarted`, `ResizeCompleted` |
| 3 | `generateAPIPodStatus`: build the full `PodStatus` from the runtime's report, probe results and earlier status | Nothing | This is where phase, conditions and container states come from |
| 4 | If the phase is `Succeeded` or `Failed`, store the status and return `isTerminal` | Nothing | The worker moves on to `SyncTerminatingPod` |
| 5 | `statusManager.SetPodStatus`. A separate goroutine sends the PATCH | A failed PATCH is retried by the status manager, not here | Phase `Pending`, containers waiting with `ContainerCreating`, or `PodInitializing` if the pod has init containers |
| 6 | Runtime network check. Skipped for `hostNetwork` pods | The runtime reports that the network is not ready | Event `NetworkNotReady`, `network is not ready: ...`. Phase stays `Pending` |
| 7 | Register the pod with the Secret and ConfigMap managers | Nothing | Unchanged |
| 8 | Create the pod cgroup | The cgroup cannot be created | Event `FailedCreatePodContainer`, `unable to ensure pod container exists: ...` |
| 9 | Static pods: `tryReconcileMirrorPods` | Errors are only logged | No mirror pod in the API. The containers still start |
| 10 | `makePodDataDirs`: the pod's directory, with `volumes` and `plugins` in it | Disk full or read-only | Event `Failed`, `error making pod data directories: ...` |
| 11 | `volumeManager.WaitForAttachAndMount` | A mount fails or takes too long | `PodReadyToStartContainers: False`. See the next section |
| 12 | `getPullSecretsForPod` | A Secret is missing | No error here. Only if a pull then fails: event `FailedToRetrieveImagePullSecret` |
| 13 | `probeManager.SyncPod`: create the missing probe workers | Nothing | Unchanged |
| 14 | `containerRuntime.SyncPod` | Sandbox, image, create, start | Later sections |
| 15 | `reasonCache.Update`: remember each container's last error | Nothing | The next call of step 3 shows it as the waiting reason |

> [!info] Why an error appears one call late
> The status is generated in step 3, before the containers are touched in step 14. An error from step 14 is kept in the `reasonCache` and becomes visible at the next call. If the first pull of an image fails, the new sandbox causes a container event, so the next call comes within about a second, while the image is already in its 10-second backoff. This is why `ErrImagePull` often turns into `ImagePullBackOff` within a moment (derived from `kubelet.go`, `image_manager.go` and `pleg/generic.go`).

If the pod is deleted during any of this, the worker cancels the context. Step 14 then returns early, and the interruption is neither stored in the `reasonCache` nor reported as a failure.

### The pod cgroup

A cgroup (control group) is the kernel object that limits and accounts CPU, memory and processes. Step 8 creates the one for the pod. The container cgroups below it are made later by the runtime.

1. If the cgroup is missing but a container of this pod is running, the kubelet kills the whole pod first. The containers are living in a different place in the hierarchy and cannot be moved safely.
2. `UpdateQOSCgroups` refreshes the parent cgroups of the QoS (quality of service) classes.
3. `podContainerManagerImpl.EnsureExists` (`pkg/kubelet/cm/pod_container_manager_linux.go`) computes CPU weight, CPU quota, memory limit and PID limit with `ResourceConfigForPod`, and creates the cgroup under the parent for the pod's QoS class.

The values are applied only when the cgroup is created. Later changes go through the resize path. The hierarchy, the formulas and the drivers are in [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]].

### The volume wait

`SyncPod` does not mount anything. The volume manager has its own loops, each with a 100 ms period: one adds the volumes of every pod that has a worker to a desired state, the other attaches, mounts and unmounts until the observed state matches. Mounting starts as soon as the pod has a worker, in parallel with steps 1 to 10.

`WaitForAttachAndMount` (`pkg/kubelet/volumemanager/volume_manager.go`) only checks every 300 ms whether all volumes of the pod are mounted. It gives up after `podAttachAndMountTimeout`, 2 minutes and 3 seconds. The comment explains both numbers: about 2 minutes, so that the worker is free again to see a deletion, and 3 more seconds so that this timeout can be recognised in a log.

Three outcomes besides success:

- **A volume cannot be processed at all**, for example because its claim is not bound. The error is returned at once, with the event `FailedMount` and the text `Unable to attach or mount volumes: ...`.
- **The timeout ends.** The error is logged and the pod is retried, but `SyncPod` emits **no event**. It skips the event for an error that `wait.Interrupted` recognises, and a deadline is one of those. What you see instead are the `FailedMount` events of the single mount operations, such as `MountVolume.SetUp failed for volume ...`, or no event at all if an operation simply hangs, or if the kubelet is still waiting for the attach-detach controller to attach the volume. That check records no event on purpose (`GenerateVerifyControllerAttachedVolumeFunc` in `pkg/volume/util/operationexecutor/operation_generator.go`).
- **The driver reports that no attachment slot is left.** The pod is rejected with `VolumeAttachmentLimitExceeded` and becomes `Failed`, so that a controller can replace it (`MutableCSINodeAllocatableCount`, stable since 1.36).

[[01 - Volumes and Ephemeral Storage]] and [[03 - CSI and How Storage Drivers Work]] cover the mount operations.

## The runtime manager's SyncPod: nine steps

The comment above `kubeGenericRuntimeManager.SyncPod` lists its steps, and the code follows them:

1. Compute sandbox and container changes (`computePodActions`).
2. Kill the pod sandbox if necessary.
3. Kill any containers that should not be running.
4. Create the sandbox if necessary.
5. Invoke `OnPodSandboxReady`, so that the kubelet updates the pod status.
6. Resize the pod and its running containers.
7. Start ephemeral containers.
8. Start init containers.
9. Start normal containers.

Step 1 decides, and all other steps only carry out the decision. The decision is a `podActions` structure, logged at verbosity 3 with the text `computePodActions got for pod`. It is the best single log line for the question "why did the kubelet do that?".

### Step 1a: does the pod need a new sandbox?

`PodSandboxChanged` (`pkg/kubelet/kuberuntime/util/util.go`) says yes in five cases. The third column is the message of the condition `PodReadyToStartContainers: False`, whose reason is `PodSandboxNotReady`.

| Case | Typical cause | Message in the condition |
|---|---|---|
| No sandbox exists | New pod, or the runtime lost its state | `no pod sandbox exists` |
| More than one sandbox is ready | An earlier attempt was not cleaned up | `multiple pod sandboxes are ready and need to be reconciled` |
| The newest sandbox is not ready | Node reboot, the sandbox process died | `pod sandbox is not ready` |
| The network mode differs from the spec | Not possible through a normal update of a Pod | `network namespace mode changed and sandbox needs to be recreated` |
| The sandbox has no IP address, and the pod is not on the host network | The network plugin returned no address | `pod sandbox has no IP address` |

If the answer is yes, both `KillPod` and `CreateSandbox` are set. If there was a sandbox before (except in the network mode case, where the function returns no old ID), the event `SandboxChanged` says `Pod sandbox changed, it will be killed and re-created.` All containers die with the old sandbox, because they live in its Linux namespaces.

There are two exceptions, in which the pod is only killed and gets **no** new sandbox:

- `restartPolicy` is `Never`, this is not the first attempt, and at least one container was created before.
- Every regular container has already succeeded and must not run again (`OnFailure`), and the pod was initialized.

With a new sandbox, the pod starts from the beginning: if there are init containers, the only thing to start is number 0. This is why init containers run again after a node reboot.

### Step 1b: init containers and sidecars

`computeInitContainerActions` (`kuberuntime_container.go`) walks the init containers **from the last to the first**. The comment gives the reason: completed init containers may have been removed from the runtime, so the kubelet should depend on as few of them as possible. The last one that has any status tells how far the pod got.

| State of the container | Ordinary init container | Sidecar (`restartPolicy: Always`) |
|---|---|---|
| No status, a later one has a status | Nothing, it was done before | Start it again |
| `Created` but never started | Start again, the runtime probably failed | The same |
| Running | Wait. Resize if requested | If it has a startup probe that has not succeeded, wait. Otherwise it counts as started, and the next one may start |
| Running, startup or liveness probe failed | Not possible, it has no probes | Kill and start: `Init container ... failed startup probe`, `... failed liveness probe` |
| Running, image changed | Not checked | Kill and start: `Init container ... definition changed` |
| Exited with 0 | Start the next one | Start it again |
| Exited with an error, or `OOMKilled` | Start it again if the restart policy allows, otherwise set `KillPod` | Start it again |
| Unknown | Kill, then start, if the policy allows | Kill, then start |

As soon as one *regular* container exists in the current sandbox, the pod counts as initialized. After that, ordinary init containers are never looked at again, and only sidecars are kept alive.

A sidecar has to be *started*, not ready, before the next container begins. The readiness probe plays no part here.

### Step 1c: regular containers

`computePodActions` returns early if initialization is not finished. Otherwise it goes through `spec.containers`:

| Observed | Decision | Kill message |
|---|---|---|
| No container yet | Start | |
| Exited | Start, if `ShouldContainerBeRestarted` agrees: the pod is not being deleted, and the restart policy or a container restart rule allows it | |
| Unknown | Kill first, then start, so that two copies never run | `Container is in "unknown" state, try killing it before restart` |
| Running, the hash of `name` and `image` changed | Kill and start, whatever the restart policy says | `Container web definition changed, will be restarted` |
| Running, liveness result is `Failure` | Kill. Start again unless the policy is `Never` | `Container web failed liveness probe, will be restarted` |
| Running, startup result is `Failure` | The same | `Container web failed startup probe, will be restarted` |
| Running, a resize needs a restart (`resizePolicy: RestartContainer`) | Kill and start | `Container web resize requires restart` |
| Running, a resize needs no restart | Keep, add to `ContainersToUpdate` | |
| Running, nothing special | Keep | |

The order of these checks matters. A container whose image changed is not checked for its probes.

At the end comes a check on the whole pod. If no container is kept and none is to be started, `KillPod` is set and the list of init containers to start is emptied. The comment explains the second part: otherwise sidecars would keep a finished pod alive. This is how a Job's pod with a sidecar can end.

> [!info] Only two fields can restart a container
> `HashContainer` covers `name` and `image` and nothing else (`pkg/kubelet/container/helpers.go`). The image is the only one of the two that an update of a Pod can change. The hash is stored as an annotation on the runtime container, `io.kubernetes.container.hash`, so it survives a restart of the kubelet.

Two more branches exist. A container that ends with an exit code matching a `RestartAllContainers` rule (`RestartAllContainersOnContainerExits`, beta, on) makes the kubelet kill and remove all containers with a grace period of 0 and start again in the same sandbox. And with the gate `DynamicContainers` (alpha, off), containers that were removed from the spec are killed.

### Steps 2 and 3: kill first

If `KillPod` is set, `killPodWithSyncResult` stops all containers and all sandboxes of the pod with the pod's own grace period. If a new sandbox follows, the old init containers are removed from the runtime (`purgeInitContainers`). For a brand-new pod this step runs too, but it has nothing to do.

Otherwise the containers in `ContainersToKill` are stopped, all at the same time. The sync waits until they are gone. A container with a slow shutdown therefore blocks everything else in its pod, including the start of another container. If a kill fails, the function returns, and the next call tries again.

### Step 4: the sandbox

1. The counter `kubelet_started_pods_total` goes up.
2. `PrepareDynamicResources` asks the drivers of Dynamic Resource Allocation (DRA, the API for devices such as GPUs) to prepare the pod's claims. On failure: event `FailedPrepareDynamicResources`.
3. `createPodSandbox` builds a `PodSandboxConfig`, creates the log directory `/var/log/pods/<namespace>_<name>_<uid>`, looks up the runtime handler of the RuntimeClass, and calls **`RunPodSandbox`**. The runtime creates the Linux namespaces and calls the CNI (Container Network Interface) plugin inside this one call. On failure: event `FailedCreatePodSandBox`.
4. **`PodSandboxStatus`** returns the addresses. The kubelet keeps the first of each address family, with the node's own family first.

The call has twice the normal runtime timeout, so 4 minutes by default (`runtimeRequestTimeout` is 2 minutes).

> [!info] A failed DRA preparation waits longer than other errors
> When step 2 fails, the function returns without marking its result as failed. The pod worker therefore sees a success, and retries after the normal resync of 60 to 90 seconds instead of the 10 to 15 seconds after an error (derived from `kuberuntime_manager.go` and `completeWork` in `pod_workers.go`).

What the kubelet puts into `PodSandboxConfig` (`generatePodSandboxConfig` in `kuberuntime_sandbox.go`):

| CRI field | Comes from |
|---|---|
| `metadata` | Name, namespace, UID, and `attempt`, which counts the sandboxes of this pod |
| `hostname` | `spec.hostname` or the pod name. Empty for `hostNetwork` |
| `log_directory` | Path above |
| `dns_config` | Result of `dnsPolicy` and `dnsConfig` |
| `port_mappings` | `hostPort` entries of `spec.containers` only |
| `labels`, `annotations` | The pod's labels and annotations, plus name, namespace and UID as labels |
| `linux.cgroup_parent` | The pod cgroup from the kubelet |
| `linux.sysctls` | `securityContext.sysctls` over the node's default pod sysctls |
| `linux.security_context` | User, group, supplemental groups, SELinux options, Linux namespace modes. The seccomp profile of the sandbox itself is always the runtime default |
| `linux.resources`, `linux.overhead` | Sum of the pod's resources, and the RuntimeClass overhead. A hint for runtimes that must size a virtual machine |

How the runtime builds the network is in [[01 - The Network Model and CNI]].

### Step 5: the milestone

`OnPodSandboxReady` sets the condition `PodReadyToStartContainers: True` at once, in a goroutine, so that the sync is not delayed (stable since 1.37). At this moment volumes are mounted, dynamic resources are prepared, and the sandbox has its network. No image has been pulled yet. That makes the condition the clean border between "infrastructure" and "application" in any analysis of a slow start.

### Step 6: resize

A change to `resources` through the `resize` subresource goes through four states, as KEP-1287 defines them: desired (the API), allocated (admitted, checkpoint `allocated_pods_state`), actuated (accepted by the runtime, checkpoint `actuated_pods_state`), and actual (what the runtime reports).

1. `HandlePodUpdates` sees that the desired and allocated specs differ, and queues the pod.
2. `retryPendingAllocations` runs the same admission handlers as for a new pod, now as an update. A rejection does not harm the pod: the condition `PodResizePending` gets the reason `Deferred` or `Infeasible`, and deferred ones are tried again.
3. On success the new values are saved as allocated, and a sync follows immediately.
4. `computePodResizeAction` compares *allocated* with *actuated*. It does not compare with the actual cgroup values, because these can differ for good reasons, such as the kernel's minimum values or the rounding of the systemd driver.
5. `doPodResizeAction` carries it out in a fixed order: smaller memory-backed volumes, then memory (with swap where that alpha feature is on), then larger volumes, then CPU.

Inside each resource, the order protects an invariant, in my words: **the pod cgroup must never be smaller than what its containers may use.** So on an increase the pod cgroup grows first and the containers follow. On a decrease the containers shrink first. Within the list of containers, decreases come before increases.

The calls are `UpdatePodSandboxResources` (the runtime is informed first and can refuse; one that does not implement the call is ignored), a direct write to the pod cgroup, and `UpdateContainerResources` for each container and each resource.

Before a memory limit goes down, the kubelet compares it with the current usage. If the usage is already at or above the new limit, nothing is changed, and `PodResizeInProgress` gets the reason `Error` and a message that contains `attempting to set container "web" memory limit (...) below current usage (...)`. The comment calls the check "best-effort": usage can still grow between the check and the write. On any error the whole action stops, and the next sync tries the rest. The user's view is in [[08 - Resource Requests, Limits and Quality of Service]].

### Step 7: ephemeral containers

An ephemeral container is started if no container with its name has ever existed. It is never restarted. It comes before the init containers in the code, so that you can debug a pod whose init container fails. If `targetContainerName` is set, the kubelet passes the ID of that container and the PID namespace mode `TARGET` to the runtime.

### Steps 8 and 9: one function starts them all

Ephemeral, init and regular containers all go through the same helper, one after the other:

1. **Crash backoff.** `doBackOff` looks at the last exit of the container. If its waiting time is not over: event `BackOff`, waiting reason `CrashLoopBackOff`.
2. **Image volumes.** All images used as volumes are pulled once per sync, before the first container.
3. **`startContainer`**, next section.

An error means different things for the three types. If an ordinary init container fails to start, the function returns, because nothing after it may run. If a sidecar fails, the loop goes on to the next entry that step 1 chose. If a regular container fails, the others are still started.

Regular containers are started one after the other, in the order of the spec. The kubelet waits for the pull, the start and the `postStart` hook of each. It does not wait for readiness. A slow image of the first container delays the second.

## startContainer: from image to process

`startContainer` in `kuberuntime_container.go`:

| # | Action | CRI call | On failure: event, and waiting reason |
|---|---|---|---|
| 1 | `EnsureImageExists` | `ImageStatus`, `PullImage` | `Failed`, with `ErrImagePull`, `ImagePullBackOff`, `ErrImageNeverPull`, `InvalidImageName`, `ImageInspectError`, `RegistryUnavailable` or `SignatureValidationFailed` |
| 2 | Choose the restart count: the last one plus 1. If the runtime knows no such container, from the names of the log files, so that a wiped runtime does not overwrite logs | | |
| 3 | `generateContainerConfig` | `ImageStatus`, for the image's user | `Failed`, `CreateContainerConfigError` |
| 4 | Save the container as actuated. `PreCreateContainer` adds `cpuset_cpus` and `cpuset_mems` from the CPU and memory managers | | `Failed`, `CreateContainerConfigError` or `PreCreateHookError` |
| 5 | Create | **`CreateContainer`** | `Failed`, `CreateContainerError` |
| 6 | `PreStartContainer` tells the managers the container ID | | `Failed`, `PreStartHookError` |
| 7 | Event `Created`, `Container created` | | |
| 8 | Start | **`StartContainer`** | `Failed`, `RunContainerError` |
| 9 | Event `Started`, `Container started`. Create the old-style log link in `/var/log/containers` | | Only logged |
| 10 | `postStart` hook, if there is one | `ExecSync` for an exec hook | `FailedPostStartHook`, `PostStartHookError`. The container is killed with its normal grace period |

`CreateContainerConfigError` means that the kubelet could not build the configuration, and never asked the runtime to create anything. The usual cause is a missing ConfigMap or Secret key in `env`. Others are `runAsNonRoot` with an image that runs as root, and a bad `subPath`. `CreateContainerError` and `RunContainerError` come from the runtime.

The `ContainerConfig` for `CreateContainer`:

| CRI field | Comes from |
|---|---|
| `metadata` | Container name, and `attempt`, which is the restart count |
| `image` | The image reference that the runtime returned, and the name as the user wrote it |
| `command`, `args`, `working_dir`, `envs` | The spec, with `$(VAR)` references expanded. Service variables are included |
| `mounts` | Mounted volumes, `/etc/hosts`, the termination message file. With ID mappings for `hostUsers: false` |
| `devices`, `CDI_devices` | Block volumes, device plugins and DRA drivers |
| `annotations` | Hash, restart count, grace periods, the `preStop` handler and the ports. `restoreSpecsFromContainerLabels` reads them back when a container must be stopped and no Pod is given |
| `log_path` | `<container>/<restart count>.log`, below the sandbox's log directory |
| `linux.resources` | CPU shares, quota and period, memory limit, `oom_score_adj`, huge pages, cgroup v2 settings |
| `linux.security_context` | The merged pod and container security contexts |
| `stop_signal` | `lifecycle.stopSignal`, if set (`ContainerStopSignals`, beta, on since 1.38) |

### The postStart hook blocks

The hook runs in the same goroutine, after `StartContainer` has returned. While it runs, the kubelet starts nothing else in this pod, and the pod's status is not refreshed. For an exec hook the kubelet passes a timeout of 0, which means no limit (`pkg/kubelet/lifecycle/handlers.go`). A hook that hangs holds the pod until it is deleted. The documentation warns about this too: keep hooks as light as possible.

## Images: secrets, policy, queue, backoff

`EnsureImageExists` in `pkg/kubelet/images/image_manager.go` decides in this order:

1. Add the tag `latest` if the name has neither tag nor digest.
2. With `Always`, go straight to the pull. With `IfNotPresent` or `Never`, ask the runtime for the image. If it is missing and the policy is `Never`: `ErrImageNeverPull`.
3. If the image is present, `MustAttemptImagePull` checks whether *this pod* may use it (`KubeletEnsureSecretPulledImages`, beta, on since 1.35). If an earlier pull with the same credentials is on record, no registry is contacted. If not, the kubelet pulls again, so that the registry decides. The records and policies are in [[09 - Image and Supply Chain Security]].
4. Find the credentials: the pull Secrets, then the node's own credentials, then the credential provider plugins.
5. If this image is in backoff for this pod: event `BackOff`, `ImagePullBackOff`, with the last real error added to the message.
6. Pull. If several credentials match the registry, they are tried one after the other, each with its own `PullImage`. If none match, one pull without credentials is tried.

Backoff starts at 10 seconds and doubles up to 300 seconds. It is kept per pod UID and image, in memory. Because the worker retries after 10 to 15 seconds, most retries during a long backoff only find that it is not over yet.

`PullImage` has no timeout of its own. It ends when the runtime ends it, or when the pod is deleted. A pull that still *waits* for its turn cannot be cancelled, though: the worker blocks until the puller has answered. A pod that is deleted while its pull is queued therefore begins its termination only when its turn comes (derived from `pullImage` in `image_manager.go` and `puller.go`).

### How many pulls at once

Within one pod, pulls are never parallel, because containers are started one after the other. Across pods it depends on the kubelet configuration:

| Setting | Default | Effect |
|---|---|---|
| `serializeImagePulls` | `true`, or `false` if `maxParallelImagePulls` is 2 or more | `true`: one goroutine takes requests from a queue, one pull at a time for the whole node |
| `maxParallelImagePulls` | Unset | With `serializeImagePulls: false`: the number of pulls that may run at once. Unset means no limit |
| `registryPullQPS` | 5 | Pulls that may *begin* per second. A pull above the limit is not queued. It fails with `pull QPS exceeded` and enters backoff |
| `registryBurst` | 10 | Short burst above that rate |

```yaml
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
serializeImagePulls: false
maxParallelImagePulls: 4
```

The rate limit and the parallel limit are different things. KEP-3673 calls the rate limits "confusing", because even a small rate allows many pulls at once if each one takes long. Setting `maxParallelImagePulls` limits what matters: the load on disk and network.

With the default, one 10 GB image blocks every other pull on the node. The event tells you. In `Successfully pulled image "..." in 3s (45s including waiting)`, the pull took 3 seconds and the queue took 42.

> [!info] Only a needed pull waits
> The queue is behind the presence check. A pod whose images are all on the node, with `IfNotPresent` and accepted credentials, does not wait for another pod's pull.

## Probes: how a result becomes a status

The probe manager (`pkg/kubelet/prober/prober_manager.go`) keeps one worker goroutine per container and probe type. Step 13 of `Kubelet.SyncPod` creates the workers for all regular containers and sidecars **at the first sync**, before anything runs. Until its container exists, a worker finds nothing to do on each tick.

A worker (`worker.go`) does this once per `periodSeconds`:

1. Read the pod status from the status manager, and from it the container ID. A new ID resets the worker and stores the initial value: `Failure` for readiness, `Success` for liveness, `Unknown` for startup.
2. Skip if the container is not running, if `initialDelaySeconds` is not over, or if the startup probe decides: before the container has *started*, only the startup probe runs, and afterwards only the other two.
3. Run the probe. If the kubelet cannot run it, for example because a port name is unknown, it tries up to 3 times and then ignores the result.
4. Count successes and failures against the thresholds. When a threshold is reached, store the result in the cache of its type.
5. After a liveness failure, or after the startup probe has decided either way, stop until there is a new container ID.

There are three result caches, one per type (`pkg/kubelet/prober/results`). A cache sends an update only when the value for a container ID changes. The main loop reacts:

| Update | Action |
|---|---|
| Liveness `Failure` | Sync the pod. `computePodActions` reads the cache and kills the container |
| Readiness, any change | `SetContainerReadiness` changes `ready` and the conditions `Ready` and `ContainersReady` directly in the cached status. The PATCH goes out without waiting for a sync. Then sync the pod |
| Startup, any change | `SetContainerStartup` changes `started`. Then sync the pod, which may start the next container |

So a probe never kills anything. It writes a word into a cache, and the same `computePodActions` as always acts on it.

### A delay that is easy to miss

When the status of a running container is generated and there is no readiness result yet, `UpdatePodStatus` wakes the readiness worker at once. The first readiness probe therefore comes soon after the container starts, not up to `periodSeconds` later. **There is no such wake-up for the startup probe.** Its worker ticks from the moment it was created, at the pod's first sync. The first startup probe can come up to `periodSeconds` (default 10) after the container starts (derived from `prober_manager.go` and `worker.go`).

For a sidecar with a startup probe this delays every container after it. A small `periodSeconds` with a larger `failureThreshold` keeps the same total time and removes most of the delay.

A new implementation behind the gate `ContainerScopedProbes` (alpha in 1.38, off) creates the workers from `startContainer`, right after the `postStart` hook, and binds each to one container ID.

## Termination

A pod worker leaves the sync phase for good when the Pod gets a `deletionTimestamp`, when it is evicted or removed from its source, or when all its containers are done and will not restart. `UpdatePod` records the time (`terminatingAt`) and cancels the context of a running `SyncPod`. From then on, `SyncPod` is not called again for this pod. (A static pod with a fixed UID can begin a new life, but only after the old one is completely finished.)

The grace period can only get shorter. `calculateEffectiveGracePeriod` takes the smallest value offered so far, starting from `metadata.deletionGracePeriodSeconds`, and never less than 1. If a shorter one arrives while containers are being stopped, the context is cancelled and `SyncTerminatingPod` starts again with the new value. A `preStop` hook that was running is interrupted, and **runs again** from the start in the second attempt. The documentation promises only "at least once" for hooks, and this is one reason why.

### SyncTerminatingPod: stop everything

| # | Step | Detail |
|---|---|---|
| 1 | `generateAPIPodStatus`, `SetPodStatus` | A change made by an eviction, such as phase `Failed` with a reason, is applied here |
| 2 | `StopLivenessAndStartup` | A dying container must not be restarted by a probe. **Readiness probes go on**, so that a draining container can still report that it is not ready |
| 3 | `killPod`, then `killPodWithSyncResult` | Next section. An error gives the event `FailedKillPod` and a retry |
| 4 | `probeManager.RemovePod` | All probe workers end |
| 5 | `GetPodStatus` directly from the runtime | If a container is still running, the error is `detected running containers after a successful KillPod, CRI violation` |
| 6 | `UnprepareDynamicResources` | After the containers, and before the status that lets others reuse the devices |
| 7 | Final status with exit codes | The phase becomes `Succeeded` or `Failed` |

### killContainer: the order of one container's end

`killRunningPodContainers` starts one goroutine per running container, all at the same time, and waits for all of them. Each runs `killContainer`:

1. **Choose the grace period.** The value passed in by the worker wins. Without one (a restart, not a pod shutdown), it is the probe's own `terminationGracePeriodSeconds` if a liveness or startup probe is the cause and has the field, otherwise the one of the pod.
2. **Event `Killing`**, for example `Stopping container web`.
3. **`preStop` hook**, if there is one and the grace period is above 0. It runs for at most the grace period. The whole seconds it took are subtracted. If it fails, there is an event `FailedPreStopHook`, and the stop goes on.
4. **Wait for the turn** (`waitForTurn`), only if the pod has sidecars. The seconds are subtracted as well.
5. **Raise the rest to at least 2 seconds** (`minimumGracePeriodInSeconds`).
6. **`StopContainer`** with the remaining seconds as its timeout. The runtime sends the stop signal, waits, and sends `SIGKILL`. The CRI call itself may take 2 minutes longer than that before the kubelet gives up on it.

Steps 3 and 4 explain the behaviour of sidecars. `newTerminationOrdering` (`kuberuntime_termination_order.go`) gives each sidecar a list of containers to wait for: all regular containers, and the next sidecar after it in the spec. So sidecars stop in reverse order. But the hook comes before the waiting. **A sidecar's `preStop` hook runs at the start of the pod's shutdown, while the main container still works.** KEP-753 specifies this on purpose, so that a sidecar learns early that the pod is ending.

When the time is over, every waiting sidecar stops waiting, and all of them get the 2-second minimum at the same moment. KEP-753 explains the choice: an approach that waits longer would be cleaner, but many pods have a hard limit from outside, such as the notice of a spot instance.

After all containers, `StopPodSandbox` is called for every sandbox of the pod. The runtime releases the network. This happens even if a container could not be stopped.

`RemoveContainer` and `RemovePodSandbox` are **not** part of the termination. They follow later, once the pod has been deleted and has ended, or was evicted. The container garbage collector runs once per minute, and a container's exit event can trigger the removal of dead containers earlier. For a pod that has finished but was not deleted, the newest dead container of each name is kept, so `kubectl logs` still works. See [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]].

### SyncTerminatedPod: give everything back

1. Store the status again.
2. `WaitForUnmount`, again with the limit of 2m3s. The unmount itself was allowed the moment `SyncTerminatingPod` succeeded, because the volume manager asks the pod worker `ShouldPodRuntimeBeRemoved`.
3. Poll every 100 ms until no volume path is left on disk.
4. Unregister Secrets and ConfigMaps.
5. Destroy the pod cgroup. Any process still in it is killed first.
6. Release the user namespace ID range.
7. `statusManager.TerminatePod`: fill in containers whose end nobody saw (`ContainerStatusUnknown`, exit code 137), make the phase terminal, and mark the pod as finished.

An error in 2, 3 or 5 leads to a retry after 10 to 15 seconds. The Pod object stays in the API meanwhile. A volume that cannot be unmounted is thus a classic reason for a pod that is "Terminating" forever although no process runs.

### The last API call

The status manager sends the final status as a PATCH. Then `canBeDeleted` checks three things: the Pod has a `deletionTimestamp`, its phase *in the API* is terminal, and `SyncTerminatedPod` has finished. If all are true, the kubelet sends a DELETE with `gracePeriodSeconds: 0` and the UID as a precondition, so that it can never delete a new Pod with the same name.

A Pod without a `deletionTimestamp`, such as a finished Job's pod, stays in the API. Finalizers can also keep the object after this DELETE ([[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]]).

Why the long way? The invariant is that the API must not say "gone" while the pod can still hold something. A StatefulSet starts the replacement with the same name and volumes as soon as the object is gone. The same rule protects the phase: `mergePodStatus` holds back a terminal phase until no container can be running.

A force deletion (`--grace-period=0 --force`) breaks this rule. The object goes first, and the kubelet stops the containers afterwards.

### Orphans

If the kubelet finds containers of a pod that is in no source, it has no spec. `SyncTerminatingRuntimePod` kills them with a grace period of 1 second, which step 5 above raises to 2. It builds a minimal pod from the runtime's data, without hooks, so no `preStop` hook runs.

## Static pods and mirror pods

A static pod comes from a file or a URL, not from the API. The kubelet gives it an identity in `applyDefaults` (`pkg/kubelet/config/common.go`):

- **UID**: a 128-bit FNV hash over the decoded pod, the node name and the file path (for a URL: the pod and the URL). If the manifest sets `metadata.uid`, that is used instead.
- **Name**: the name in the file plus `-` and the node name in lower case.
- **Annotation** `kubernetes.io/config.hash`: the same value as the UID.
- A toleration for all `NoExecute` taints, for pods from files.

So the UID *is* the content. Any change in the file, even a new environment variable that would be immutable in the API, makes a different pod.

The **mirror pod** is a copy in the API, for viewing only. `tryReconcileMirrorPods` runs in every `SyncPod` of a static pod. It creates the copy with the annotation `kubernetes.io/config.mirror`, set to the hash, and an owner reference to the Node. The copy gets its own UID from the API server. The kubelet keeps a translation between the two UIDs and writes the static pod's status to the mirror pod.

| What happens | What the kubelet does |
|---|---|
| You change the file | The file source reports the old UID as removed and the new UID as added. The old pod is terminated with its normal grace period. The new one has the same full name, so `allowStaticPodStart` makes it wait, checking again every 10 to 15 seconds. At its first sync the hashes differ, so the old mirror pod is deleted and a new one is created |
| You delete the mirror pod | The next sync creates it again. The containers are not touched |
| You remove the file | The static pod is terminated, and the mirror pod is deleted |
| The API server is down | The pod starts anyway. Creating the mirror pod fails, and is tried at every sync |
| The API server rejects the mirror pod | The pod runs, but nobody sees it in the API |

> [!warning] Editing a control plane manifest is a restart
> With the default grace period and the wait above, replacing a static pod takes at least the shutdown time of the old one, plus up to about 15 seconds. During this time that component is down on this node. An invalid new manifest is worse: the next scan of the directory (every 20 seconds) skips the file, so the old pod is removed and no new one starts (`pkg/kubelet/config/file.go`). Change one control plane node at a time.

Because a static pod is critical by definition, it can push out other pods at admission, as described above.

## Measuring the start

### The pod startup SLI

SIG Scalability defines the official indicator: "Startup latency of schedulable stateless pods, excluding time to pull images and run init containers, measured from pod creation timestamp to when all its containers are reported as started and observed via watch, measured as 99th percentile over last 5 minutes". The objective for a default installation is a 99th percentile of at most 5 seconds per cluster-day.

`basicPodStartupLatencyTracker` in `pkg/kubelet/util/pod_startup_latency_tracker.go` implements it in the kubelet:

| Counted | Not counted |
|---|---|
| Creation in the API, scheduling, the watch to the kubelet | Pods that the kubelet itself sees with `PodScheduled: False` are dropped completely. For a pod from the API this does not happen in practice: the kubelet receives the pod only after binding, and binding sets the condition to true. So time spent waiting for a node is counted, although the SLI definition excludes such pods (derived; [[08 - Scale Limits and Performance]] discusses the consequence) |
| Admission, cgroup, volumes, sandbox, network | Image pulls, from the event `Pulling` to `Pulled`. Overlaps are counted once |
| **Waiting for sidecars and their startup probes** | The run time of ordinary init containers, with the limit below |
| `postStart` hooks, crash backoff | Readiness: a pod counts as started when all regular containers run |
| The status PATCH and its way back through the watch | Pods with volumes other than Secret, ConfigMap, downward API, `emptyDir` and projected ("stateful") |

Three details, all derived from the code:

- The pull time begins *before* the queue. Waiting for another pod's image is therefore excluded from the SLI. A node with serial pulls can look healthy in this metric while pods wait for minutes.
- A failed pull leaves its start time open, and the next success closes the oldest one. Failed attempts and the backoff between them are excluded too.
- With **two or more** ordinary init containers, their run time is normally *not* subtracted. In the sync that sees the first one finished, the kubelet first records the start of the second. The recorded start is now later than the end of the first, so nothing is added, and the value is cleared. The metric then reports more than the SLI definition says.

| Metric | Meaning | Use |
|---|---|---|
| `kubelet_pod_start_sli_duration_seconds` | The SLI above | Health of the platform |
| `kubelet_pod_start_total_duration_seconds` | From creation to the same end, nothing subtracted | What users feel |
| `kubelet_pod_start_duration_seconds` | From the kubelet's first sight to phase `Running` | Careful: it also records a value at each pod's *first* sync, when no status is cached yet. About half of its samples are near zero (derived from the condition in `Kubelet.SyncPod`) |

All three are alpha. The log line `Observed pod startup duration` shows the parts for a single pod.

### What slows a start, and where to measure it

| Stage | Typical causes | Where to look |
|---|---|---|
| Until the kubelet sees the pod | Scheduler queue, no feasible node | Condition `PodScheduled`, scheduler metrics |
| Admission and worker start | Many pods at once, preemption of others | `kubelet_pod_worker_start_duration_seconds` |
| Volumes | Slow attach, detach from an old node, recursive ownership change (`fsGroup`) | `storage_operation_duration_seconds`, events `FailedMount`, `FailedAttachVolume` |
| Sandbox | Slow or broken network plugin, no free addresses, slow RuntimeClass | `kubelet_run_podsandbox_duration_seconds`, event `FailedCreatePodSandBox` |
| All infrastructure together | Sum of the above | Time from `PodScheduled` to `PodReadyToStartContainers` (`lastTransitionTime`), as KEP-3085 suggests |
| Image | Size, registry, **the queue of serial pulls**, backoff | `kubelet_image_pull_duration_seconds` includes the queue. The event `Pulled` shows both times. `kubelet_runtime_operations_duration_seconds{operation_type="pull_image"}` is the pull alone |
| Init containers | Their own work, plus up to about 1 second each until the exit is noticed | `status.initContainerStatuses`, start and end times |
| Sidecars | Startup probe, and its first tick | `started` in `initContainerStatuses`, probe settings |
| Create and start | `subPath`, slow runtime, slow `postStart` | `kubelet_runtime_operations_duration_seconds` with `create_container` and `start_container`, event times |
| Report | Kubelet API client is throttled, API server slow | `kubelet_pod_status_sync_duration_seconds` |
| Readiness | The application, `initialDelaySeconds`, `periodSeconds` | Time from `ContainersReady` to `Ready` is about readiness gates only. Compare the container's `startedAt` with `Ready` |

The kubelet also creates trace spans named `syncPod`, `syncTerminatingPod` and `syncTerminatedPod`, with the CRI calls below them. If tracing is on, this is the best picture of a single start ([[03 - Events, Audit Logs and Tracing]]).

## Worked examples

> [!info] These examples are illustrative
> They were built by following the v1.38.0 source. The times are invented round numbers. Nothing was captured from a cluster.

### Example 1: one init container, one sidecar, one main container

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: web
  namespace: shop
spec:
  terminationGracePeriodSeconds: 30
  initContainers:
    - name: migrate
      image: registry.example.com/migrate:1.4.2
    - name: proxy
      image: registry.example.com/proxy:2.0.0
      restartPolicy: Always
      startupProbe:
        httpGet:
          path: /started
          port: 9000
        periodSeconds: 1
        failureThreshold: 30
  containers:
    - name: web
      image: registry.example.com/web:1.4.2
      readinessProbe:
        httpGet:
          path: /ready
          port: 8080
        periodSeconds: 5
      lifecycle:
        preStop:
          sleep:
            seconds: 5
```

The images are not on the node, and no pull Secret is needed.

1. **Admission.** `HandlePodAdditions` calls `allocationManager.AddPod`. All handlers accept. The allocation is saved. `podWorkers.UpdatePod` starts a goroutine for this UID.
2. **First `Kubelet.SyncPod`.** No status is cached. The status is `Pending`. The pod cgroup is created (`EnsureExists`). `WaitForAttachAndMount` waits for the service account token volume. The probe manager creates two workers: startup for `proxy`, readiness for `web`.
3. **Runtime `SyncPod`.** `PodSandboxChanged` finds no sandbox. `computePodActions` returns `KillPod`, `CreateSandbox`, `InitContainersToStart: [0]`. The kill step has nothing to stop.
4. **CRI: `RunPodSandbox`, `PodSandboxStatus`.** The pod has an address. `OnPodSandboxReady` sets `PodReadyToStartContainers: True`.
5. **`startContainer("migrate")`. CRI: `ImageStatus`, `PullImage`, `ImageStatus` (size), `ImageStatus` (user), `CreateContainer`, `StartContainer`.** `SyncPod` returns and asks for a relist.
6. **Second sync.** `migrate` runs. `computeInitContainerActions` finds nothing to do. The status shows `migrate` as running. The phase stays `Pending`.
7. **`migrate` exits with 0.** The PLEG notices within about a second, and sends `ContainerDied`.
8. **Third sync.** Going from last to first: `proxy` has no status, `migrate` exited with 0, so `InitContainersToStart: [1]`. The same CRI calls start `proxy`.
9. **Fourth sync.** `proxy` runs, but its startup result is not `Success`, so nothing is started.
10. **The startup probe succeeds** at the worker's next tick, at most 1 second later. `SetContainerStartup`, then a sync.
11. **Fifth sync.** `proxy` counts as initialized and is the last init container, so the pod is initialized. The condition `Initialized` becomes `True`. `ContainersToStart: [0]`. The same CRI calls start `web`.
12. **Sixth sync.** `web` runs. The phase becomes `Running`. `web` has no readiness result, so it is not ready, and its worker is woken.
13. **The readiness probe succeeds.** `SetContainerReadiness` sets `ContainersReady` and `Ready` to `True`, and the status manager sends the PATCH.

```mermaid
sequenceDiagram
  participant W as "Pod worker"
  participant R as "Runtime (CRI)"
  participant P as "PLEG and probes"
  W->>R: "RunPodSandbox, PodSandboxStatus"
  W->>R: "PullImage, CreateContainer, StartContainer: migrate"
  P-->>W: "migrate started"
  P-->>W: "migrate exited 0"
  W->>R: "PullImage, CreateContainer, StartContainer: proxy"
  P-->>W: "proxy started"
  P-->>W: "startup probe succeeded"
  W->>R: "PullImage, CreateContainer, StartContainer: web"
  P-->>W: "web started, phase Running"
  P-->>W: "readiness probe succeeded, Ready"
```

There can be more syncs than these, for example one for each probe's initial value. Extra ones change nothing. That is the point of the design.

### Example 2: the same pod is deleted

`kubectl delete pod web` at time 0. Assume that `web` needs 12 seconds after `SIGTERM`, and `proxy` needs 2.

| Time | What happens |
|---|---|
| 0 s | The API server sets `deletionTimestamp` and `deletionGracePeriodSeconds: 30`. The kubelet gets the change through its watch. `UpdatePod` marks the pod as terminating |
| About 0 to 1 s | The worker waits for a fresh runtime status, then calls `SyncTerminatingPod(30)`. For simplicity, count this as 0 |
| 0 s | Two goroutines run `killContainer`. `migrate` is not running and plays no part. `web` starts its `preStop` sleep. `proxy` has no hook and waits for its turn |
| 5 s | The sleep ends. 30 - 5 = 25. CRI: `StopContainer(web, 25)` |
| 17 s | `web` exits. This ends the wait of `proxy`. 30 - 17 = 13. CRI: `StopContainer(proxy, 13)` |
| 19 s | `proxy` exits. CRI: `StopPodSandbox`. The network is released |
| 19 s | Final status with exit codes. Unmounting may begin |
| About 20 s | `SyncTerminatedPod`: volumes are gone, cgroup destroyed, `TerminatePod` |
| Then | PATCH with the terminal phase, then DELETE with grace period 0 and the UID. The object is gone |
| Within about a minute | Cleanup: `RemoveContainer` for all three containers, `RemovePodSandbox`, log directory removed |

If `web` ignores `SIGTERM`: it is killed at 5 + 25 = 30 s. The wait of `proxy` also ends at 30 s with 0 seconds left, which is raised to 2. So `proxy` is killed at 32 s at the latest. The real maximum of a pod with sidecars is the grace period plus 2 seconds, plus the time for volumes.

### Example 3: total time against the SLI

A similar pod, with these times after its creation:

| Event | Time |
|---|---|
| Sandbox ready | 1.6 s |
| `migrate`: pull 1.7 to 5.7, runs 5.9 to 8.9 | 4 s pull, 3 s run |
| `proxy`: pull 9.5 to 11.5, starts at 11.7, startup probe succeeds at 14.0 | 2 s pull, 2.3 s waiting |
| `web`: pull 14.1 to 20.1, starts at 20.4 | 6 s pull |
| Status observed on the watch | 20.8 s |

- `kubelet_pod_start_total_duration_seconds`: 20.8 s.
- `kubelet_pod_start_sli_duration_seconds`: 20.8 - (4 + 2 + 6) - 3 = **5.8 s**.

The pod misses the 5-second objective. The largest single part that is still counted is the sidecar's 2.3 seconds, and nothing in the platform is slow. A mesh that injects a sidecar into every pod moves this metric for the whole cluster.

### Example 4: the queue of serial pulls

Five pods land on a new node at the same moment. Each has a different image that needs 20 seconds alone. For simplicity, parallel pulls do not slow each other down here.

| Setting | Last pod's image is ready after |
|---|---|
| Default (serial) | 5 x 20 = 100 s |
| `serializeImagePulls: false`, `maxParallelImagePulls: 2` | 3 rounds x 20 = 60 s |
| `serializeImagePulls: false`, no limit | 20 s |

In reality, parallel pulls share the network and the disk, so the gain is smaller. It is largest when small images wait behind a big one.

## Good practice

- **Documented: keep hooks light.** The kubelet runs them inside its sync of the pod. A slow `postStart` stops the start of everything behind it, and a slow `preStop` uses up the grace period.
- **Rule of thumb: give sidecars a startup probe with a short period.** Use for example `periodSeconds: 1` and a high `failureThreshold`, because the first probe can be late by one period, and everything behind the sidecar waits. To test it, compare the sidecar's start time with the start of the next container.
- **Rule of thumb: turn on parallel image pulls with a limit.** `serializeImagePulls: false` together with a small `maxParallelImagePulls` ends the blocking by one large image and still protects the disk. The documentation asks you to make sure that the runtime can handle parallel pulls. To test it, compare the two times in the `Pulled` events before and after.
- **Rule of thumb: plan the shutdown as one budget.** `preStop` time, plus the slowest main container, plus all sidecars one after the other, must fit into `terminationGracePeriodSeconds`. Example 2 shows the sum.
- **Rule of thumb: use one ordinary init container where one is enough.** Each hand-over costs up to about a second of detection, and it keeps the SLI metric honest. To test it, look at the gap between `finishedAt` of one and `startedAt` of the next.
- **Rule of thumb: write `preStop` hooks so that they can run twice.** A shortened grace period starts the hook again.
- **Documented: keep backups of static pod manifests outside the manifest directory.** The kubelet reads every file there that does not begin with a dot, whatever its ending.
- **Rule of thumb: alert on `kubelet_pod_start_total_duration_seconds` as well as on the SLI.** The SLI leaves out the pull queue, so it cannot show it.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Pod `Failed`, message begins with `Pod was rejected: ` | A node admission handler refused it | Read the reason in the admission table above. The pod will not be retried |
| Many `Failed` pods of one Deployment on one node | The scheduler sees room, the kubelet refuses for a reason the scheduler does not know, such as NUMA (non-uniform memory access) alignment | Fix the node or the policy. Cordon the node meanwhile |
| Stuck in `ContainerCreating`, `PodReadyToStartContainers: False`, no event | A volume operation hangs, or the attach-detach controller has not attached the volume yet. Neither case nor the volume timeout itself gives an event from the kubelet | Search the kubelet log for `unmounted volumes=`. The list names the volumes |
| `FailedCreatePodSandBox` again and again | The network plugin fails, or has no free address | Look at the network plugin on that node |
| `FailedPrepareDynamicResources`, and long pauses between attempts | A DRA driver fails. Retries come only every 60 to 90 seconds | Fix the driver. Do not expect a quick retry |
| `ImagePullBackOff` with `pull QPS exceeded` | More pulls started per second than `registryPullQPS` and `registryBurst` allow | Raise the limits, or use `maxParallelImagePulls` to control the load |
| `Pulled` says a few seconds, "including waiting" says minutes | Serial pulls behind a large image | Allow parallel pulls |
| `CreateContainerConfigError` | Missing ConfigMap or Secret key, `runAsNonRoot` with a root image | The waiting message names the cause |
| Container runs, but the pod stays `Pending` or the status looks frozen | A `postStart` hook hangs | Fix the hook. Delete the pod to end it |
| Main container never starts, sidecar is running | The sidecar's startup probe has not succeeded | Read `started` in `initContainerStatuses` |
| Sidecar is gone before its `preStop` was meant to run | The hook runs at the start of the shutdown, not at the sidecar's end | Handle the stop signal in the sidecar instead |
| `Terminating` for a long time, no process left | A volume cannot be unmounted, or a finalizer remains | Search the kubelet log for `mounted volumes=`. Check `metadata.finalizers` |
| Static pod runs but is not in the API | The mirror pod could not be created | Kubelet log: `Failed creating a mirror pod` |

## Debugging

### Find the stage first

1. **Is there a node name?** If not, it is not the kubelet's problem yet ([[04 - Troubleshooting Workloads]]).
2. **Read `PodReadyToStartContainers`.** `False` means volumes, devices, sandbox or network, and the condition's message names the sandbox case. `True` means that the problem is an image, a configuration, or the application.
3. **Read the init container statuses in order.** The first one that is not done (or, for a sidecar, not `started`) is the one that blocks.
4. **Read the waiting reason of the blocked container** and find it in the `startContainer` table.

```bash
kubectl -n shop get pod web -o jsonpath='{range .status.conditions[*]}{.type}{"\t"}{.status}{"\t"}{.lastTransitionTime}{"\n"}{end}'
kubectl -n shop get pod web -o jsonpath='{range .status.initContainerStatuses[*]}{.name}{"\t"}{.started}{"\t"}{.state}{"\n"}{end}'
kubectl -n shop get events --field-selector involvedObject.name=web --sort-by=.metadata.creationTimestamp
```

### On the node

```bash
journalctl -u kubelet | grep "$POD_UID"
crictl pods --name web
crictl ps -a --pod "$SANDBOX_ID"
```

Useful log lines, with the verbosity they need:

| Text | Verbosity | Meaning |
|---|---|---|
| `SyncPod enter`, `SyncPod exit` | 4 | One call. A long gap between them means that a step blocks |
| `computePodActions got for pod` | 3 | The whole decision |
| `Pod admission denied` | 0 | Reason, message and type of the rejection |
| `Error syncing pod, skipping` | 0 | The error that `SyncPod` returned |
| `Killing container with a grace period` | 2 | Seconds that are really left for the runtime |
| `Observed pod startup duration` | 0 | SLI, total, pull time and init time of one pod |

If you read the code, start with `computePodActions` and its test file `kuberuntime_manager_test.go`. The tests are tables of "this state gives these actions", and they answer most questions about edge cases faster than the code.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| When `postStart` runs | "Container Lifecycle Hooks": the hook may run before, during, or after the main process starts | The kubelet calls the hook after the CRI call `StartContainer` has returned (`pkg/kubelet/kuberuntime/kuberuntime_container.go`) | In practice the process was started first, but it may not have done anything yet. Do not rely on an order |
| Text of hook and container events | The same page shows `FailedPostStartHook` with the command and its error, and `Created container lifecycle-demo-container` | The events say `PostStartHook failed`, `Container created` and `Container started`. The detail is withheld so that secrets do not leak | Look for the reason in the container's waiting message and the kubelet log, not in the event |
| Enabling parallel pulls | "Images": with `maxParallelImagePulls` of 2 or more you must set `serializeImagePulls` to false | If `serializeImagePulls` is not set, it defaults to false in that case. Only an explicit `true` stops the kubelet (`pkg/kubelet/apis/config/v1beta1/defaults.go`) | Set both, as the docs say. It is clearer |
| How the kubelet notices changes | "Kubelet Sync Loop": the PLEG periodically polls the runtime | It also relists a single pod on request after a sync (`pkg/kubelet/pleg/generic.go`) | Steps that the kubelet causes are seen faster than an exit |
| Init containers in the startup SLI | The SLI definition excludes the time to run init containers | With two or more ordinary init containers the time is normally not subtracted (`kuberuntime_manager.go`, `pod_startup_latency_tracker.go`) | Do not blame the platform for a bad SLI before you have looked at the init containers |
| Order of the sandbox resize call | The comment in the CRI definition says that `UpdatePodSandboxResources` is called after the pod cgroup was changed | It is called before, and an error other than "not implemented" stops the resize (`kuberuntime_manager.go`) | Matters to authors of runtimes |

## Checklist

- [ ] I can name the two `SyncPod` functions and say what each one does.
- [ ] I know that devices, CPUs and memory are allocated before the resource-fit check.
- [ ] I can say what `PodReadyToStartContainers` separates.
- [ ] Given a container's state, I can predict what `computePodActions` decides.
- [ ] My sidecars have a startup probe with a short period, or none.
- [ ] My grace period covers the hook, the main containers and the sidecars, one after the other.
- [ ] I know whether my nodes pull images serially, and I have looked at the "including waiting" time.
- [ ] I measure both the startup SLI and the total startup time.
- [ ] I change static pod manifests on one control plane node at a time.

## Try it yourself

These need a throwaway cluster that you can afford to break, with access to a node.

1. **Watch the calls.** Goal: match the trace with reality. Run the pod of Example 1 with public images and raise the kubelet's log verbosity to 4. Observe the number of `SyncPod enter` lines, and the actions that `computePodActions` decided in each.
2. **Move the startup probe.** Goal: see the late first tick. Use a sidecar with a startup probe that always succeeds, once with `periodSeconds: 1` and once with 20. Observe the time between the start of the sidecar and the start of the main container.
3. **Block a queue.** Goal: see serial pulls. Start a pod with a very large image and, right after it, one with a small image on the same node. Observe the two times in the second pod's `Pulled` event, and the SLI metric.
4. **Shut down with a sidecar.** Goal: check the budget of Example 2. Use a main container that ignores the stop signal, and a sidecar that logs every signal with a time. Observe when the sidecar's hook runs, when it gets its signal, and the total time.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Pod Lifecycle: `/docs/concepts/workloads/pods/pod-lifecycle/`
- Termination of Pods: `/docs/concepts/workloads/pods/pod-termination/`
- Pod Conditions: `/docs/concepts/workloads/pods/pod-condition/`
- Sidecar Containers: `/docs/concepts/workloads/pods/sidecar-containers/`
- Static Pods: `/docs/concepts/workloads/pods/static-pods/`, and Create static Pods: `/docs/tasks/configure-pod-container/static-pod/`
- Liveness, Readiness, and Startup Probes: `/docs/concepts/workloads/pods/probes/`
- Container Lifecycle Hooks: `/docs/concepts/containers/container-lifecycle-hooks/`
- Images: `/docs/concepts/containers/images/`
- Kubelet Sync Loop: `/docs/reference/node/kubelet-sync-loop/`
- Kubelet Configuration (v1beta1): `/docs/reference/config-api/kubelet-config.v1beta1/`
- Kubernetes Metrics Reference: `/docs/reference/instrumentation/metrics/`

Kubernetes Enhancement Proposals (the GitHub repository `kubernetes/enhancements`):

- KEP-753: Sidecar Containers
- KEP-1287: In-place Update of Pod Resources
- KEP-2238: Liveness Probe Grace Period
- KEP-2535: Ensure Secret Pulled Images
- KEP-3085: Pod networking ready condition
- KEP-3673: Kubelet limit of Parallel Image Pulls

SIG Scalability: the GitHub repository `kubernetes/community` at commit fe52063599dd, `sig-scalability/slos/pod_startup_latency.md`

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/kubelet/kubelet.go` (`SyncPod`, `SyncTerminatingPod`, `SyncTerminatedPod`, the `Handle...` functions, `tryReconcileMirrorPods`), `pkg/kubelet/kubelet_pods.go` (`generateAPIPodStatus`, `getPhase`, `GenerateRunContainerOptions`), `pkg/kubelet/pod_workers.go`
- `pkg/kubelet/allocation/allocation_manager.go` and `handlers.go`, `pkg/kubelet/lifecycle/predicate.go`, `handlers.go` and `interfaces.go`, `pkg/kubelet/preemption/preemption.go`
- `pkg/kubelet/cm/container_manager_linux.go`, `pod_container_manager_linux.go`, `internal_container_lifecycle_linux.go`, `topologymanager/`, `admission/errors.go`, `cpumanager/policy_static.go`
- `pkg/kubelet/volumemanager/volume_manager.go` and `populator/desired_state_of_world_populator.go`
- `pkg/kubelet/images/image_manager.go`, `puller.go`, `helpers.go`, `pullmanager/image_pull_manager.go`
- `pkg/kubelet/kuberuntime/`: `kuberuntime_manager.go`, `kuberuntime_container.go`, `kuberuntime_container_linux.go`, `kuberuntime_sandbox.go`, `kuberuntime_image.go`, `kuberuntime_termination_order.go`, `kuberuntime_gc.go`, `labels.go`, `util/util.go`
- `pkg/kubelet/container/helpers.go`, `pkg/kubelet/prober/prober_manager.go`, `worker.go`, `prober.go`, `container_bound_manager.go`, `results/results_manager.go`
- `pkg/kubelet/status/status_manager.go` and `generate.go`, `pkg/kubelet/pleg/generic.go`
- `pkg/kubelet/config/common.go`, `config.go`, `file.go`, `pkg/kubelet/pod/mirror_client.go` and `pod_manager.go`
- `pkg/kubelet/util/pod_startup_latency_tracker.go`, `pkg/kubelet/metrics/metrics.go`, `pkg/kubelet/metrics/cri/instrumented_services.go`, `pkg/kubelet/events/event.go`
- `staging/src/k8s.io/cri-api/pkg/apis/runtime/v1/api.proto`, `staging/src/k8s.io/cri-client/pkg/remote_runtime.go` and `remote_image.go` (calls and timeouts)
- `pkg/kubelet/apis/config/v1beta1/defaults.go`, `pkg/features/kube_features.go` (defaults and feature stages)

## Self-check questions

1. A pod asks for two exclusive CPUs. Its rejection reason is `OutOfcpu`. Which two parts of the kubelet can be the source, and how do you tell them apart?
2. Why does `computeInitContainerActions` go through the init containers from the last to the first?
3. A liveness probe fails. List what happens until the container is started again, and name the function that decides to kill it.
4. Why does the kubelet compare allocated with actuated resources, and not with the values in the cgroup?
5. A pod with a sidecar has `terminationGracePeriodSeconds: 20`. The main container ignores `SIGTERM`, and there are no hooks. When does the last container die at the latest?
6. Your startup SLI looks good, but users complain that pods start slowly after a node is added. What is a likely cause, and which metric shows it?
7. You change an environment variable in a static pod's manifest. Why does this work, although the same change to a normal Pod is refused by the API?
8. All containers of a deleted pod have exited, but the Pod object is still there after ten minutes. Which three conditions does the kubelet need before it sends the last DELETE, and which of them is most likely missing?

> [!success]- Answers
> 1. The CPU manager, during allocation in the Topology Manager's handler (`not enough cpus available to satisfy request`), or the later fit check of the requests (`Node didn't have enough resource: cpu`). The message tells which.
> 2. Completed init containers may have been removed from the runtime. The last one that has a status proves that all earlier ones are done, so the kubelet depends on as few of them as possible.
> 3. The worker counts failures up to the threshold and stores `Failure` in the liveness cache. The cache sends an update, and the main loop syncs the pod. `computePodActions` reads the cache and puts the container into `ContainersToKill` and `ContainersToStart`. The runtime manager runs the `preStop` hook, calls `StopContainer`, and then starts a new one. If the crash backoff applies, the start waits.
> 4. The real values can differ for good reasons, such as kernel minimums and rounding by systemd. The kubelet would then resize forever. Actuated means "the runtime accepted this", which is a stable thing to compare with.
> 5. At about 22 seconds. The main container is killed at 20. The sidecar's wait ends at the same moment with nothing left, which is raised to 2 seconds.
> 6. The queue of serial image pulls. The SLI excludes pull time, and the queue counts as pull time. `kubelet_image_pull_duration_seconds` and `kubelet_pod_start_total_duration_seconds` show it, and so does the `Pulled` event.
> 7. The UID of a static pod is a hash of its content. The change makes a different pod: the old one is terminated, and a new one is created. Nothing is updated in place.
> 8. The Pod has a `deletionTimestamp`, its phase in the API is terminal, and `SyncTerminatedPod` has finished. The last one is most likely missing, usually because a volume cannot be unmounted. If the kubelet has sent the DELETE, look for a finalizer.

**Next:** [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]]
