#kubernetes #operations

# Troubleshooting Workloads

> [!abstract] What you will learn
> - A fixed method: which object to read first, in which order, and when to move to its owner or to its dependencies.
> - What `kubectl get`, `describe`, `logs` and `events` really show, and the evidence that `describe` leaves out.
> - How to read a pod's `status` field by field, and how the STATUS column is calculated from it.
> - A procedure for each common symptom, from `Pending` to a CronJob that never runs, with the exact reason or message that separates one cause from the next.
> - What a rejection looks like at admission, at the scheduler and at the node, and on which object you find it.
> - The three forms of `kubectl debug`, what each profile grants, what they cannot do, and what they mean for security.
> - The wrong turns that cost the most time.

## Summary

Kubernetes almost never fails in silence. Some component met a problem, wrote it into an object, and will try again. Troubleshooting is therefore mostly **reading**: find the object that carries the evidence, read the exact words, and follow them to one cause.

The method in five lines:

1. **Name the object that is wrong**, and compare its `spec` (desired state) with its `status` (observed state).
2. **Read status, then conditions, then events, then logs.** Logs come last, because a container that never started has none.
3. **If a pod is missing, go up to its owner.** If a pod exists and does not work, go down to what it needs: node, volumes, network, image, configuration.
4. **Find the last step that succeeded.** The fault is in the next one.
5. **Change one thing, and only after the evidence is saved.** Deleting a pod deletes its status, and soon its events too.

This file is a procedure. It says *where to look and what the words mean*. For *why* a mechanism works as it does, each section links the file that explains it. Network problems behind a healthy pod are in [[05 - Troubleshooting Cluster Networking]]. Broken nodes and control planes are in [[06 - Troubleshooting Clusters and Nodes]].

All reasons and messages were copied from the source code of Kubernetes v1.38.0. Messages that come from the container runtime were checked against containerd v2.4.4. Other runtimes use other words. Examples use the Deployment `web` in the namespace `shop`.

## The method

### Where the evidence is

Each component writes to the object it works on. If you know who acts at a step, you know where the message is.

| Step | Component | Evidence is on |
|---|---|---|
| Create a ReplicaSet | Deployment controller | The Deployment |
| Create Pods | ReplicaSet, StatefulSet, DaemonSet or Job controller | The **owner**, not the Pod, because no Pod exists |
| Choose a node | Scheduler | The Pod: condition `PodScheduled`, event `FailedScheduling` |
| Bind or provision a volume | PV controller, external provisioner | The PersistentVolumeClaim |
| Attach a volume | Attach/detach controller | The Pod (event), the VolumeAttachment |
| Mount, sandbox, pull, start, probe | kubelet | The Pod |
| Delete Pods from a dead node | Taint eviction controller | The Pod, the Node |

The whole chain is traced in [[01 - How Kubernetes Works - From kubectl apply to a Running Container]].

```mermaid
flowchart TD
  S["Something is wrong with web"] --> P{"Do the expected Pods exist?"}
  P -- "no" --> O["Go up: events and conditions of the ReplicaSet, StatefulSet, Job or CronJob"]
  P -- "yes" --> N{"spec.nodeName set?"}
  N -- "no" --> N1["Pending, not scheduled"]
  N -- "yes" --> D{"deletionTimestamp set?"}
  D -- "yes" --> D1["Terminating"]
  D -- "no" --> F{"Phase Failed?"}
  F -- "yes" --> F1["status.reason: Evicted, rejected by the node, and others"]
  F -- "no" --> R{"PodReadyToStartContainers True?"}
  R -- "no" --> R1["Volumes, devices, sandbox, network"]
  R -- "yes" --> C{"All containers running?"}
  C -- "no" --> C1["state.waiting.reason: image, configuration, crash"]
  C -- "yes" --> Y{"Ready True?"}
  Y -- "no" --> Y1["Readiness probe, sidecar or readiness gate"]
  Y -- "yes" --> Z["The Pod is healthy: look at Service, DNS, policy, client"]
```

The questions follow the order in which a pod starts, so the first "no" is the step that failed.

### Status and conditions before events, events before logs

| Source | Answers | Lifetime | Weakness |
|---|---|---|---|
| `status` and conditions | What is the state *now*, and why? | As long as the object | Shows only the latest state and, per container, one previous run |
| Events | What was tried, how often, with which error? | One hour by default (`--event-ttl` of the API server) | They are limited, merged and expire. No event does not mean no problem ([[03 - Events, Audit Logs and Tracing]]) |
| Container logs | What did the program say? | With the pod on its node | Nothing if the container never started ([[01 - Logging]]) |
| Node logs (kubelet, runtime, kernel) | What happened below the API? | Rotation on the node | Need access to the node |

### Is the status current?

Before you interpret a status, check that it describes your latest change. `status.observedGeneration` must be equal to `metadata.generation`. If it is lower, the controller has not processed the change yet, and everything else in `status` is about the past. This works for Deployments, StatefulSets and DaemonSets, and since `PodObservedGenerationTracking` became stable in v1.35 also for Pods.

If it stays lower for minutes, suspect the controller itself ([[06 - Troubleshooting Clusters and Nodes]]).

### One pod, one node, or everything?

Do this comparison early. It costs one command and halves the search:

```bash
kubectl -n shop get pods -l app=web -o wide
kubectl get pods -A -o wide --field-selector spec.nodeName=node-1
```

| Pattern | Points to |
|---|---|
| All replicas fail in the same way | The template: image, configuration, probe, limits |
| Only the new version fails | The last change |
| Only pods on one node fail | That node: disk, network plugin, runtime, CSI driver |
| Only one replica fails, on a healthy node | Its volume, its identity, or its data |
| Unrelated workloads fail at the same step | A shared component: scheduler, controller manager, registry, DNS, a webhook |

## What each kubectl view shows

| View | What it is | What it does not tell you |
|---|---|---|
| `kubectl get pods` | One line. STATUS is a calculated text, not an API field | Which container, which exit code |
| `kubectl get pods -o wide` | Adds IP, NODE, NOMINATED NODE and READINESS GATES | |
| `kubectl describe pod` | A readable summary of `spec` and `status`, **plus the events** | See the warning below |
| `kubectl get pod -o yaml` | The object as stored, after defaults and admission | Events |
| `kubectl events --for pod/NAME`, `kubectl get events` | The Event objects | Anything older than the time to live |
| `kubectl logs` | One file of one container instance | Earlier instances, rotated files |
| `kubectl get pod -o jsonpath=...` | Exactly the fields you ask for | |

`kubectl describe` does not add new information about the pod. It makes a second request for the events that refer to it, and prints both together. Two details help when reading that event list (`staging/src/k8s.io/kubectl/pkg/describe/describe.go`):

- `12s (x5 over 3m)` means one Event object with a count of 5, first seen 3 minutes ago and last seen 12 seconds ago. It is not five lines.
- Events about one container start with its field path, for example `spec.containers{web}: Container started`. The messages themselves no longer contain the container's name.

> [!warning] describe hides the most useful sentence
> For a waiting container, `kubectl describe pod` prints only the *reason*, for example `CreateContainerConfigError`. It does not print `state.waiting.message`. For conditions it prints only type and status, and not the reason or the message. While events exist, they usually repeat the text. When they have expired, only the object has it.

These two commands show what `describe` leaves out:

```bash
kubectl -n shop get pod web-7c9d8-abcde -o jsonpath='{range .status.conditions[*]}{.type}{"\t"}{.status}{"\t"}{.reason}{"\t"}{.message}{"\n"}{end}'
kubectl -n shop get pod web-7c9d8-abcde -o jsonpath='{range .status.containerStatuses[*]}{.name}{"\n  state: "}{.state}{"\n  last:  "}{.lastState}{"\n"}{end}'
```

For init containers and sidecars, use `initContainerStatuses` in the second one.

### Which log does `kubectl logs` show?

The kubelet chooses the instance from the container's status (`validateContainerLogStatus` in `pkg/kubelet/kubelet_pods.go`):

| State of the container | `kubectl logs` | `kubectl logs --previous` |
|---|---|---|
| Running, first run | The running instance | Error: `previous terminated container "web" in pod "..." not found` |
| Running again after a crash | The running instance | The crashed one |
| Waiting in `CrashLoopBackOff` | The last finished instance | The same one |
| Waiting, never ran | Error: `container "web" in pod "..." is waiting to start: ...` | Error as above |

So `--previous` matters in the seconds when a new instance is already running. By default, the kubelet keeps one dead instance per container (`--maximum-dead-containers-per-container`, default 1). Older runs exist only in your log system.

## Reading a pod's status

### The fields in order

Read them in this order. Each one narrows the search for the next.

| Field | Question | Read it like this |
|---|---|---|
| `metadata.deletionTimestamp` | Is it being deleted? | If set, everything else is about a shutdown |
| `spec.nodeName` | Has it a node? | Empty: scheduler. Set: kubelet |
| `status.phase` | Which part of life? | Coarse. `Failed` and `Succeeded` are final |
| `status.reason`, `status.message` | Did something end the *whole pod*? | Set for eviction, node rejection, node shutdown, deadline. Empty for an ordinary crash |
| `status.startTime` | Has the kubelet accepted it? | Node set but no start time: that kubelet has not acknowledged the pod |
| `status.conditions` | Which milestone was not reached? | See the next table |
| `status.initContainerStatuses` | Which entry blocks the start? | The first one that is not finished, or for a sidecar not `started` |
| `status.containerStatuses[].state` | What does the container do now? | `waiting.reason` and `waiting.message` |
| `status.containerStatuses[].lastState` | How did the previous run end? | `terminated.exitCode`, `reason`, `finishedAt` |
| `restartCount`, `started`, `ready` | Is it stable, started, accepting traffic? | A growing count matters more than a high one |
| `imageID` | Which image really runs? | The digest. A tag can have moved |
| `status.resources` | Which limits are applied? | Can differ from `spec` during an in-place resize |

### Conditions as milestones

| First condition that is `False` | Reason you will see | Go to |
|---|---|---|
| `PodScheduled` | `Unschedulable`, `SchedulingGated` or `SchedulerError` | Pending, not scheduled |
| `PodReadyToStartContainers` | `PodSandboxNotReady`, message for example `no pod sandbox exists` | Stuck before the sandbox |
| `Initialized` | `ContainersNotInitialized`, message `containers with incomplete status: [migrate]` | The named init container |
| `ContainersReady` | `ContainersNotReady`, message `containers with unready status: [web]` | The named container |
| `Ready`, while `ContainersReady` is `True` | `ReadinessGatesNotReady` | The controller of the readiness gate |

> [!info] Two traps in this table
> A pod without init containers has `Initialized: True` even before its sandbox exists, so do not take it as progress. And `DisruptionTarget: True` is not a milestone. It says that something decided to end this pod, and its reason says who. See "Evicted" below.

### How the STATUS column is calculated

The API server builds the column in `printPod` (`pkg/printers/internalversion/printers.go`). Later rules replace the result of earlier ones:

1. Start with `status.phase`.
2. If `status.reason` is set, use it (`Evicted`, `OutOfcpu`).
3. If the condition `PodScheduled` has the reason `SchedulingGated`, use that.
4. Go through the init containers. The first one that is not finished gives `Init:<reason>`, `Init:ExitCode:<n>`, `Init:Signal:<n>` or `Init:<i>/<n>`. Finished ones and started sidecars are skipped.
5. If no init container blocks, or `Initialized` is `True`, go through `status.containerStatuses` **from last to first**. Each waiting or terminated one replaces the text with its reason, so the first of them in the list wins. The kubelet sorts this list by container name, not by the order in your manifest.
6. If the result is `Completed` but a container still runs, it becomes `Running` when the pod is ready. Otherwise the reason of a failed container is used, or `NotReady`.
7. If `deletionTimestamp` is set and the phase is not final, use `Terminating`.

What follows from these rules:

| You see | It can also mean |
|---|---|
| `Error` or `ContainerStatusUnknown` on a pod that was evicted | Step 5 replaces the `Evicted` of step 2 as soon as a container has a terminated state. Read `status.reason` |
| `Evicted` or `OutOfcpu` | The pod was refused before any container started |
| `Init:CrashLoopBackOff` while the application works | A **sidecar** crashes. The application's own state does not replace the text while it runs normally |
| `Init:1/2` | One entry is behind you. It may be a running sidecar, not a finished init container |
| `Completed` or `Error`, but the pod does not go away | It is being deleted, and step 7 does not apply because the phase is final. Look for a finalizer |
| `NotReady` | One container has finished successfully and another one runs, but the pod is not ready |
| `Running` with READY `0/1` | Step 1 was never replaced. The process runs, nothing else is promised |

READY counts sidecars in both numbers. RESTARTS counts the init containers only while the pod initialises, and after that the containers plus the sidecars. More about phases and states is in [[02 - Pod Lifecycle, Probes and Termination]].

## Find your symptom

| STATUS or symptom | Section |
|---|---|
| Fewer pods than desired, none visible | The pod was never created |
| `Pending`, `SchedulingGated` | Pending, not scheduled |
| `Pending` with a node, `ContainerCreating`, `PodInitializing`, `Init:0/1` | Scheduled but not started |
| `ErrImagePull`, `ImagePullBackOff`, `InvalidImageName`, `ErrImageNeverPull`, `ImageInspectError`, `RegistryUnavailable`, `SignatureValidationFailed` | The image cannot be pulled |
| `CreateContainerConfigError`, `CreateContainerError`, `RunContainerError` | The container cannot be created or started |
| `CrashLoopBackOff`, `Error`, `Completed` again and again | CrashLoopBackOff |
| `OOMKilled`, exit code 137 | OOMKilled |
| `Evicted`, phase `Failed` | Evicted, preempted or shut down |
| `OutOfcpu`, `NodeAffinity`, `TopologyAffinityError`, `UnexpectedAdmissionError` and similar | Rejected by the node |
| `Terminating` | Terminating for ever |
| `Running`, READY `0/1` | Running but not ready |
| Ready, but no answer | Ready but unreachable |
| Rollout, StatefulSet, Job, CronJob or claim does not progress | The section with that name |

## The pod was never created

**Evidence.** `kubectl apply` succeeded, the workload exists, and it has too few pods. The owner has an event `FailedCreate` whose message ends with the API server's refusal. A ReplicaSet also gets the condition `ReplicaFailure: True` with the reason `FailedCreate`, and the Deployment controller copies this condition to the Deployment.

```bash
kubectl -n shop describe replicaset -l app=web
kubectl -n shop get deployment web -o jsonpath='{range .status.conditions[*]}{.type}{"\t"}{.reason}{"\t"}{.message}{"\n"}{end}'
```

| Owner | Event |
|---|---|
| ReplicaSet, Job | `FailedCreate`: `Error creating: <refusal>` |
| StatefulSet | `FailedCreate`: `Create Pod db-1 in StatefulSet db failed error: <refusal>` |
| CronJob, when the *Job* is refused | `FailedCreate`: `Error creating job: <refusal>` |
| DaemonSet | `FailedCreate` as for a ReplicaSet |

A bare Pod shows the same refusal directly as the error of `kubectl apply`.

**The words of each gate.** The part after `Error creating:` tells you who refused:

| Text | Who refused | Check | Why it works so |
|---|---|---|---|
| `pods "..." is forbidden: exceeded quota: <quota>, requested: ..., used: ..., limited: ...` | ResourceQuota: the total is used up | `kubectl -n shop describe quota` | [[11 - Multi-Tenancy]] |
| `... is forbidden: failed quota: <quota>: must specify limits.cpu for: web; ...` | ResourceQuota: a tracked value is missing in the pod | Add the value, or a LimitRange with a default | [[08 - Resource Requests, Limits and Quality of Service]] |
| `... is forbidden: status unknown for quota: ...` | The quota is new and not calculated yet | Wait. If it stays, look at the controller manager | Same |
| `... is forbidden: maximum memory usage per Container is 1Gi, but limit is 2Gi` | LimitRange | `kubectl -n shop describe limitrange` | Same |
| `... is forbidden: violates PodSecurity "restricted:latest": ...` | Pod Security admission. The text lists every violated rule | Labels of the namespace | [[06 - Pod Security - Security Contexts and Pod Security Standards]] |
| `admission webhook "<name>" denied the request: ...` | A webhook decided no | The owner of that webhook | [[05 - Admission Control, Webhooks and CEL Policies]] |
| `failed calling webhook "<name>": failed to call webhook: ...` | Nobody decided. The webhook did not answer, and its `failurePolicy` is `Fail` | The webhook's pods, Service and certificate | Same |
| `... is forbidden: ValidatingAdmissionPolicy '<policy>' with binding '<binding>' denied request: ...` | A policy written in CEL | The policy and its binding | Same |
| `... is forbidden: error looking up service account shop/<name>: ...` | The ServiceAccount does not exist | `kubectl -n shop get serviceaccount` | [[04 - Service Accounts and Workload Identity]] |
| `... is forbidden: no PriorityClass with name <name> was found` | The class does not exist | `kubectl get priorityclass` | [[04 - Priority and Preemption]] |
| `... is forbidden: pod rejected: RuntimeClass "<name>" not found` | The class does not exist | `kubectl get runtimeclass` | [[07 - Sandboxing and Runtime Security]] |

`denied the request` and `failed calling webhook` look alike and need opposite reactions. The first is a policy decision about your pod. The second is an outage of a cluster component, and every other team sees it too.

> [!tip] A warning at apply time is an early sign
> When a namespace has the `warn` label of Pod Security, applying a *Deployment* prints `Warning: would violate PodSecurity "...": ...`, although the Deployment is accepted. Enforcement happens later, on the Pods. Without that label you see nothing until you read the ReplicaSet.

**No event at all?** Then nobody tried. Check in this order: `spec.replicas` is 0, the Deployment is paused (`spec.paused`), the Job is suspended, `spec.managedBy` of a Job names a controller that is not installed, or the controller manager does not work ([[04 - The Built-in Controllers and the Cloud Controller Manager]]).

The controllers retry with growing pauses. After you fix the cause, the pods can take a while to appear.

## Pending, not scheduled

**Evidence.** Phase `Pending`, and `spec.nodeName` is empty. The condition `PodScheduled` tells you which case it is:

| `PodScheduled` | Meaning | Next step |
|---|---|---|
| Absent, no events | No scheduler has looked at the pod | Compare `spec.schedulerName` with the schedulers you run, then check the scheduler's Lease |
| Absent, `status.nominatedNodeName` set | A node was chosen, and the binding waits, usually for a volume | The claim |
| `False`, `SchedulingGated` | A gate in `spec.schedulingGates` is present. Message `Scheduling is blocked due to non-empty scheduling gates` | The controller that owns the gate |
| `False`, `SchedulerError` | An error, not a decision | The scheduler's log |
| `False`, `Unschedulable` | No node passed all filters | The message |

**Read the message like a sum.** A typical `FailedScheduling` message:

```text
0/3 nodes are available: 1 node(s) had untolerated taint(s), 2 Insufficient cpu. preemption: 0/3 nodes are available: 1 Preemption is not helpful for scheduling, 2 No preemption victims found for incoming pod.
```

- The first part counts nodes per reason. Each node stops at its **first** failing filter, so fixing one reason can reveal another one. A node with two problems reports only one. (One plugin can give several reasons for a node, for example CPU and memory together, so the numbers can add up to more than the number of nodes.)
- The part after `preemption:` says why evicting other pods would not help. `Preemption is not helpful for scheduling` means that the obstacle on those nodes is not another pod.
- If a check fails for the pod as a whole, there are no counts. The message then begins with, for example, `0/3 nodes are available: persistentvolumeclaim "data" not found.`
- The *event* is cut at 1024 characters. The message of the *condition* is complete. In a large cluster with many reasons, read the condition.

| Reason in the message | Likely cause, in order | Check | Mechanism |
|---|---|---|---|
| `Insufficient cpu`, `Insufficient memory`, `Insufficient <resource>` | Requests too high; cluster full; the device plugin is not running | `kubectl describe node`: `Allocatable` and `Allocated resources`. Compare **requests**, not usage | [[08 - Resource Requests, Limits and Quality of Service]] |
| `Too many pods` | The node's pod limit | `status.allocatable.pods` of the Node | [[08 - Scale Limits and Performance]] |
| `node(s) had untolerated taint(s)` | Dedicated or control plane nodes; a node that is not ready or under pressure | `kubectl get nodes -o custom-columns=NAME:.metadata.name,TAINTS:.spec.taints`. The message no longer names the taint | [[03 - Placement - Affinity, Taints and Topology Spread]] |
| `node(s) were unschedulable` | Nodes are cordoned | `kubectl get nodes`: `SchedulingDisabled` | [[10 - Disruptions, Eviction and Graceful Shutdown]] |
| `node(s) didn't match Pod's node affinity/selector` | Typo in a label, label missing on new nodes | `kubectl get nodes --show-labels` | [[03 - Placement - Affinity, Taints and Topology Spread]] |
| `node(s) didn't match pod anti-affinity rules`, `node(s) didn't satisfy existing pods anti-affinity rules` | More replicas than nodes; an existing pod forbids this one | The rules of both pods | Same |
| `node(s) didn't match pod topology spread constraints` | `maxSkew` cannot be met. With `(missing required label)`: the node lacks the topology label | Pods per zone | Same |
| `node(s) didn't have free ports for the requested pod ports` | `hostPort` is in use | Other pods with that port | [[01 - The Network Model and CNI]] |
| `persistentvolumeclaim "..." not found` | Wrong name or namespace | `kubectl -n shop get pvc` | [[02 - Persistent Volumes, Claims and Storage Classes]] |
| `pod has unbound immediate PersistentVolumeClaims` | The claim is stuck | Debug the claim, not the pod | Same |
| `node(s) didn't match PersistentVolume's node affinity` | The volume lives in another zone or on another node | `spec.nodeAffinity` of the volume | Same |
| `node(s) didn't find available persistent volumes to bind` | No matching volume can be reached from these nodes | The claim's class and the free volumes | Same |
| `node(s) did not have enough free storage` | The driver reports too little capacity | CSIStorageCapacity objects | [[03 - CSI and How Storage Drivers Work]] |
| `node(s) exceed max volume count` | Attach limit of the node | CSINode, `allocatable.count` | Same |
| `node(s) unavailable due to PersistentVolumeClaim with ReadWriteOncePod access mode already in-use by another pod` | Another pod holds the claim | Which pod uses it | [[02 - Persistent Volumes, Claims and Storage Classes]] |
| `cannot allocate all claims` | No node has free devices that match the ResourceClaim | ResourceSlices and other claims | [[08 - Devices, GPUs and Dynamic Resource Allocation]] |

The full list of filters is in [[02 - Scheduler Plugins One by One]]. The scheduler tries again when something relevant changes, so you do not have to delete the pod after a fix. If a node autoscaler should have added a node and did not, continue in [[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]].

## Scheduled but not started

**Evidence.** The phase is still `Pending`, but `spec.nodeName` is set. The STATUS column shows `Pending`, `ContainerCreating`, or for a pod with init containers `Init:0/1`. In the container states the reason is `ContainerCreating`, or `PodInitializing` when the pod has init containers. Both words are placeholders of the kubelet for "not started, no error recorded". They name no cause.

```mermaid
flowchart TD
  A{"status.startTime set?"} -- "no" --> A1["The kubelet has not acknowledged the pod: is the node Ready?"]
  A -- "yes" --> B{"PodReadyToStartContainers"}
  B -- "False" --> C{"Which event?"}
  C -- "FailedAttachVolume, FailedMount" --> C1["Volume"]
  C -- "FailedPrepareDynamicResources" --> C2["Device driver (DRA)"]
  C -- "NetworkNotReady" --> C3["No network plugin on this node"]
  C -- "FailedCreatePodSandBox" --> C4["Runtime or network plugin"]
  C -- "none" --> C5["A volume is not attached yet, or a mount hangs: kubelet log"]
  B -- "True" --> D{"Last event Pulling?"}
  D -- "yes" --> D1["A large image or a pull queue: wait and measure"]
  D -- "no" --> D2["An init container runs, or a postStart hook hangs"]
```

| Event | Message | Likely cause, in order | Check |
|---|---|---|---|
| `FailedMount` | `MountVolume.SetUp failed for volume "config" : configmap "web-config" not found` | Missing ConfigMap, Secret or key; wrong namespace | The object in the *pod's* namespace ([[09 - ConfigMaps, Secrets and the Downward API]]) |
| `FailedMount` | `MountVolume.MountDevice failed for volume ...`, often with `rpc error: code = ...` | The CSI driver on this node reports an error | Driver pod on **this** node ([[03 - CSI and How Storage Drivers Work]]) |
| `FailedAttachVolume` | `Waiting for detach for volume "pvc-..." Volume is already used by pod(s) web-7c9d8-xyz12` | A single-node volume used by a pod on another node, typically in a rolling update | That pod. Use `strategy: Recreate` or a StatefulSet |
| `FailedAttachVolume` | `Waiting for detach for volume "pvc-..." Volume is already exclusively attached to one node, waiting on detach before it can be attached to another node` | The old pod is gone, the detach is not finished | The VolumeAttachment and the old node |
| `FailedAttachVolume` | `AttachVolume.Attach failed for volume "pvc-..." : ...` | The storage system refuses | The text at the end |
| `NetworkNotReady` | `network is not ready: ...` | The network plugin is not installed or not running on the node | The plugin's DaemonSet pod on that node ([[01 - The Network Model and CNI]]) |
| `FailedCreatePodSandBox` | `Failed to create pod sandbox: ...`. With containerd, network errors contain `failed to setup network for sandbox` | No free pod address; plugin error; pause image missing | Text after the last colon, then the plugin's log |
| `FailedPrepareDynamicResources` | `Failed to prepare dynamic resources: ...` | The DRA driver on the node fails | The driver ([[08 - Devices, GPUs and Dynamic Resource Allocation]]) |
| `FailedCreatePodContainer` | `unable to ensure pod container exists: ...` | The pod's cgroup cannot be created | The kubelet and the node's cgroup setup ([[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]]) |
| `VolumePermissionChangeInProgress` | `Setting volume ownership for ...` | A recursive ownership change for `fsGroup` on a large volume | Wait, then use `fsGroupChangePolicy: OnRootMismatch` ([[01 - Volumes and Ephemeral Storage]]) |

Two notes on `FailedAttachVolume`. The text "Multi-Attach error", which many older guides tell you to search for, is not in v1.38.0. And the controller reports the "Waiting for detach" case only once for a volume and node, as long as it keeps running. After an hour the event is gone, and the pod still waits. `kubectl get volumeattachments` then shows where the volume is.

> [!warning] ContainerCreating without any event
> The kubelet waits up to 2 minutes and 3 seconds for the volumes of a pod. If the wait times out, it retries **without recording an event** (`SyncPod` in `pkg/kubelet/kubelet.go`). A mount call that returns an error gives `FailedMount`. Two cases give nothing: a mount call that does not return, and a volume that the attach/detach controller has not attached yet. The kubelet deliberately sends no event while it waits for the controller (`GenerateVerifyControllerAttachedVolumeFunc` in `pkg/volume/util/operationexecutor/operation_generator.go`). Search the kubelet's log on that node for `unmounted volumes=` and `unattached volumes=`. The line names the volumes.

If the condition is `True` and STATUS shows `Init:<something>`, the first unfinished init container is the subject. Read its log with `-c`. An init container that waits in a loop for another service is a frequent cause, and the real fault is then in that service ([[03 - Init Containers, Sidecars and Multi-Container Patterns]]). The kubelet's order of work is in [[02 - Kubelet Pod Startup and Shutdown - From Spec to Processes]].

## The image cannot be pulled

**Evidence.** `state.waiting.reason` is one of the reasons below. `ErrImagePull` and `ImagePullBackOff` are the same fault at two moments: just failed, and waiting for the next try. The wait begins at 10 seconds and doubles up to 300 seconds. While waiting, `state.waiting.message` contains the *previous* error as well, for example `Back-off pulling image "registry.example.com/web:1.4.3": ErrImagePull: ...`. The `BackOff` event contains only the first half, and it is of type `Normal`, so a filter for warnings does not show it. Read the `Failed` event or the message.

| Reason | Meaning | First check |
|---|---|---|
| `ErrImagePull`, `ImagePullBackOff` | The runtime returned an error | The table below |
| `InvalidImageName` | The name cannot be parsed. No request was sent | Capital letters, spaces, `https://`, an unfilled template variable |
| `ErrImageNeverPull` | `imagePullPolicy: Never`, and the image is not on the node, **or** the pod has not proved that it may use it | The policy, then the pull secret |
| `ImageInspectError` | The runtime could not answer whether the image exists | The runtime on that node |
| `RegistryUnavailable` | The runtime reported that the registry is unavailable | Registry and network |
| `SignatureValidationFailed` | The runtime rejected the signature | The signature policy ([[09 - Image and Supply Chain Security]]) |

For the general case, the text decides. The words come from the runtime, the registry and the network libraries, so take the left column as a pattern and not as an exact string:

| The error contains | Likely cause | Check that separates it |
|---|---|---|
| `not found` | Tag or repository does not exist, or was never pushed | Look the tag up in the registry |
| `pull access denied, repository does not exist or may require authorization` (containerd) | Missing or wrong credentials, or a typo in the repository. Registries often do not say which | Is `imagePullSecrets` set on the pod or its ServiceAccount? Does the Secret exist in **this** namespace? |
| `401`, `403` | Credentials expired or lack the permission | Age of the Secret, rights of the account |
| `429` | Rate limit of the registry | Do all nodes share one address? Use a mirror or authenticate |
| `no such host`, `i/o timeout`, `connection refused` | DNS, firewall or proxy, **from the node** | Test from the node, not from a pod: the runtime uses the node's DNS and network |
| `x509: ...` | The node does not trust the registry's certificate | The runtime's registry configuration ([[04 - Container Runtimes - CRI, containerd and runc]]) |
| `no match for platform in manifest` (containerd) | The image was not built for this CPU architecture | `kubectl get node -L kubernetes.io/arch` |
| `pull QPS exceeded` | The kubelet's own limit for pull requests | `registryPullQPS` ([[02 - Kubelet Pod Startup and Shutdown - From Spec to Processes]]) |

Three facts that explain odd cases:

- **A missing pull secret does not stop the pull.** The kubelet records `FailedToRetrieveImagePullSecret` with the text `Unable to retrieve some image pull secrets (...); attempting to pull the image may not succeed.`, and tries without it. If you see this event next to `ErrImagePull`, you have the cause.
- **It works on one node and not on another.** With `IfNotPresent`, a node that already has the image does not ask the registry. The tag may be gone for everybody else.
- **An image that is present can still be refused.** Since `KubeletEnsureSecretPulledImages` (beta, on by default since v1.35), a pod must hold credentials that worked for that image, unless it was preloaded.

If the container's image is fine and the reason is still `ImagePullBackOff`, look at `spec.volumes[].image`: image volumes are pulled in the same way.

After you fix the *registry side*, the next try can take up to five minutes. A new pod tries at once, because the wait belongs to the pod's UID.

## The container cannot be created or started

**Evidence.** The image is there (event `Pulled`), and `state.waiting.reason` is one of these. The kubelet's step gives the reason its name (`pkg/kubelet/kuberuntime/kuberuntime_container.go`):

| Reason | Step that failed | Typical message | Likely cause |
|---|---|---|---|
| `CreateContainerConfigError` | The kubelet builds the configuration. The runtime was not asked | `configmap "web-config" not found`, `secret "db" not found` | An object used in `env` or `envFrom` is missing |
| | | `couldn't find key DB_URL in ConfigMap shop/web-config` | The key is missing |
| | | `container has runAsNonRoot and image will run as root (pod: ..., container: web)` | The image has no user, or user 0. Set `runAsUser` or change the image |
| | | `container has runAsNonRoot and image has non-numeric user (app), cannot verify user is non-root (...)` | The image names its user. Set a number in `runAsUser` |
| `CreateContainerError` | CRI call `CreateContainer` | `failed to reserve container name ...` (containerd) | An earlier create call is still running: slow disk or overloaded runtime |
| `RunContainerError` | CRI call `StartContainer` | `... executable file not found in $PATH`, `permission denied`, `no such file or directory` | Wrong `command`; file not executable; a mount hides the program |
| `PostStartHookError` | The `postStart` hook | The hook's error | The event says only `PostStartHook failed` |

`CreateContainerConfigError` repairs itself. Create the missing object, and the kubelet goes on within about 15 seconds, without a new pod ([[09 - ConfigMaps, Secrets and the Downward API]]).

`RunContainerError` changes into `CrashLoopBackOff` after the first tries. containerd records such a start as a finished run with exit code **128** and the reason `StartError`, and puts the error into `lastState.terminated.message`. `kubectl logs` is empty, because the program never ran.

A ConfigMap that is missing gives different symptoms depending on how it is used: as a *volume* it is `ContainerCreating` with `FailedMount`, as a *variable* it is `CreateContainerConfigError`.

## CrashLoopBackOff

**Evidence.** `CrashLoopBackOff` is a waiting reason. It says that the container ended and the kubelet is pausing before the next start. It is never the cause. The cause is in `lastState.terminated`, the log of that run, and sometimes a `Killing` event.

```bash
kubectl -n shop get pod web-7c9d8-abcde -o jsonpath='{range .status.containerStatuses[*]}{.name}{"\t"}{.restartCount}{"\t"}{.lastState.terminated.exitCode}{"\t"}{.lastState.terminated.reason}{"\t"}{.lastState.terminated.startedAt}{"\t"}{.lastState.terminated.finishedAt}{"\n"}{end}'
kubectl -n shop logs web-7c9d8-abcde -c web --previous
```

```mermaid
flowchart TD
  A["CrashLoopBackOff"] --> K{"Killing event: failed liveness or startup probe?"}
  K -- "yes" --> K1["The kubelet stopped it. Fix the probe or its timing"]
  K -- "no" --> E{"lastState.terminated"}
  E -- "reason OOMKilled" --> E1["Memory: next section"]
  E -- "reason StartError, code 128" --> E2["The program never ran: read the message"]
  E -- "code 0, Completed" --> E3["The program finished. Wrong workload type, or it went to the background"]
  E -- "code 137, Error" --> E4["SIGKILL: grace period, or a hidden OOM kill"]
  E -- "code 126 or 127" --> E5["A shell could not run or find the command"]
  E -- "code 139 or 134" --> E6["Crash in native code"]
  E -- "code 255, Unknown" --> E7["The runtime lost the container: shim died or node rebooted"]
  E -- "1, 2 or another code" --> E8["The application decided to exit: read its log"]
```

Codes above 128 usually mean 128 plus a signal number: 134 is `SIGABRT`, 137 `SIGKILL`, 139 `SIGSEGV`, 143 `SIGTERM`. The full table is in [[02 - Pod Lifecycle, Probes and Termination]].

**Compare the two times.** `finishedAt` minus `startedAt` is the length of the run, and it separates causes well:

| The run lasts | Think of |
|---|---|
| Under a second | Command, configuration, missing file, missing permission |
| Always the same number of seconds | A timeout: a dependency at start, or a startup or liveness probe |
| Varies, longer under load | Memory, a bug in request handling, a liveness probe that is too strict |

**The probe case.** The event is `Killing` with `Container web failed liveness probe, will be restarted`, or `failed startup probe`. Before it come `Unhealthy` events with the reason for each failed check. The exit code is then only the consequence: 143 or 0 if the program stopped on the signal, 137 if it did not. If you look only at the exit code, you search for a crash that never happened.

**Exit code 0** with `restartPolicy: Always` is a loop too. The program did its work, or a start script put the server into the background and ended.

**No log?** The program wrote to a file, wrote nothing before it ended, or never ran. Set `terminationMessagePolicy: FallbackToLogsOnError`, so that the last lines are kept in the status. If you need a shell in the failing environment, copy the pod with another command (see "Tools" below).

The waits are 0, 10, 20, 40, 80, 160 and then 300 seconds, and they are reset after 10 minutes without a crash. While you test a fix, delete the pod instead of waiting, but save the evidence first.

## OOMKilled

**Evidence.** `state.terminated` or `lastState.terminated` has the reason `OOMKilled` and exit code 137. OOM means "out of memory": the kernel killed a process. The reason comes from the container runtime. It does not tell you **which** limit was reached:

| What ran out | Extra evidence | Likely cause | Fix |
|---|---|---|---|
| The container's own limit | Usage was close to `limits.memory` | Limit too low, a leak, files in a memory-backed `emptyDir`, a heap sized from the node's memory | Measure over time, then raise the limit or fix the program |
| The pod-level limit | The container was below its own limit. `spec.resources` of the pod is set | A neighbour in the same pod | Look at all containers of the pod |
| The whole node | A `SystemOOM` event on the **Node**: `System OOM encountered, victim process: ...`. Often several pods at the same time | Too much memory in use beyond the requests. The victim is not always the culprit | Correct requests, reserve memory for the system |
| All pods together (the `kubepods` cgroup) | Several victims, and **no** `SystemOOM` event | Same | Same |

```bash
kubectl get events -A --field-selector reason=SystemOOM
kubectl describe node node-1
```

Two traps:

- **137 with the reason `Error` can still be an OOM kill.** With the systemd cgroup driver, the cgroup can disappear before containerd has read the reason. The other explanation is a stop that exceeded the grace period. Only the kernel log of the node decides: `journalctl -k | grep oom-kill`.
- **Monitoring shows a low value before the kill.** The memory can grow faster than the sampling interval. A flat graph is no proof.

On cgroup v2 the whole container dies, also when only a child process used the memory. The kernel side is in [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]], sizing in [[08 - Resource Requests, Limits and Quality of Service]].

## Evicted, preempted or shut down

**Evidence.** The phase is `Failed`, and `status.reason` is set. This pod is finished. It will never start again, and it stays as a record until someone deletes it or the pod garbage collector does. A controller has normally created a replacement. The STATUS column may say `Error` or `ContainerStatusUnknown`, so ask for the field:

```bash
kubectl -n shop get pods --field-selector status.phase=Failed -o custom-columns='NAME:.metadata.name,NODE:.spec.nodeName,REASON:.status.reason,MESSAGE:.status.message'
```

| `status.reason` | Message begins with | Who and why | Likely fix |
|---|---|---|---|
| `Evicted` | `The node was low on resource: memory. Threshold quantity: ..., available: ....` | kubelet, node pressure. The message can add `Container web was using ..., request is ..., has larger consumption of memory.` | Raise the request to the real usage, find the large consumer on the node |
| `Evicted` | `Container web exceeded its local ephemeral storage limit "2Gi".` | kubelet, the pod's own limit | Write less, or raise the limit |
| `Evicted` | `Pod ephemeral local storage usage exceeds the total limit of containers ...` | Same, for the whole pod | Same |
| `Evicted` | `Usage of EmptyDir volume "cache" exceeds the limit "1Gi".` | Same, for a volume | Raise `sizeLimit`, or clean up |
| `Evicted` | `Pod was rejected: The node had condition: [DiskPressure].` | The pod arrived on a node that was already under pressure | See "Rejected by the node" |
| `Preempting` | `Preempted in order to admit critical pod` | kubelet, to make room for a critical pod | Capacity of the node |
| `Terminated` | `Pod was terminated in response to imminent node shutdown.` | kubelet, graceful node shutdown | Expected |
| `DeadlineExceeded` | `Pod was active on the node longer than the specified deadline` | kubelet, `activeDeadlineSeconds` of the *pod* | The deadline |

**Pods that are simply gone.** Most disruptions *delete* the pod, so no failed object remains. While it still exists, or if your tooling keeps old objects, the condition `DisruptionTarget` names the origin:

| Reason of `DisruptionTarget` | Origin | Event that may remain |
|---|---|---|
| `EvictionByEvictionAPI` | `kubectl drain`, a node autoscaler, or another client of the Eviction API | |
| `PreemptionByScheduler` | A pod with higher priority needed the room | `Preempted`: `Preempted by pod <UID> on node <node>` |
| `DeletionByTaintManager` | A `NoExecute` taint, for example a node that became unreachable | `TaintManagerEviction`: `Marking for deletion Pod shop/web-...` |
| `DeletionByPodGC` | The node no longer exists | |
| `TerminationByKubelet` | Node pressure, a critical pod, or node shutdown | The table above |

A pod evicted for its own storage limit does not get this condition. When neither object nor event is left, the audit log is the only record of who deleted the pod ([[03 - Events, Audit Logs and Tracing]]). The mechanisms are in [[10 - Disruptions, Eviction and Graceful Shutdown]].

## Rejected by the node

**Evidence.** The phase is `Failed` a moment after the pod was bound, no container ever started, and `status.message` begins with `Pod was rejected: `. The kubelet makes its own checks when a pod arrives. A warning event with the same reason is on the pod.

| `status.reason` | Meaning | Likely cause |
|---|---|---|
| `OutOfcpu`, `OutOfmemory`, `OutOfephemeral-storage`, `OutOfpods`, `OutOf<resource>` | `Node didn't have enough resource: cpu, requested: ..., used: ..., capacity: ...` | `spec.nodeName` was set by hand, a second scheduler, or a race after a restart |
| `NodeAffinity` | The node does not match `nodeSelector` or the required affinity | Labels of the node changed, then the kubelet restarted |
| `NodePorts`, `NodeName`, `TaintToleration` | A host port is taken; wrong node; a `NoExecute` taint | As for `OutOf...` |
| `TopologyAffinityError`, `SMTAlignmentError`, `EmptyPodSharedPoolError` | CPUs, memory or devices cannot be aligned as the node's policy demands | The scheduler does not know these policies ([[07 - Node Resource Managers - CPU, Memory and Topology]]) |
| `UnexpectedAdmissionError` | `Allocate failed due to ..., which is unexpected`, often from a device plugin | The device plugin on that node |
| `Evicted` | The node has a pressure condition | Disk or memory of the node |
| `NodeShutdown` | `Pod was rejected as the node is shutting down.` | Expected during a shutdown |
| `SysctlForbidden` | `forbidden sysctl: "..." not allowlisted` | `allowedUnsafeSysctls` of the kubelet |
| `AppArmor` | `Cannot enforce AppArmor: ...` | Profile or AppArmor missing on the node |
| `PodOSNotSupported`, `PodOSSelectorNodeLabelDoesNotMatch` | Wrong operating system | `spec.os`, labels |
| `PodFeatureUnsupported` | `Pod requires node features that are not available: ...` | An older or differently configured kubelet |
| `VolumeAttachmentLimitExceeded` | `Node has reached its volume attachment limit, rejecting pod. ...` | The driver's reported limit is too high or out of date. This one comes later than the others, after the wait for the volumes |

**One is a race, many are a pattern.** The kubelet does not try again. A controller creates a new pod, the scheduler may choose the same node, and the kubelet rejects it again. That gives dozens of failed pods in a few minutes. In that case cordon the node, so that the scheduler looks elsewhere, and then find the disagreement between scheduler and kubelet. The order of the checks is in [[02 - Kubelet Pod Startup and Shutdown - From Spec to Processes]].

## Terminating for ever

**Evidence.** `metadata.deletionTimestamp` is set and lies in the past. `kubectl describe` then shows `Status: Terminating (lasts 25m)`. Four fields separate the causes:

```bash
kubectl -n shop get pod web-7c9d8-abcde -o jsonpath='{.metadata.deletionTimestamp}{"\t"}{.metadata.deletionGracePeriodSeconds}{"\t"}{.metadata.finalizers}{"\t"}{.status.phase}{"\t"}{.spec.nodeName}{"\n"}'
kubectl get node node-1
```

| `deletionGracePeriodSeconds` | Phase | Node | Waiting for | What to do |
|---|---|---|---|---|
| Above 0 | Not final | Ready, and the timestamp is in the future | Nothing is wrong: the grace period runs | Wait |
| Above 0 | Not final | Ready, timestamp passed | The runtime cannot stop a container. Look for the event `FailedKillPod` | Kubelet and runtime log. A process in uninterruptible sleep (state `D`) points to storage |
| Above 0 | `Succeeded` or `Failed` | Ready | A volume cannot be unmounted | Kubelet log: `mounted volumes=` ([[03 - CSI and How Storage Drivers Work]]) |
| Above 0 | Not final | **Not Ready** | The kubelet, which alone can confirm the stop | The node, see below |
| 0 | Any | Any | A finalizer | The controller that owns it |

When the phase is final, STATUS does not say `Terminating` but `Completed` or `Error`.

**Finalizer.** The name tells you the owner. `batch.kubernetes.io/job-tracking` belongs to the Job controller. If the controller is gone for good, you can remove the finalizer, and with it you skip the clean-up that it was protecting. The removal is a normal update. The documentation describes the case in which an admission webhook refuses it, and then the webhook has to be repaired first. See [[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]].

**Unreachable node.** The pod was deleted by the taint eviction controller after its toleration ended, and the kubelet cannot answer. Nobody knows whether the containers still run. Bring the node back, or make sure that the machine is off and then either delete the Node object or set the `node.kubernetes.io/out-of-service` taint. The times are in [[05 - Node Lifecycle, Heartbeats and Failure Handling]].

> [!danger] Force deletion does not stop anything
> `kubectl delete pod NAME --grace-period=0 --force` removes the object from the API. It does not wait for the kubelet, and it does not prove that the process has ended. For a StatefulSet, a second pod with the same name and the same volume can then start while the first still writes. The documentation says that in normal operation there is never a need to force delete a StatefulSet pod. Force deletion also does nothing against a finalizer.

## Running but not ready

**Evidence.** Phase `Running`, READY for example `0/1`, and `Ready: False`. Read the condition's reason first. `ContainersNotReady` names the containers in its message. `ReadinessGatesNotReady` names the gate.

| Event `Unhealthy`, message | Likely cause, in order | Check |
|---|---|---|
| `Readiness probe failed: HTTP probe failed with statuscode: 404` | Wrong path | Path in the probe and in the application |
| `... statuscode: 503` | The application says that it is not ready, usually because of a dependency | The application's log |
| `... connection refused` | Wrong port, not listening yet, or **listening only on `127.0.0.1`** | Listening addresses inside the pod |
| `... context deadline exceeded`, `... Client.Timeout exceeded` | Slower than `timeoutSeconds` (default 1 s), often through CPU throttling | Time the endpoint. Look at throttling ([[08 - Resource Requests, Limits and Quality of Service]]) |
| `Readiness probe errored and resulted in ... state: ...` | The probe itself could not run, for example a missing command | The command in the image |
| `Startup probe failed: ...` | Readiness has not even begun | The startup budget |
| No event, `started: false` | A startup probe is still within its budget, or a `postStart` hook runs | `periodSeconds` x `failureThreshold` |
| No event at all, `Ready: False`, all containers ready | A readiness gate | The controller that sets the condition |

The pod is not ready if **one** sidecar is not ready. A message `containers with unready status: [proxy]` sends you to the sidecar, not to the application.

**Test the probe the way the kubelet does.** It connects from the node to the *pod IP*. `kubectl port-forward` ends inside the pod and also reaches a server on `127.0.0.1`, so it can work while the probe fails. Use another pod or the node.

**All pods became not ready at the same time?** Either they share a dependency in their readiness check, or the node is in trouble. When a node stops reporting, the node lifecycle controller sets `Ready` to `False` on its pods and records `NodeNotReady` with the text `Node is not ready`. The probes had nothing to do with it. Probe design is in [[02 - Pod Lifecycle, Probes and Termination]].

## Ready but unreachable

If the pod is `Ready`, the workload part of the search is almost over. Three checks belong here:

1. **Is the pod in the Service?** `kubectl -n shop get endpointslices -l kubernetes.io/service-name=web`. No address means that the Service's selector does not match the pod's labels, or the pod is not ready.
2. **Is the port right?** The port in the EndpointSlice must be the port on which the process listens. A named `targetPort` that matches no container port gives an endpoint without that port.
3. **Does the pod answer on its own IP**, from another pod in the cluster? If yes, the problem is in the Service, in DNS or in the path from the client. If no, it is in the process or in a NetworkPolicy.

From here on, follow [[05 - Troubleshooting Cluster Networking]]. The mechanisms are in [[04 - Services and EndpointSlices]] and [[10 - Network Policies]].

## A Deployment rollout is stuck

**Evidence.** `kubectl rollout status` waits or ends with `error: deployment "web" exceeded its progress deadline`. The conditions of the Deployment say how far it got:

| Condition | Reason | Meaning |
|---|---|---|
| `Progressing: True` | `ReplicaSetUpdated` | It moves, or it stopped less than `progressDeadlineSeconds` (default 600) ago |
| `Progressing: False` | `ProgressDeadlineExceeded` | No progress for that time. Kubernetes only **reports** this. It does not roll back and does not stop trying |
| `Progressing: Unknown` | `DeploymentPaused` | `spec.paused` is `true` |
| `Progressing: False` | `ReplicaSetCreateError` | The new ReplicaSet was refused |
| `ReplicaFailure: True` | `FailedCreate` | Pods are refused. See "The pod was never created" |
| `Available: False` | `MinimumReplicasUnavailable` | Too few pods are available *now* |

Then compare the ReplicaSets, because the stuck side can be the new one or the old one:

| `kubectl get rs` shows | The problem is | Continue with |
|---|---|---|
| No new ReplicaSet | Paused, template unchanged, or the controller does not work | The Deployment's `spec` and `observedGeneration` |
| New: CURRENT below DESIRED | Creation is refused | "The pod was never created" |
| New: READY below CURRENT | The new pods | The pod's own symptom |
| New: all ready, old pods stay | `minReadySeconds` still runs | Wait |
| Strategy `Recreate`: old at 0, no new pods | An old pod is still terminating | "Terminating for ever" |

Common causes that hide well:

- **The surge pod does not fit.** With `maxUnavailable: 0`, no old pod is removed before a new one is available. If the cluster has no room, or a `hostPort` or anti-affinity rule allows one pod per node, the rollout waits for ever.
- **The volume.** With a single-node volume, the new pod waits in `ContainerCreating` for the old one, and the old one waits for the new one to become ready. This is a deadlock by configuration.
- **A completed rollout does not go back.** After `NewReplicaSetAvailable`, pods that fail later do not cause `ProgressDeadlineExceeded`. Alert on `Available` or on the replica counts.

`kubectl rollout undo` is the fastest repair if the previous version was healthy. See [[04 - ReplicaSets and Deployments]].

## A StatefulSet is stuck

**Evidence.** Fewer pods than `spec.replicas`, or `status.currentRevision` and `status.updateRevision` differ for a long time. A StatefulSet has **no** progress deadline and no condition that reports a failed rolling update. When it waits for a pod, it records no event. The waiting is visible only in the controller's log at verbosity 4.

1. List the pods. Find the **lowest ordinal** that is missing, not ready or terminating. With the default `OrderedReady`, everything above it waits.
2. If the pod exists, treat it like any other pod with that symptom.
3. If it does not exist, read the events of the StatefulSet: `FailedCreate` with `Create Pod db-1 in StatefulSet db failed error: ...`, or `Create Claim data-db-1 for Pod db-1 in StatefulSet db failed error: ...`.
4. Look at the claims. A pod keeps its claim for life, so a volume in a zone without a usable node holds exactly this ordinal.

| Pattern | Cause | Fix |
|---|---|---|
| Only `db-0` exists, and it waits for its peers | Readiness needs a quorum, and the peers are created only after readiness | `podManagementPolicy: Parallel`, or report ready earlier |
| A broken update, reverted, still stuck | The controller waits for the broken pod to become ready before it does anything else. This is a documented known issue | Revert the template, **then delete the broken pod** |
| The update does nothing | `partition` too high, or strategy `OnDelete` | Lower it, or delete the pods yourself |
| One ordinal is `Terminating` on a dead node | The controller never runs two pods with one identity | Repair or fence the node |

Do not try to help by force deleting. See the warning above, [[05 - StatefulSets]] and [[06 - Running Stateful Workloads]].

## A Job never finishes, or keeps retrying

**Evidence.** Neither `Complete` nor `Failed` is `True`. Look at the counters, then at the pods:

```bash
kubectl -n shop get job report -o jsonpath='{.status}'
kubectl -n shop get pods -l batch.kubernetes.io/job-name=report
```

| What you find | Cause | Check or fix |
|---|---|---|
| A pod is `Pending` or in `ImagePullBackOff` | This is not a failure for the Job. It does not count against `backoffLimit`, and the Job waits for ever | Fix the pod. Set `activeDeadlineSeconds` |
| A pod is `Running`, and the work is done | Another container still runs, often a proxy in `spec.containers` | Make it a native sidecar |
| No active pod, `failed` above 0 | The pause between tries: 10 s, 20 s, 40 s, up to 10 minutes | Calculate the pause. No event announces it |
| No pods, condition `Suspended: True` | `spec.suspend: true` | Resume it. A queue system such as Kueue does this on purpose |
| No pods, no status, no events | `spec.managedBy` names an absent controller | [[07 - Jobs and CronJobs]] |
| `SuccessCriteriaMet` or `FailureTarget`, but not `Complete` or `Failed` | A pod is still terminating | "Terminating for ever" |
| `FailedCreate` events | The pods are refused | "The pod was never created" |
| Pods succeed, and the Job goes on | `succeeded` is below `completions` | Compare the two |

If the Job has failed, the reason of the condition `Failed` names the limit that was reached: `BackoffLimitExceeded` (`Job has reached the specified backoff limit`), `DeadlineExceeded` (`Job was active longer than specified deadline`), `PodFailurePolicy`, `FailedIndexes` or `MaxFailedIndexesExceeded`. The *cause* is in the pods.

With `restartPolicy: OnFailure`, the pod is deleted when the Job fails, and its log goes with it. With `Never`, the failed pods stay. For debugging, use `Never`.

`kubectl wait --for=condition=complete` does not return when the Job fails. It waits until its own timeout.

## A CronJob does not run

**Evidence.** `status.lastScheduleTime` is old or empty. Go through the controller's own order of checks (`syncCronJob` in `pkg/controller/cronjob/cronjob_controllerv2.go`):

| # | Check | Evidence on the CronJob |
|---|---|---|
| 1 | Is `spec.timeZone` valid? | Event `UnknownTimeZone` |
| 2 | Is `spec.suspend` `true`? | **No event.** `kubectl get cronjob` shows `SUSPEND True` |
| 3 | Can the schedule be parsed? | Event `UnparseableSchedule` |
| 4 | Is a scheduled time due? | `lastScheduleTime`, and the time zone: without `timeZone`, the zone of the controller manager counts |
| 5 | Is it later than `startingDeadlineSeconds`? | A dropped run is usually silent. `MissSchedule` is not reliable |
| 6 | Does an earlier run still exist, with `concurrencyPolicy: Forbid`? | Event `JobAlreadyActive`, `status.active` not empty |
| 7 | Was the Job refused? | Event `FailedCreate`: `Error creating job: ...` |

The most common finding is number 6: one hanging Job blocks all later runs. Give the Job an `activeDeadlineSeconds`.

If a Job was created, the CronJob has done its part. Continue with the Job. See [[07 - Jobs and CronJobs]].

## A PersistentVolumeClaim stays Pending

**Evidence.** The first event on the claim names the component that has to act next.

| Event on the claim | Message begins with | Meaning | Next step |
|---|---|---|---|
| `WaitForFirstConsumer` | `waiting for first consumer to be created before binding` | Normal. No pod uses the claim yet | Create the pod |
| `WaitForPodScheduled` | `waiting for pod web-... to be scheduled` | The pod is stuck for another reason | Debug the **pod** |
| `FailedBinding` | `no persistent volumes available for this claim and no storage class is set` | No class, no default class, no free volume | Set or mark a class |
| `FailedBinding` | `volume "..." already bound to a different claim.` | `volumeName` points to a used volume | Another volume |
| `VolumeMismatch` | `Cannot bind to requested volume "...": ...` | Size, class or access mode does not fit | The end of the message |
| `ProvisioningFailed` | `storageclass.storage.k8s.io "fast" not found` | The class does not exist | `kubectl get storageclass` |
| `ProvisioningFailed` | Another text, often `rpc error` | The storage system refused: quota, zone, parameters | The driver's own words at the end |
| `ExternalProvisioning`, again and again | `Waiting for a volume to be created either by the external provisioner '...' or manually by the system administrator.` | The provisioner does not react | Is its controller pod running? Does its name equal `provisioner` in the class? |
| None, `spec.volumeName` is set | | A volume of that name does not exist | `kubectl get pv` |

Pod and claim can point at each other: the pod says `pod has unbound immediate PersistentVolumeClaims`, the claim says `WaitForPodScheduled`. Trust the **more specific** one. With `Immediate` binding the claim must be repaired. With `WaitForFirstConsumer` the scheduler has to find a node first. A pod with a preset `spec.nodeName` never passes the scheduler, so such a claim waits for ever. The binding rules are in [[02 - Persistent Volumes, Claims and Storage Classes]].

## Tools: kubectl debug

`kubectl exec` runs a program that is *already in the image*, in a container that *already runs*. When one of these is not true, `kubectl debug` has three forms. The first form uses a feature of the API. The other two only create ordinary Pods.

| Form | What it creates | Use it when | Leaves behind |
|---|---|---|---|
| `kubectl debug POD --image=...` | An **ephemeral container** in the running pod | The pod runs, the image has no tools | An entry in the pod, until the pod is deleted |
| `kubectl debug POD --copy-to=NAME ...` | A **new pod** with changes | The container crashes at once, or you want to change the command or image | The copy |
| `kubectl debug node/NAME --image=...` | A **new pod on the node** | You need the node's view: logs, processes, network | The pod `node-debugger-<node>-<suffix>` |

### An ephemeral container in the pod

```bash
kubectl -n shop debug -it web-7c9d8-abcde --image=registry.example.com/debug-tools:1.0 --target=web --profile=restricted
```

kubectl reads the pod, adds an entry to `spec.ephemeralContainers`, and sends a patch to the subresource `pods/ephemeralcontainers`. The kubelet pulls the image and starts the container in the existing sandbox. kubectl waits until it runs and attaches.

What you have inside:

- **Network:** the same as the application. `127.0.0.1` is the pod's own loopback.
- **Processes:** those of the container named by `--target`. Without `--target` you see only your own, unless the pod sets `shareProcessNamespace`. The runtime must support this.
- **Files:** your own image. The application's files are reachable under `/proc/<pid>/root`, if your user and capabilities allow it. The pod's volumes are **not** mounted. `--custom` can add a mount.

Limits:

- It cannot be changed, removed or restarted. If it ends, add another one.
- `ports`, `resources`, probes, lifecycle hooks and `subPath` mounts are refused. What it uses counts for the pod, so a large capture file can cause an eviction.
- Static pods do not support it (`static pods do not support ephemeral containers`).
- `--target` needs a **running** container. With containerd, the error is `container "..." is not running - in state ...`. For a crash loop, use a copy.
- It works while init containers still run or fail. The kubelet starts ephemeral containers first, for exactly this purpose. It does not help before the sandbox exists.

The design is in KEP-277. The authors first considered an extension of `exec` that brings its own image, and rejected it because a query string cannot describe a whole container. They also chose a separate subresource, because administrators asked for close control over who may do this.

### A copy with changes

```bash
kubectl -n shop debug web-7c9d8-abcde -it --copy-to=web-debug --container=web -- sh
kubectl -n shop debug web-7c9d8-abcde -it --copy-to=web-debug --image=registry.example.com/debug-tools:1.0
```

The first command starts the same image with a shell in place of the program. This is the best tool for a crash loop: same configuration, same mounts, but the container stays up and you start the program by hand. The second adds a container beside the original ones.

| Property of the copy | Default |
|---|---|
| Owner | None. No controller manages it |
| Labels, annotations | Removed (`--keep-labels`, `--keep-annotations` keep them) |
| Probes of the app containers | Removed (`--keep-liveness`, `--keep-readiness`, `--keep-startup`) |
| Init containers | **Kept, and they run again** (`--keep-init-containers=false` removes them) |
| Node | Chosen again by the scheduler. `--same-node` keeps `nodeName` and bypasses it |
| Process namespace | Shared between the containers |
| ServiceAccount, Secrets, volumes | **The same as the original** |

> [!warning] A copy is a second instance of your application
> It has the same identity, the same credentials and the same volumes. An unchanged container in it consumes from the same queue and writes to the same database. The init containers, for example a schema migration, run once more. A `ReadWriteOnce` volume can keep the copy in `ContainerCreating`.

> [!warning] A copy made only with --set-image keeps its labels
> `kubectl debug POD --copy-to=NAME --set-image=web=...` with nothing else returns before the profile is applied, so labels, annotations and probes stay (derived from `generatePodCopyWithDebugContainer` in `debug.go`). The Service then sends real traffic to the copy when it is ready. The ReplicaSet adopts it as well, because its selector matches and it has no owner, finds one pod too many and deletes one. To change the image of a container and lose the labels, write `--container=web --image=...` instead.

`--replace` deletes the original with a grace period of 0. Do not use it for anything that needs a clean shutdown.

### A pod on the node

```bash
kubectl debug node/node-1 -it --image=registry.example.com/debug-tools:1.0
```

The pod gets `spec.nodeName` directly, a toleration for every taint and `restartPolicy: Never`. So it works on a cordoned or tainted node. It needs a working kubelet, so it does not help on a node that is down. It is created in your **current namespace**, whose Pod Security level must allow host access.

With the default profile, the node's root filesystem is at `/host`, and the container shares the node's network, process and IPC namespaces. It is **not** privileged, so `chroot /host` fails. Use `--profile=sysadmin` for that. Alternatives for the next step are in [[06 - Troubleshooting Clusters and Nodes]].

### Profiles: what each one grants

`--profile` decides the security settings of the debug container. The default is `general`. This table was read from `staging/src/k8s.io/kubectl/pkg/cmd/debug/profiles.go`:

| Profile | Ephemeral container | Copy | Node |
|---|---|---|---|
| `general` (default) | Adds `SYS_PTRACE` | Adds `SYS_PTRACE` | Host namespaces, `/host`, no extra capabilities |
| `baseline` | No security context | Container's security context removed | **No** host namespaces, **no** `/host` |
| `restricted` | `runAsNonRoot`, drops `ALL`, no privilege escalation, seccomp `RuntimeDefault` | Same | Same, and no host access |
| `netadmin` | Adds `NET_ADMIN`, `NET_RAW` | Same | Same, with host namespaces, **no** `/host` |
| `sysadmin` | `privileged: true` | Same | Privileged, host namespaces, `/host`. On a Windows node a HostProcess container |
| `legacy` | Nothing | Removes only the labels | Host namespaces, `/host`. Deprecated, planned for removal in v1.39 |

How to choose:

- **In a namespace with an enforced level, name the matching profile.** Baseline does not allow `SYS_PTRACE`, so the default profile is refused there. And Pod Security evaluates the *whole* pod: if the application itself violates the level, no profile helps.
- **`restricted` needs an image with a numeric non-root user.** Otherwise the ephemeral container waits with `container has runAsNonRoot and image will run as root`. kubectl prints this as a warning and keeps waiting.
- **Capabilities need root inside the container.** If the pod sets `runAsUser` to another user, an added capability has no effect. kubectl warns about this and suggests a custom profile.
- **`baseline` and `restricted` make a node debug pod almost useless.** It runs on the node, but sees nothing of it.

A **custom profile** (`--custom=FILE`, stable) is a partial container spec that is merged on top. It cannot change `name`, `image`, `command`, `lifecycle` or `volumeDevices`. This one mounts an existing volume of the pod and runs as a chosen user:

```yaml
securityContext:
  runAsUser: 10001
volumeMounts:
  - name: data
    mountPath: /debug/data
    readOnly: true
```

### What it means for security

| Action | Permission needed | What it amounts to |
|---|---|---|
| Ephemeral container | `get`, `list` and `watch` on `pods`, `patch` on `pods/ephemeralcontainers`, `create` on `pods/attach` | Running code inside a running pod: its network position, and with a target its memory and environment |
| Copy | The same on `pods` plus `create`, `create` on `pods/attach` | Running any command with the pod's ServiceAccount and Secrets |
| Node pod | `get` on `nodes`, and the permissions for a copy, in a namespace that allows privileged pods | With `sysadmin`, root on the node |

The default roles `edit` and `admin` do not contain `pods/ephemeralcontainers`. They do contain `create` on `pods`, so the other two forms are limited only by admission. This is why the Pod Security level of a namespace matters more than who knows the command. See [[03 - Authorization and RBAC]], [[06 - Pod Security - Security Contexts and Pod Security Standards]] and [[01 - The Kubernetes Threat Model and Attack Paths]].

A narrow role for a debugging group, as the documentation suggests:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: debug-ephemeralcontainers
rules:
  - apiGroups: [""]
    resources: ["pods/ephemeralcontainers"]
    verbs: ["patch", "update"]
```

Bind it for a limited time, and record the use in the audit log. Your own webhooks and policies must match `pods/ephemeralcontainers` explicitly, or they do not see these containers ([[05 - Admission Control, Webhooks and CEL Policies]]).

## Common wrong turns

| Wrong turn | Why it misleads | Better |
|---|---|---|
| Deleting the pod first | The status, the last exit code and soon the events are gone. If the fault is in the template, the new pod has it too | Save the YAML and the events, then delete |
| Starting with the logs | A pod that is `Pending`, creating or pulling has none | Status, conditions, events, then logs |
| Debugging `CrashLoopBackOff` | It is a pause, not a fault | `lastState.terminated`, and the `Killing` event |
| Reading only STATUS | It is one text for many facts, and one container hides another | The fields |
| Trusting the phase | A crash loop is normally `Running`. A pod on a dead node still says `Running` | `Ready`, restart count, node |
| "No events, so nothing happened" | Events expire after an hour, and some waits never send one, such as a hanging mount or a waiting StatefulSet | Conditions, then component logs |
| Comparing requests with *usage* on the node | The scheduler does not look at usage | `Allocated resources` in `kubectl describe node` |
| Raising the memory limit after every 137 | 137 is only SIGKILL. It can be a liveness probe or a long shutdown | Check the reason and the `Killing` event |
| Raising the limit after `Evicted` | Node pressure compares usage with the **request** | Correct the request |
| Editing the pod or the ReplicaSet | The owner reverts it or replaces the pod | Change the object at the top |
| Searching in the pod when it does not exist | The error is on the owner | `describe` the ReplicaSet, Job or StatefulSet |
| Testing a probe with `port-forward` | It reaches `127.0.0.1` inside the pod. The kubelet does not | Call the pod IP |
| Testing a registry from inside a pod | The node pulls images, with the node's DNS, proxy and certificates | Test on the node |
| Force deleting whatever is `Terminating` | It hides an unknown state, and can start a second writer | Find out which of the four waits it is |
| Removing finalizers as a routine | The clean-up that they protect does not happen | Repair the controller |
| Comparing your manifest with what you expect | Defaults, webhooks, a LimitRange or an autoscaler may have changed it | Read the stored object |
| Changing three things at once | You do not learn which one helped | One change, one observation |

## Worked examples

> [!info] These examples are illustrative
> They were built by applying the rules in the v1.38.0 source code to invented objects. Nothing was captured from a cluster. Names, hashes and numbers are examples.

### Example 1: from the status block to the STATUS column

A shortened status of a pod with an init container `migrate`, a sidecar `proxy` and an app container `web`:

```yaml
status:
  phase: Running
  conditions:
    - {type: PodScheduled, status: "True"}
    - {type: PodReadyToStartContainers, status: "True"}
    - {type: Initialized, status: "True"}
    - {type: ContainersReady, status: "False", reason: ContainersNotReady, message: "containers with unready status: [web]"}
    - {type: Ready, status: "False", reason: ContainersNotReady, message: "containers with unready status: [web]"}
  initContainerStatuses:
    - name: migrate
      restartCount: 0
      state: {terminated: {exitCode: 0, reason: Completed}}
    - name: proxy
      restartCount: 0
      started: true
      ready: true
      state: {running: {startedAt: "2026-12-28T10:00:05Z"}}
  containerStatuses:
    - name: web
      restartCount: 4
      started: false
      ready: false
      state:
        waiting:
          reason: CrashLoopBackOff
          message: back-off 1m20s restarting failed container=web pod=web-7c9d8-abcde_shop(0f3c)
      lastState:
        terminated:
          exitCode: 1
          reason: Error
          startedAt: "2026-12-28T10:01:30Z"
          finishedAt: "2026-12-28T10:01:31Z"
```

**The column.** `migrate` ended with 0 and is skipped. `proxy` has started and is skipped, but it counts as ready. No init entry blocks. `web` is waiting, so the text becomes `CrashLoopBackOff`. READY is 1 of 2, because the sidecar is in both numbers. RESTARTS is 0 + 4 = 4.

```text
NAME              READY   STATUS             RESTARTS      AGE
web-7c9d8-abcde   1/2     CrashLoopBackOff   4 (20s ago)   111s
```

**The diagnosis.** The phase says `Running`, which is useless. The run lasted one second and ended with code 1, so the program itself gave up during its start. Not memory (no `OOMKilled`), and not a probe (too short, and no `Killing` event). The next command is `kubectl logs --previous -c web`. The next start comes at least 80 seconds after 10:01:31.

**Now the reverse:** `web` runs and is ready, and `proxy` crashes. Step 4 of the calculation sets `Init:CrashLoopBackOff`. In step 5, `web` is running and replaces nothing. The column shows an init problem while the application serves requests.

### Example 2: a rollout that stops without a broken pod

`web` has 3 replicas with a CPU request of 500m each. The namespace has a quota `compute` with `requests.cpu: 2`, and another workload uses 400m. The Deployment has the defaults. You change the image.

1. The Deployment controller allows 1 surge pod (25% of 3, rounded up) and 0 unavailable (rounded down). It creates a new ReplicaSet with 1 replica.
2. The ReplicaSet controller creates a pod. The quota has 3 x 500m + 400m = 1900m in use. With 500m more it would be 2400m, above 2000m. The API server answers 403.
3. The ReplicaSet gets the event `FailedCreate` and the condition `ReplicaFailure: True`. The Deployment gets the same condition.
4. No old pod is removed, because no new one is available. The three old pods serve on.
5. 600 seconds after the last progress, `Progressing` becomes `False` with `ProgressDeadlineExceeded`.

What you see at each level:

| Level | Observation | Conclusion |
|---|---|---|
| Pods | 3 of 3 ready, all with the old hash | Nothing wrong here |
| `kubectl rollout status` | Stays at `0 out of 3 new replicas have been updated...` | The new ReplicaSet has no pod |
| New ReplicaSet | DESIRED 1, CURRENT 0 | Creation refused |
| Its events | `Error creating: pods "web-5d9f7-..." is forbidden: exceeded quota: compute, requested: requests.cpu=500m, used: requests.cpu=1900m, limited: requests.cpu=2` | The cause, with all numbers |

Possible repairs: a larger quota, a smaller request, or `maxSurge: 0` with `maxUnavailable: 1`, which frees 500m before it asks for 500m.

### Example 3: one message, three problems

```text
0/6 nodes are available: 1 node(s) were unschedulable, 2 Insufficient memory, 3 node(s) had untolerated taint(s).
```

The part after `preemption:` is left out here. Six nodes: one is cordoned, two have no room, three have a taint. The pod is meant for the three tainted nodes. You add the toleration, and the next message is:

```text
0/6 nodes are available: 1 node(s) were unschedulable, 5 Insufficient memory.
```

The toleration worked. The three nodes now get past the taint filter and fail at the next one. The pod asks for more memory than any of the five can still give. Nothing became worse, although the number behind `Insufficient memory` grew.

### Example 4: ContainerCreating and silence

`node-1` lost power. A pod with a `ReadWriteOnce` volume was replaced by a new one on `node-2`. You look at it 90 minutes later. The new pod is in `ContainerCreating`, and `describe` prints `Events: <none>`.

| Time after binding | What happens | What you can see |
|---|---|---|
| 0 s | The kubelet on `node-2` accepts the pod and waits for the volume | `startTime` set, event `Scheduled` |
| A moment later | The attach/detach controller finds the volume attached to `node-1` and reports it once | `FailedAttachVolume`: `Waiting for detach for volume "pvc-..." Volume is already used by pod(s) ...` |
| 123 s | The kubelet's wait ends. The error goes to its log only | Nothing new |
| About 133 to 138 s | The next wait begins (10 to 15 s after an error), and so on for ever | Nothing new |
| 60 minutes | Both events expire | Nothing at all |

What remains is enough. `PodReadyToStartContainers` is `False` with the message `no pod sandbox exists`, so the pod is stuck before the sandbox. A failing runtime or network plugin would repeat its `FailedCreatePodSandBox` event with every attempt, so there would be a fresh one. That leaves the volumes. `kubectl get volumeattachments` shows the volume attached to `node-1`, and `kubectl get node node-1` shows why it is not released. The repair is on the old node, not on the new pod ([[05 - Node Lifecycle, Heartbeats and Failure Handling]]).

### Example 5: three containers with exit code 137

| | A | B | C |
|---|---|---|---|
| `reason` | `OOMKilled` | `Error` | `Error` |
| Event before the end | None | `Container web failed liveness probe, will be restarted` | None. The pod was being deleted |
| Time from that event to `finishedAt` | | 30 s | 30 s after the DELETE |
| Conclusion | A memory limit | The program hung and ignored SIGTERM, then SIGKILL after the grace period | It does not handle SIGTERM |
| Fix | Memory | The hang, or the probe | A signal handler |

The number is the same three times. The reason, the neighbouring event and the 30 seconds (the default grace period) tell the cases apart. If all three clues are missing, read the node's kernel log.

## Good practice

- **Save the evidence before you act.** Rule of thumb: two commands, `kubectl get pod NAME -o yaml` and `kubectl events --for pod/NAME`, written to a file, take five seconds. Test it: after your next incident, check whether you can still prove the cause.
- **Ship events and logs out of the cluster.** Rule of thumb: events live one hour and logs die with the pod, so an incident at night leaves nothing for the morning ([[01 - Logging]], [[03 - Events, Audit Logs and Tracing]]).
- **Set `terminationMessagePolicy: FallbackToLogsOnError`**, if the logs hold no secrets. Documented: with this policy the end of the log becomes the termination message when a container fails and wrote none (at most 2048 bytes or 80 lines). The cause of a crash then stays in the pod's status.
- **Give every Job an `activeDeadlineSeconds`.** Rule of thumb: without it, a pending or hanging pod is never reported as a failure.
- **Agree on debugging access before the incident.** Decide who may add ephemeral containers, in which namespace node debug pods may run, and which image is approved. Test it with each profile that your namespaces enforce.
- **Keep one debug image** in your own registry, pinned by digest, with a numeric non-root user. Rule of thumb: an image from the internet is the wrong thing to start with the identity of a production pod.
- **Clean up.** Documented: delete debugging pods when you are finished. Node debug pods carry the label `app.kubernetes.io/managed-by=kubectl-debug`, so you can find them.
- **Prefer `rollout undo` over live diagnosis** when users are affected. The broken ReplicaSet can be examined later in a copy.

## Failure modes

These are failures of the *investigation*. The failures of the workloads are the sections above.

| Symptom | Cause | Fix |
|---|---|---|
| `kubectl describe` shows `CreateContainerConfigError` and no explanation | It does not print the waiting message, and the event has expired | Read `state.waiting.message` with `-o yaml` |
| `previous terminated container "web" in pod "..." not found` | The container has not restarted, or the pod is new | Read the current log. For older pods, use the log system |
| `cannot patch resource "pods/ephemeralcontainers"` | The role lacks the subresource | Grant `patch` and `update` on it, to a small group |
| `kubectl debug` refused with `violates PodSecurity "baseline:latest": ...` | The default profile adds `SYS_PTRACE` | `--profile=baseline` |
| Refused although the profile matches | The pod itself violates the level | A copy in a namespace with another level |
| `kubectl debug` hangs, with a warning about `runAsNonRoot` | The debug image runs as root under `restricted` | An image with a numeric user, or `runAsUser` in a custom profile |
| `ps` shows only your own processes | No `--target`, or the runtime does not support it | Add `--target`, or set `shareProcessNamespace` in a copy |
| Added capabilities have no effect | The pod runs as a non-root user | `runAsUser: 0` in a custom profile, if policy allows it |
| `chroot /host` fails in a node debug pod | The default profile is not privileged | `--profile=sysadmin` |
| `/host` is missing in a node debug pod | Profile `baseline`, `restricted` or `netadmin` | `general` or `sysadmin` |
| A node debug pod is refused | The current namespace enforces Baseline or Restricted | A namespace that is meant for this |
| The copy receives user traffic, or a pod of the ReplicaSet disappears | The copy has the labels: `--keep-labels`, or only `--set-image` | Delete the copy. Use `--container` with `--image` |
| The copy stays in `ContainerCreating` | Its `ReadWriteOnce` volume is attached to another node | `--same-node`, or a copy without the volume |
| The fault does not appear in the copy | Probes are removed, the start is new, the node is another one | Keep the probes, use `--same-node` |

## Debugging

### The first two minutes

A fixed sequence for any workload. Everything here only reads:

```bash
kubectl config current-context
kubectl -n shop get deployment,statefulset,job,cronjob,replicaset,pod,pvc -o wide
kubectl -n shop events
kubectl -n shop describe pod web-7c9d8-abcde
kubectl -n shop get pod web-7c9d8-abcde -o yaml
kubectl -n shop logs web-7c9d8-abcde --all-containers --prefix
kubectl -n shop logs web-7c9d8-abcde -c web --previous
kubectl get nodes -o wide
```

`kubectl events` sorts by time. Older guides use `kubectl get events --sort-by=.lastTimestamp`, but events from the scheduler use a newer format without `lastTimestamp`, so they end up in the wrong place.

### Views across the cluster

```bash
kubectl get pods -A --field-selector status.phase=Pending -o wide
kubectl get pods -A --field-selector status.phase=Failed -o custom-columns='NS:.metadata.namespace,NAME:.metadata.name,NODE:.spec.nodeName,REASON:.status.reason'
kubectl events -A --types=Warning
kubectl get pods -A -o custom-columns='NS:.metadata.namespace,NAME:.metadata.name,DELETED:.metadata.deletionTimestamp,FINALIZERS:.metadata.finalizers' | grep -v '<none> *<none>$'
```

The last command lists the pods that are being deleted or have a finalizer, whatever STATUS says.

### When the API has no answer

| Question | Where |
|---|---|
| Why is a volume not mounted? | kubelet log: `unmounted volumes=` |
| What failed in the last sync? | kubelet log: `Error syncing pod, skipping` |
| What does the runtime think? | `crictl ps -a`, `crictl inspect` on the node |
| Who was killed by the kernel? | `journalctl -k`, search `oom-kill` |
| Why does the StatefulSet wait? | kube-controller-manager log at verbosity 4: `StatefulSet is waiting for Pod` |
| Who deleted the pod? | Audit log |

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Default profile of `kubectl debug` | `legacy` ("Debug Running Pods") | `general` (`staging/src/k8s.io/kubectl/pkg/cmd/debug/debug.go`) | Without a flag you get `SYS_PTRACE`, which Baseline refuses. This file uses the behaviour of the program, because the kubectl reference is generated from it |
| Meaning of `Pending` | "it can not be scheduled onto a node" ("Debug Pods"). "Pod Lifecycle" includes the time for image downloads | The phase stays `Pending` until all containers have been started once (`getPhase` in `pkg/kubelet/kubelet_pods.go`) | Look at `spec.nodeName` before you blame the scheduler |
| STATUS `Unknown` | Pods on an unreachable node enter `Terminating` or `Unknown` ("Force Delete StatefulSet Pods", "Debug a StatefulSet") | The column shows `Unknown` only for the pod reason `NodeLost`. Nothing in v1.38.0 calls the function that sets it (`pkg/controller/util/node/controller_utils.go`; derived by searching for callers) | Expect `Running` with `Ready: False`, then `Terminating` |
| Misspelled fields | They are silently ignored, and `--validate` gives a schema message ("Debug Pods") | `kubectl apply` validates strictly by default and fails with `strict decoding error: unknown field "..."` | You see a typo at once, unless another client created the object |
| Container events | `Created container nginx` ("Debug Running Pods") | `Container created` and `Container started`. The name is in the event's field path (`pkg/kubelet/kuberuntime/kuberuntime_container.go`) | Adjust searches and alerts |
| Scheduler message | `failed to fit in any node`, `fit failure on node (...)` ("Debug Running Pods") | `0/N nodes are available: ...`, without node names (`pkg/scheduler/framework/types.go`) | The message has counts. For one node, use `kubectl describe node` |
| `Init:N/M` | N init containers have completed ("Debug Init Containers") | Started sidecars are counted in N, and all init entries in M (`printers.go`) | `Init:1/2` can mean that nothing has completed |
| Labels of a copy | KEP-1441: labels and probes are stripped from copies, so that they get no traffic. The task page does not mention labels | True for all profiles except `legacy`, which keeps the probes. With only `--set-image`, no profile is applied at all (`debug.go`) | See the warning in the tools section |

## Checklist

- [ ] I know which object is wrong, and I have compared its `observedGeneration` with its `generation`.
- [ ] I looked at the owner when a pod was missing.
- [ ] I read conditions and waiting *messages*, not only what `describe` prints.
- [ ] I checked whether one pod, one node or everything is affected.
- [ ] For a restart, I know the exit code, the reason, the length of the run, and whether a probe caused it.
- [ ] For a failed pod, I read `status.reason` and `status.message`.
- [ ] For `Terminating`, I know which of the grace period, the volume, the node or a finalizer it waits for.
- [ ] I saved the YAML and the events before I deleted anything.
- [ ] I know which debug profile each of my namespaces accepts.
- [ ] I removed the debugging pods.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Collect the symptoms.** Goal: connect words with causes. Produce six broken pods: an impossible CPU request, a missing ConfigMap as a volume, the same ConfigMap as a variable, a wrong image tag, a command that does not exist, and a readiness probe on a wrong port. Observe for each one the first `False` condition, the waiting reason, and what `describe` does not show.
2. **Hide one failure behind another.** Goal: understand the STATUS column. Build a pod with a sidecar and two app containers, and let them fail one at a time and then together. Predict STATUS, READY and RESTARTS before you look.
3. **Lose the evidence.** Goal: learn what survives. Let a container crash, wait until the events have expired, and then find the cause from the object alone. Repeat it with `terminationMessagePolicy: FallbackToLogsOnError`.
4. **Debug under a policy.** Goal: know your tools before you need them. In a namespace that enforces Restricted, try each form of `kubectl debug` with each profile. Observe which requests are refused, which containers start, and what you can see from inside.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Debug Pods: `/docs/tasks/debug/debug-application/debug-pods/`
- Debug Running Pods: `/docs/tasks/debug/debug-application/debug-running-pod/`
- Debug Init Containers: `/docs/tasks/debug/debug-application/debug-init-containers/`
- Determine the Reason for Pod Failure: `/docs/tasks/debug/debug-application/determine-reason-pod-failure/`
- Debug Services: `/docs/tasks/debug/debug-application/debug-service/`
- Debug a StatefulSet: `/docs/tasks/debug/debug-application/debug-statefulset/`
- Force Delete StatefulSet Pods: `/docs/tasks/run-application/force-delete-stateful-set-pod/`
- Debugging Kubernetes Nodes With Kubectl: `/docs/tasks/debug/debug-cluster/kubectl-node-debug/`
- Ephemeral Containers: `/docs/concepts/workloads/pods/ephemeral-containers/`
- Share Process Namespace between Containers in a Pod: `/docs/tasks/configure-pod-container/share-process-namespace/`
- Pod Lifecycle: `/docs/concepts/workloads/pods/pod-lifecycle/`
- Images: `/docs/concepts/containers/images/`

Kubernetes Enhancement Proposals:

- KEP-277: Ephemeral Containers
- KEP-1441: kubectl debug

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/printers/internalversion/printers.go` (STATUS, READY, RESTARTS)
- `staging/src/k8s.io/kubectl/pkg/describe/describe.go`, `staging/src/k8s.io/kubectl/pkg/cmd/debug/debug.go` and `profiles.go`
- `pkg/kubelet/kubelet.go`, `pkg/kubelet/kubelet_pods.go`, `pkg/kubelet/active_deadline.go`, `pkg/kubelet/status/generate.go` and `status_manager.go`, `pkg/kubelet/events/event.go`
- `pkg/kubelet/images/types.go`, `image_manager.go` and `helpers.go`, `pkg/kubelet/kuberuntime/kuberuntime_container.go`, `kuberuntime_manager.go` and `security_context_others.go`
- `pkg/kubelet/lifecycle/predicate.go` and `handlers.go`, `pkg/kubelet/cm/admission/errors.go`, `pkg/kubelet/cm/topologymanager/topology_manager.go`, `pkg/kubelet/sysctl/allowlist.go`, `pkg/kubelet/preemption/preemption.go`, `pkg/kubelet/nodeshutdown/nodeshutdown_manager.go`
- `pkg/kubelet/eviction/eviction_manager.go` and `helpers.go`, `pkg/kubelet/oom/oom_watcher_linux.go`, `pkg/kubelet/prober/prober.go`, `pkg/kubelet/volumemanager/volume_manager.go`
- `pkg/volume/util/operationexecutor/`, `pkg/controller/volume/attachdetach/reconciler/reconciler.go`, `pkg/controller/volume/persistentvolume/pv_controller.go`
- `pkg/scheduler/schedule_one.go`, `pkg/scheduler/framework/types.go`, `pkg/scheduler/framework/preemption/`, `pkg/scheduler/framework/plugins/`
- `pkg/controller/controller_utils.go`, `pkg/controller/deployment/`, `pkg/controller/statefulset/`, `pkg/controller/job/job_controller.go`, `pkg/controller/cronjob/cronjob_controllerv2.go`, `pkg/controller/tainteviction/taint_eviction.go`, `pkg/controller/podgc/gc_controller.go`, `pkg/controller/util/node/controller_utils.go`
- `staging/src/k8s.io/apiserver/pkg/admission/` (webhook, policy and quota messages), `plugin/pkg/admission/limitranger/admission.go`, `staging/src/k8s.io/pod-security-admission/admission/admission.go`, `pkg/quota/v1/evaluator/core/pods.go`
- `pkg/apis/core/validation/validation.go` (ephemeral containers), `plugin/pkg/auth/authorizer/rbac/bootstrappolicy/policy.go` (default roles)
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)

Other projects:

- containerd: the GitHub repository `containerd/containerd` at tag v2.4.4, `internal/cri/server/helpers.go`, `container_start.go`, `container_create.go` and `sandbox_run.go`, `core/remotes/docker/resolver.go`, `core/images/image.go`

## Self-check questions

1. A Deployment wants 3 pods and has 2. No pod looks unhealthy. Which object do you read, and which two places on it carry the reason?
2. `kubectl describe pod` shows `Waiting`, `CreateContainerConfigError`, and no events. Where is the cause?
3. A pod is `Pending`. Which single field decides whether you continue with the scheduler or with the kubelet?
4. STATUS shows `Init:CrashLoopBackOff`, and the application answers requests. What is happening?
5. A pod has been in `ContainerCreating` for ten minutes and has no event except `Scheduled`. What does the missing event tell you?
6. A container restarted with exit code 137. Name three causes and the evidence that separates them.
7. A pod shows `Completed`, has a `deletionTimestamp` from an hour ago, and does not disappear. What do you look at?
8. You want to look into a crash-looping container whose image has no shell. Why does an ephemeral container with `--target` not help, and what does?

> [!success]- Answers
> 1. The new ReplicaSet (`describe`). Its events have the reason `FailedCreate`, and its condition `ReplicaFailure` has the same text for longer than the events live.
> 2. In `status.containerStatuses[].state.waiting.message`. `describe` prints only the reason, so use `-o yaml` or `jsonpath`.
> 3. `spec.nodeName`. Empty means that no node was bound. Set means that the kubelet on that node is responsible.
> 4. A sidecar is crashing. Sidecars are listed among the init containers, and a running app container does not replace the text.
> 5. The network plugin and the runtime would have reported an error, and so would a mount that failed. A volume that is not attached yet, or a mount call that hangs, reports nothing. The kubelet's log names the volume. (Also check `status.startTime`: if it is empty, the kubelet has not seen the pod.)
> 6. An OOM kill: reason `OOMKilled`, or the kernel log. A liveness probe: a `Killing` event that names it, about one grace period earlier. A shutdown that ignored SIGTERM: the run ended one grace period after the deletion.
> 7. `metadata.finalizers` and `deletionGracePeriodSeconds`. The phase is final, so STATUS no longer says `Terminating`. With a grace period of 0 it waits for a finalizer, otherwise probably for a volume.
> 8. The target must be running, and in the pause between restarts it is not. Make a copy with `--copy-to` that replaces the command. If the image has no shell at all, give that container a debug image with `--container` and `--image`, or add a debug container beside it.

**Next:** [[05 - Troubleshooting Cluster Networking]]
