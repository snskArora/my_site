#kubernetes #workloads #operations

# Disruptions, Eviction and Graceful Shutdown

> [!abstract] What you will learn
> - The difference between voluntary and involuntary disruptions, and why only a part of the voluntary ones can be controlled.
> - How a PodDisruptionBudget is calculated, how the Eviction API spends it, and what it does not protect against.
> - The settings that block a node drain forever, and the ones that do not protect anything.
> - What `kubectl cordon` and `kubectl drain` do, call by call.
> - How the kubelet evicts pods when a node runs short of memory, disk or process IDs, and in which order.
> - How seven ways of losing a pod compare: who acts, whether a budget counts, how much time the pod gets, and when its replacement starts.
> - What graceful node shutdown does, and why it is off until you configure it.
> - How to combine readiness, `preStop`, connection draining and the grace period into a rollout without failed requests.

## Summary

A pod is not permanent. It is removed when somebody updates the application, when a node is repaired, when a node runs out of memory, or when a machine dies. The documentation calls these events **disruptions**. This file is about surviving them.

Six ideas carry most of the weight:

1. **"Eviction" is a word for several mechanisms.** The Eviction API is a polite request that can be refused. The kubelet's node-pressure eviction is an emergency measure that cannot. They share a name and almost nothing else.
2. **A PodDisruptionBudget guards one door.** It is checked by the Eviction API. A rolling update, a scale-down, a plain delete, a lost node and the kubelet all go through other doors.
3. **A budget counts ready pods, not running ones.** An application that is already broken has no budget left. By default, its broken pods can then block the repair of the node.
4. **Eviction removes first and replaces afterwards.** Nothing starts a new pod before the old one leaves. With one replica, a drain is therefore an outage, or it does not finish.
5. **Under pressure, the kubelet looks at usage above the request first**, and at priority second. An honest memory request is the best protection.
6. **Stopping without errors is a matter of timing.** Traffic has to stop arriving before the process stops listening, and open work has to finish before the grace period ends.

The steps inside one pod after a deletion are in [[02 - Pod Lifecycle, Probes and Termination]]. This file describes Kubernetes v1.38.0.

## Voluntary and involuntary disruptions

| | Voluntary | Involuntary |
|---|---|---|
| Cause | A person or a controller decided it | A failure that nobody chose |
| Examples in the documentation | Draining a node for repair, upgrade or scale-down; deleting a Deployment; updating its pod template; deleting a pod by accident | Hardware failure, deleted virtual machine, kernel panic, network partition, eviction because the node is out of resources |
| Can it wait? | Yes, if the tool asks first | No |
| Your defence | A PodDisruptionBudget, plus a clean shutdown | Several replicas on different nodes and zones, and correct resource requests |

Two consequences follow.

**Voluntary does not mean controlled.** Deleting a pod is voluntary, and no budget is consulted. A budget only works if the person or tool that causes the disruption uses the Eviction API.

**The two kinds share one account.** An involuntary disruption cannot be prevented by a budget, but it counts against it. If a node with one replica has just died, a drain of a second node has to wait. That is the purpose: planned work should not add to unplanned damage.

The documentation also names the reason for this design. It separates two roles. The application owner knows how many replicas must stay up. The cluster administrator knows which node must go. The budget is the interface between them, so that neither has to know the other's work.

## PodDisruptionBudgets

A **PodDisruptionBudget** (PDB) is a namespaced object in `policy/v1`. It selects pods by label and states how many of them must stay, or how many may be missing.

```yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: web
  namespace: shop
spec:
  maxUnavailable: 1
  unhealthyPodEvictionPolicy: AlwaysAllow
  selector:
    matchLabels:
      app: web
```

| Field | Meaning |
|---|---|
| `selector` | Which pods in this namespace are covered. An empty selector (`{}`) matches every pod in the namespace. A missing selector matches none. |
| `maxUnavailable` | The most pods that may be unavailable after the eviction. A number or a percentage. |
| `minAvailable` | The fewest pods that must still be available after the eviction. A number or a percentage. |
| `unhealthyPodEvictionPolicy` | What to do with pods that run but are not ready: `IfHealthyBudget` (the behaviour if the field is not set) or `AlwaysAllow` |

You can set only one of `minAvailable` and `maxUnavailable`. The documentation recommends `maxUnavailable`, because it follows changes in the number of replicas by itself. All of this has been stable for years: PDBs since v1.21, the policy field since v1.31.

### How the budget is calculated

The **disruption controller**, a loop in `kube-controller-manager`, watches PDBs and pods. For each PDB it writes four numbers into `status`:

| Status field | How it is found (derived from `pkg/controller/disruption/disruption.go`) |
|---|---|
| `expectedPods` | The sum of `spec.replicas` of the controllers that own the selected pods. If `minAvailable` is a plain number, it is simply the count of selected pods. |
| `desiredHealthy` | `minAvailable`, or `expectedPods - maxUnavailable`, never below 0 |
| `currentHealthy` | Selected pods with the condition `Ready` = `True`, that are not terminating and not already approved for eviction |
| `disruptionsAllowed` | `currentHealthy - desiredHealthy`, never below 0. It is also 0 if `expectedPods` is 0. |

`kubectl get pdb` shows the last one as ALLOWED DISRUPTIONS. The condition `DisruptionAllowed` repeats it in words, with the reason `SufficientPods`, `InsufficientPods` or `SyncFailed`.

Four details matter in practice:

- **The base is the desired count, not the existing one.** The controller follows the pod's owner reference up to the Deployment, StatefulSet, ReplicaSet or ReplicationController, or to a custom resource with a `scale` subresource. Suppose 3 of 10 pods could never be created. `expectedPods` is still 10, so the missing pods count as unavailable.
- **Ready is enough.** The budget does not look at `minReadySeconds`. A Deployment may still call a new pod "not available" while the PDB already counts it as healthy. (Derived from `countHealthyPods` in `pkg/controller/disruption/disruption.go`, which tests only the `Ready` condition.)
- **Extra pods add room.** During a rollout with a surge pod, `currentHealthy` can be above `spec.replicas`, and more evictions are allowed.
- **Scaling up closes the budget for a while.** If a Deployment goes from 4 to 10 replicas with `maxUnavailable: 1`, `desiredHealthy` becomes 9 at once. Until 10 pods are ready, no eviction is allowed. (Derived from the same file: `expectedPods` is read from the owner's `spec.replicas`, not from the pods that exist.)

### Rounding

Both percentages round **up** to the next whole pod. This has opposite effects. For `minAvailable` it is strict, and for `maxUnavailable` it is generous. The table shows the allowed disruptions when all pods are ready (my arithmetic from the documented rule).

| Replicas | `maxUnavailable: 1` | `maxUnavailable: 25%` | `minAvailable: 75%` | `minAvailable: 2` |
|---|---|---|---|---|
| 1 | 1 | 1 | **0** | **0** |
| 2 | 1 | 1 | **0** | **0** |
| 3 | 1 | 1 | **0** | 1 |
| 5 | 1 | 2 | 1 | 3 |
| 7 | 1 | 2 | 1 | 5 |
| 10 | 1 | 3 | 2 | 8 |

"25% may be missing" and "75% must be there" sound the same. For three replicas, the first lets a drain proceed and the second blocks it forever. The column `minAvailable: 2` shows the other danger of fixed numbers: with 10 replicas it permits 8 evictions at the same time.

> [!info] Rounding differs between objects
> A PDB rounds `maxUnavailable` up. A Deployment rounds the field of the same name down ([[04 - ReplicaSets and Deployments]]). Do not carry a number from one to the other without checking.

### Budgets that allow nothing

A budget with zero allowed disruptions is legal. The documentation says it directly: with `maxUnavailable: 0`, `minAvailable: 100%`, or `minAvailable` equal to the number of replicas, you cannot successfully drain a node that runs one of those pods. The drain never completes.

Sometimes this is a wish: "talk to me before you move my database". More often it is an accident. These are the usual ways to get there:

| Configuration | Why nothing is allowed |
|---|---|
| `minAvailable: 1` with one replica | 1 - 1 = 0 |
| `minAvailable: 2`, and the autoscaler goes down to 2 | 2 - 2 = 0. It worked during the day and blocks at night. |
| `minAvailable: 75%` with up to three replicas | Rounding, see above |
| `maxUnavailable` or any percentage, for pods without a controller | Such pods add nothing to `expectedPods`. The documentation allows only a whole-number `minAvailable` here. |
| `maxUnavailable` or any percentage, for the pods of a Job or a DaemonSet | These kinds have no `scale` subresource. The controller cannot find a total and reports `SyncFailed` (derived from the source). A whole-number `minAvailable` works. |
| Two PDBs that match the same pod | The Eviction API refuses with an error, whatever the numbers say |

### Pods that are running but not ready

Here is a common deadlock. A new version crashes at its start. The pods are `Running`, but none is ready. The administrator wants to drain the node. The budget says that the application is already below its minimum, so no pod may go. The broken pods, which serve nobody, hold the node.

`unhealthyPodEvictionPolicy` decides this case:

| Policy | A running pod that is not ready can be evicted |
|---|---|
| `IfHealthyBudget` (default) | Only if the application is not disrupted: `currentHealthy` is at least `desiredHealthy` |
| `AlwaysAllow` | Always. The pod is considered disrupted already. |

Ready pods are protected by the budget in both cases. Pods in the phase `Pending`, `Succeeded` or `Failed` are never protected by it.

The documentation recommends `AlwaysAllow`, so that a misbehaving application cannot stop a drain. Why is it not the default? KEP-3017 gives two reasons. The behaviour of a stable API must not change. And some users rely on the strict form to protect data: an unready database pod may hold the only copy of something that has not been replicated yet. The KEP adds that a PDB is not a safe tool for that purpose. So the honest rule is: `AlwaysAllow` for everything that keeps its state elsewhere, and a deliberate decision for storage systems.

> [!warning] One replica, `maxUnavailable: 1`, and the pod is not ready
> By the documented rule, this pod can be evicted: 0 healthy pods is "at least" the 0 that are required. In v1.38.0 the API server refuses, because the code also demands that `desiredHealthy` is greater than 0. The drain then hangs on a broken pod with a budget that looks permissive. The same happens whenever `desiredHealthy` is 0 and no pod is ready. `AlwaysAllow` avoids it.

### What a PDB does not protect against

| Event | Is the budget checked? |
|---|---|
| `kubectl drain`, and other tools that use the Eviction API | Yes |
| `kubectl delete pod`, deleting the Deployment | No |
| Rolling update of a Deployment, StatefulSet or DaemonSet | No. Missing pods still count against the budget. |
| Scaling down, by hand or by an autoscaler | No |
| Preemption by the scheduler | Best effort. The scheduler prefers other victims, but goes ahead if there are none. |
| Deletion because of a `NoExecute` taint, for example on an unreachable node | No |
| Node-pressure eviction by the kubelet | No |
| Graceful node shutdown | No (derived from the source) |
| Crash, failed liveness probe, node failure | No |

The documentation puts it like this: a budget does not truly guarantee that the number of pods will always be up. It only limits voluntary evictions.

## The Eviction API

### The request

An eviction is a POST to the `eviction` subresource of a pod. The body is a small `Eviction` object, which is not stored.

```yaml
apiVersion: policy/v1
kind: Eviction
metadata:
  name: web-7c9d8-abcde
  namespace: shop
```

It may carry `deleteOptions`, for example a different grace period. The caller needs the verb `create` on `pods/eviction`. The default ClusterRoles `edit` and `admin` include it. Because it is a separate permission, you can allow a tool to evict pods without allowing it to delete them.

### What the API server does

```mermaid
flowchart TD
  A["POST pods/NAME/eviction"] --> B{"Pod finished, Pending or already terminating?"}
  B -- "yes" --> Z["Set DisruptionTarget, delete the pod"]
  B -- "no" --> C{"How many PDBs match?"}
  C -- "none" --> Z
  C -- "two or more" --> E["500: not supported"]
  C -- "one" --> D{"Pod ready?"}
  D -- "no, and the policy lets it go" --> Z
  D -- "yes, or the policy says no" --> F{"disruptionsAllowed above 0?"}
  F -- "no" --> G["429: would violate the budget"]
  F -- "yes" --> H["Write the PDB status: allowed - 1, name in disruptedPods"]
  H --> Z
```

(Derived from `pkg/registry/core/pod/storage/eviction.go`.)

After approval, the eviction is an ordinary graceful deletion. The API server sets `deletionTimestamp`, the kubelet runs `preStop` and sends the stop signal, and `terminationGracePeriodSeconds` is respected.

| Answer | Meaning | What a client should do |
|---|---|---|
| Success | The pod is being deleted. It has not stopped yet. | Wait until the object is gone |
| 429 Too Many Requests | The budget does not allow it now, or the API server limits your request rate | Try again later |
| 500 Internal Server Error | A misconfiguration, typically more than one matching PDB | Stop, and repair the PDBs |

A refusal contains a readable cause, for example `The disruption budget web needs 2 healthy pods and has 2 currently`.

### Why two drains cannot overspend

Two administrators drain two nodes in the same second. Each node has one pod of the same application, and `disruptionsAllowed` is 1. Why do they not both succeed?

The API server does not only read the budget. It *spends* it, by writing the lower number to the PDB's status **before** it deletes the pod. The write includes the `resourceVersion` that was read. If another request changed the PDB in between, the write fails with a conflict, and the server reads and checks again. Only one of the two can take the last unit.

The name in `status.disruptedPods` closes a second gap. The controller learns about the deletion through its watch, with a short delay. If it recalculated in that moment, it would count the approved pod as healthy and give the unit back. So it skips the pods listed there. If a listed pod has not been marked for deletion within 2 minutes, the controller assumes that the deletion failed and counts the pod again.

The design fails on the safe side. If the controller has not yet processed a changed PDB (`observedGeneration` is behind), the answer is 429. If it cannot calculate, it sets the allowed number to 0.

## Cordon and drain

### Cordon

`kubectl cordon NODE` sets `spec.unschedulable: true` on the Node object, and nothing else. The control plane adds the taint `node.kubernetes.io/unschedulable` with the effect `NoSchedule`. Running pods stay. The scheduler places no new pods there, unless they tolerate the taint, as DaemonSet pods do. A pod with `spec.nodeName` set directly bypasses the scheduler and starts anyway. `kubectl uncordon` reverses it.

### Drain

`kubectl drain NODE` is a client program, not a server feature. The cluster has no object that says "this node is being drained" by default. If you interrupt the command, the node stays cordoned and the remaining pods stay where they are.

It works in this order (derived from `staging/src/k8s.io/kubectl/pkg/drain`):

1. **Cordon the node.**
2. **List its pods and sort them.** If any pod needs a flag that you did not give, the command stops here. No pod has been evicted, but the node is cordoned.
3. **Send an eviction for every remaining pod**, all in parallel. There is no order and no respect for dependencies between them.
4. **After a 429, wait 5 seconds and try again**, for as long as `--timeout` allows. The default is 0, which means forever.
5. **After a success, wait until the pod object is gone.** Drain checks once per second.

| Pod | Without a flag | Flag |
|---|---|---|
| Managed by a DaemonSet | Refuses | `--ignore-daemonsets` leaves these pods running |
| Uses an `emptyDir` volume | Refuses, because the data will be lost | `--delete-emptydir-data` |
| Has no controller | Refuses, because nothing will recreate it | `--force` |
| Mirror pod of a static pod | Skipped. It cannot be deleted through the API. | - |
| Finished (`Succeeded` or `Failed`) | Removed | - |

Other flags worth knowing:

| Flag | Effect |
|---|---|
| `--timeout=10m` | Give up after this time. Use it in every script. |
| `--grace-period=N` | Overrides the pods' own grace period. The default of -1 respects it. |
| `--pod-selector` | Limits the drain to some pods |
| `--skip-wait-for-delete-timeout=N` | Do not wait for pods that have been terminating for more than N seconds. For nodes that no longer answer. |
| `--disable-eviction` | Uses plain deletes and **bypasses all PDBs** |

You may run several drains in parallel. The budgets keep them in step, as shown above. Pods without a PDB have no such protection: three parallel drains can take all three replicas at once.

> [!warning] Drain does not start a replacement first
> A pod leaves, and only then does its controller create a new one. With one replica there is a gap, whatever you set. A PDB can turn the gap into a blocked drain, but it cannot close it. A *rule of thumb* for single replicas: cordon the node, then run `kubectl rollout restart` on the Deployment. With the default strategy, one replica gets a surge pod first, on another node, and the old pod leaves after the new one is ready. Then drain. Test it with a steady stream of requests. It requires that two copies may run side by side for a short time.

### Drain progress on the Node (alpha)

Since v1.38, `kubectl drain` can report its progress in the node's conditions `DrainInProgress` and `Drained`. This is alpha and off. You switch it on per command with the environment variable `KUBECTL_DRAIN_NODE_CONDITIONS=true`, and you need the `patch` permission on `nodes/status`. The conditions are information only. No core controller reacts to them.

## The EvictionRequest API (alpha)

The Eviction API has a structural weakness. It can only say yes or no. An application cannot answer "yes, but let me start a replacement first" or "yes, in ten minutes, when the copy is complete". Every client has to retry blindly, and several clients do not know of each other.

The **EvictionRequest API** (KEP-4563) replaces the call with an object. It is alpha in v1.38 and off by default. It needs the feature gate `EvictionRequestAPI` in `kube-apiserver` and `kube-controller-manager`, and the API version `lifecycle.k8s.io/v1alpha1` enabled.

| Role | Who | What it does |
|---|---|---|
| Requester | Drain tool, descheduler, node autoscaler | Creates an `EvictionRequest` for one pod, with its name and UID. Can withdraw it. |
| Responder | The controller of the application | Registered in the pod's `spec.evictionResponders` with a priority. Does its preparation, reports progress, and ends the pod. |
| `evictionrequest-controller` | Control plane | Creates one `Eviction` object per pod and activates one responder at a time, highest priority first. A responder that sends no heartbeat for 20 minutes loses its turn. |
| Default responder | Control plane | Comes last. Calls the classic Eviction API and retries, so PDBs still apply. |

Note the names: the `Eviction` in `lifecycle.k8s.io` is a stored object and a different kind from the `Eviction` in `policy/v1`. `kubectl drain` does not use the new API in v1.38. Plan with PDBs today, and watch this one if you run single-replica or stateful applications.

## Node-pressure eviction

CPU can be shared when it is short. Memory, disk space and process IDs cannot. If they run out, the node itself fails, with every pod on it. The kubelet therefore gives up a few pods to save the rest. This is **node-pressure eviction**.

It has nothing to do with the Eviction API. The kubelet decides alone, on its own node. It does not ask the API server, and it respects neither PDBs nor the full grace period.

### Signals

| Signal | Measures | Node condition |
|---|---|---|
| `memory.available` | Memory capacity minus the working set. The working set leaves out file cache that the kernel can drop easily. | `MemoryPressure` |
| `nodefs.available`, `nodefs.inodesFree` | Free space and free inodes (file entries) on the kubelet's filesystem: volumes such as `emptyDir`, and logs | `DiskPressure` |
| `imagefs.available`, `imagefs.inodesFree` | The same for the filesystem of the container images | `DiskPressure` |
| `containerfs.available`, `containerfs.inodesFree` | The same for the containers' writable layers | `DiskPressure` |
| `pid.available` | Free process IDs | `PIDPressure` |

On a simple node, all three filesystem names mean the same disk. Inode and PID signals exist on Linux only.

Memory in active file cache counts as used. A pod that reads and writes many files can therefore cause memory pressure without holding much memory of its own. The documentation lists this as a known issue.

### Hard and soft thresholds

A **hard** threshold acts at once. The documentation gives a grace period of 0 seconds: the pod is killed without a graceful shutdown.

| Default hard threshold (Linux) | Value |
|---|---|
| `memory.available` | below 100Mi |
| `nodefs.available` | below 10% |
| `nodefs.inodesFree` | below 5% |
| `imagefs.available` | below 15% |
| `imagefs.inodesFree` | below 5% |

On Windows, the memory threshold is 500Mi, and there are no inode thresholds. There is no default for `pid.available`.

> [!warning] Setting one value removes the other defaults
> If you set only `memory.available` in `evictionHard`, all other thresholds become 0. The node then has no protection against a full disk. Give the complete list, or set `mergeDefaultEvictionSettings: true`. Its default is `false`.

A **soft** threshold must be crossed for a time that you choose before the kubelet acts. There are no soft thresholds by default.

```yaml
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
mergeDefaultEvictionSettings: true
evictionHard:
  memory.available: "500Mi"
evictionSoft:
  memory.available: "1Gi"
evictionSoftGracePeriod:
  memory.available: "1m30s"
evictionMaxPodGracePeriod: 60
evictionPressureTransitionPeriod: "5m"
```

There are two different "grace periods" here:

- `evictionSoftGracePeriod` is how long the *shortage* must last. It is required for each soft threshold. Without it, the kubelet does not start.
- `evictionMaxPodGracePeriod` is how long the *pod* gets to stop. The pod receives the smaller of this value and its own `terminationGracePeriodSeconds`. If you leave it out, the pod is killed immediately, even though the threshold is soft.

### What happens in one pass

The kubelet checks every 10 seconds by default.

1. **Measure**, and compare each signal with its thresholds.
2. **Set the node condition**, as soon as a threshold is crossed, even if a soft one is still waiting. The control plane turns it into a taint such as `node.kubernetes.io/memory-pressure:NoSchedule`. The kubelet also starts to reject new pods. Under memory pressure alone it still accepts pods that are not `BestEffort`. Critical pods are always accepted.
3. **Try to free resources without touching pods.** For disk pressure, the kubelet removes dead containers and unused images. For memory there is nothing like this.
4. **If that is not enough, rank the pods and evict one.** Then wait for it to be cleaned up (30 seconds at most), and measure again.

Killing one pod at a time is deliberate. Each death may already solve the problem.

A condition does not disappear as soon as the value recovers. The kubelet keeps it for `evictionPressureTransitionPeriod`, 5 minutes by default, so that the node does not switch back and forth. After an eviction, a node therefore refuses some new pods for at least 5 more minutes.

`evictionMinimumReclaim` sets how far above the threshold the kubelet must get before it stops. The default is 0. Without it, a node can sit on the line and lose one pod after another.

### Who goes first

For memory and disk space, the kubelet sorts by three questions, in this order:

1. **Does the pod use more than it requested?** Those that do go first.
2. **What is its priority?** Lower goes first.
3. **How far is its usage above its request?** More goes first.

The quality of service class is not part of it. It is only a good estimate. A `BestEffort` pod requests nothing, so any use is above the request. A `Guaranteed` pod cannot use more memory than it requested, so it comes last. For inodes and process IDs there are no requests, and the documentation says that priority decides.

This order is a contract. A pod that stays within its request is not sacrificed for a neighbour that does not. The exception is a shortage caused by the system itself: if system daemons use more than was reserved for them, even well-behaved pods can be evicted, those of the lowest priority first.

In v1.38.0 the kubelet's eviction code skips static pods and all pods with a priority of 2000000000 or more, which are the two `system-` classes. The documentation says that a static pod *may* be evicted. Give important static pods a high `priority` and do not rely on the exemption.

### After the eviction

The pod is not deleted. The kubelet sets its phase to `Failed` and its reason to `Evicted`, and the object stays in the API with the explanation. The controller creates a new pod, which usually goes to another node because of the taint.

- An evicted pod is never restarted on the node, whatever its `restartPolicy` says. That differs from a container killed for its memory limit.
- A ReplicaSet leaves its `Evicted` pods behind, so they can pile up by the hundreds. They use no node resources. The pod garbage collector removes finished pods only above a high cluster-wide limit.
- If the cause moves with the pod, such as a memory leak, the eviction moves too.

### Limits are a separate check

The kubelet also evicts a pod that exceeds its own limit for local storage: an `emptyDir` above its `sizeLimit`, or logs and writable layer above the `ephemeral-storage` limit. The phase and reason are the same, but the node may be perfectly healthy. The pod does *not* get the condition `DisruptionTarget`, because the pod itself is the cause and would probably do it again. Details are in [[08 - Resource Requests, Limits and Quality of Service]].

### When the kubelet is too slow

The kubelet measures at intervals. If memory disappears faster, the kernel acts first: its out-of-memory (OOM) killer ends a container by its own rules. The defence is a reserve for the system (`kubeReserved`, `systemReserved`) and a threshold that is not too close to zero. The implementation is covered in [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]].

## Seven ways to lose a pod, compared

| Mechanism | Who acts, and how | PDB | Time to stop | What you find afterwards |
|---|---|---|---|---|
| **API-initiated eviction** | A client asks, the API server deletes | Respected | The pod's grace period, unless the request overrides it | `DisruptionTarget`: `EvictionByEvictionAPI`, then the object is gone |
| **Preemption** | The scheduler deletes pods of lower priority to make room | Best effort | The pod's grace period | `PreemptionByScheduler`, event `Preempted` |
| **Taint-based eviction** | A controller deletes pods that do not tolerate a `NoExecute` taint | Ignored | The pod's grace period, if the node still answers | `DeletionByTaintManager`, event `TaintManagerEviction` |
| **Node-pressure eviction** | The kubelet stops the pod and marks it failed | Ignored | Hard: none. Soft: at most `evictionMaxPodGracePeriod`. | `TerminationByKubelet`, phase `Failed`, reason `Evicted` |
| **Graceful node shutdown** | The kubelet stops all pods | Ignored | The smaller of the pod's and the configured period | `TerminationByKubelet`, phase `Failed`, reason `Terminated` |
| **Pod garbage collection** | A controller force deletes pods of a node that no longer exists | Ignored | None. There is nobody to ask. | `DeletionByPodGC`, then the object is gone |
| **Normal deletion** | A user, a rollout or a scale-down | Ignored | The pod's grace period | No `DisruptionTarget`, the object is gone |

`DisruptionTarget` is a pod condition. Its `reason` tells you which mechanism it was. For a Job, this allows a rule such as "do not count disruptions as failures" ([[07 - Jobs and CronJobs]]). A disruption can be interrupted after the condition has been set. The condition is then cleared after some time.

There is one more, rarer path. If a critical pod is bound to a node without enough free resources, the kubelet itself stops other pods to admit it. They end as `Failed` with the reason `Preempting`.

### When does the replacement start?

This difference is easy to miss, and it decides how long you run with one pod less. (Derived from `IsPodActive` in `pkg/controller/controller_utils.go` and `mergePodStatus` in `pkg/kubelet/status/status_manager.go`.)

- **When the pod is deleted** (the API, the scheduler, a taint), a ReplicaSet stops counting it as soon as `deletionTimestamp` is set. The replacement is created while the old pod is still shutting down.
- **When the kubelet ends the pod** (pressure, node shutdown), the pod counts until its phase is `Failed`. The kubelet reports that phase only after all containers have stopped. The replacement comes after the shutdown, not during it.

A StatefulSet waits in both cases, because the name must be free first ([[05 - StatefulSets]]).

### Taints in one paragraph

A node that is not ready or unreachable gets a `NoExecute` taint. Pods tolerate it for 300 seconds by default and are then deleted. If the node is unreachable, the deletion reaches nobody, and the pods stay `Terminating` until the node returns or is removed. The timers, the rate limits and the special behaviour when a whole zone fails are in [[05 - Node Lifecycle, Heartbeats and Failure Handling]]. Preemption is covered in [[04 - Priority and Preemption]], taints in [[03 - Placement - Affinity, Taints and Topology Spread]].

## Graceful node shutdown

What happens if somebody simply types `shutdown` on a node, without draining it? By default, the operating system stops the processes in its own way. Pods may get little or no time, and the API learns about it only when the heartbeats stop.

**Graceful node shutdown** lets the kubelet take part. On Linux it uses systemd, the service manager. The kubelet holds an *inhibitor lock*, which tells systemd to delay a shutdown for a limited time.

> [!warning] The gate is on, the feature is off
> `GracefulNodeShutdown` is beta and enabled by default since v1.21. But both time settings default to 0, and with 0 the kubelet does nothing. You must set them to use the feature.

```yaml
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
shutdownGracePeriod: 120s
shutdownGracePeriodCriticalPods: 20s
```

The first value is the total. The second is the part of it that is reserved for critical pods. Here, regular pods get 100 seconds, and critical pods the last 20.

1. systemd announces the shutdown.
2. The kubelet reports the node as not ready and rejects new pods, including those that are already bound to it.
3. It stops the regular pods. Each gets the smaller of its own grace period and the 100 seconds.
4. When they have all ended and their volumes are unmounted, or after 100 seconds, it stops the critical pods in the same way.
5. It releases the lock, and the machine goes down.

Critical pods come last because the others need them. The network and storage agents must still work while your application drains and unmounts.

**More than two phases.** `shutdownGracePeriodByPodPriority` defines a period for each range of pod priority (gate `GracefulNodeShutdownBasedOnPodPriority`, beta, on by default). Lower priorities stop first. Ranges without pods are skipped. The total delay that the kubelet requests is the sum of all periods. You cannot combine it with the two simple settings.

**Limits you should know:**

- **It is not a drain.** No PDB is checked, all regular pods stop together, and replacements start late. Use it as a safety net for unplanned shutdowns, and drain before planned ones.
- **Long shutdowns are cut.** A database with a grace period of 600 seconds gets 100 here.
- **A DaemonSet without a critical priority stops in the first phase**, together with your applications. A log agent then misses the last lines.
- **systemd has its own maximum delay.** The kubelet tries to raise it by writing a configuration file. The documentation warns that the Debian package `unattended-upgrades` can prevent this when `shutdownGracePeriod` is above 30 seconds.
- **It needs a clean shutdown.** Power loss and a hard stop by the provider give no signal.
- **A cancelled shutdown does not restore pods.** The node becomes ready again, but the pods that were stopped stay stopped.

On Windows the feature has its own gate, `WindowsGracefulNodeShutdown` (beta, on by default since v1.34), and requires the kubelet to run as a Windows service.

If a node went down without any of this, pods can be stuck in `Terminating` and volumes stay attached. The documented way out is the taint `node.kubernetes.io/out-of-service`, which you may set only after you have verified that the node is off. See [[05 - Node Lifecycle, Heartbeats and Failure Handling]] and [[05 - StatefulSets]].

## Rollouts and drains without failed requests

"Zero downtime" is the sum of several small guarantees. Each one covers a different moment. A rollout, a scale-down and a drain all pass through the same moments, so the work pays off for all of them.

### Where requests are lost

| Moment | What goes wrong | What prevents it |
|---|---|---|
| A new pod starts | It receives traffic before it can serve | A readiness probe that tests real ability to serve |
| New pods replace old ones | Too few pods are left for the load | `maxUnavailable: 0` with `maxSurge` of at least 1, and enough spare capacity in the cluster |
| An old pod is told to stop | New connections still arrive at a closed port | A `preStop` pause, or the same logic in the application |
| Open requests | The process exits or is killed while it still works | Handling of `SIGTERM`, and a grace period that is long enough |
| Long-lived connections | Clients keep sending requests on a connection to the old pod | The application closes them in an orderly way |
| Two disruptions at the same time | A drain removes a pod in the middle of a rollout | A PDB, and replicas spread over nodes |

### The race at the end of a pod

When a pod is deleted, two chains of events start at the same time. Neither waits for the other.

```mermaid
sequenceDiagram
  participant A as API server
  participant K as kubelet
  participant P as Pod
  participant E as EndpointSlice controller
  participant X as kube-proxy, ingress, load balancer
  A->>A: "deletionTimestamp set"
  par "Stopping"
    A-->>K: "watch event"
    K->>P: "preStop: sleep 10 s, still serving"
    K->>P: "SIGTERM"
    P->>P: "finish open requests"
    P-->>K: "exit"
  and "Removing from traffic"
    A-->>E: "watch event"
    E->>A: "endpoint: ready false, serving true, terminating true"
    A-->>X: "watch event"
    X->>X: "no new connections to this pod"
  end
  K->>A: "remove the pod object"
```

The `preStop` pause does nothing useful by itself. It only keeps the process working while the second chain finishes. It must therefore be longer than the slowest listener in that chain, and listeners differ:

| Who sends traffic to the pod | How it learns that the pod is leaving |
|---|---|
| kube-proxy on each node | It watches EndpointSlices, then reprograms the node's rules |
| An ingress controller or gateway that sends directly to pod IPs | It watches EndpointSlices, then updates its own configuration |
| A cloud load balancer with pod IPs as targets | A controller removes the target. The load balancer may then have a delay of its own. |
| A cloud load balancer with nodes as targets | Not at all for the single pod. The node forwards to another pod. |
| A client with its own list of pod IPs, for example from a headless Service | When it asks DNS again, or when the connection fails |

An endpoint of a terminating pod always has `ready: false`, even while the application still works. The condition `serving` shows the truth about readiness. Proxies use it as a last resort: if *all* endpoints of a Service are terminating, they may still send traffic to those that are serving. This helps when the last replica on a node, or of a Service, goes away.

### Open connections

Removing a pod from the endpoints stops *new* connections. An existing connection stays with its pod. That is intended, because it lets requests finish. But HTTP clients reuse connections, so an old pod can keep receiving new *requests* until its last second.

The application has to end these connections politely:

- **HTTP/1.1:** after `SIGTERM`, answer with the header `Connection: close` ([[35 - HTTP Semantics and HTTP 1.1]]).
- **HTTP/2 and gRPC:** send a `GOAWAY` frame. The client finishes its open streams and opens a new connection for the next one ([[36 - HTTP 2 and HTTP 3]]).
- **WebSockets, long polling, streams:** they can last for hours. No reasonable grace period covers them. Limit their lifetime, close them on `SIGTERM`, and make the client reconnect.

Many server frameworks have a function for a graceful shutdown that does the first two. Check that yours is called when `SIGTERM` arrives.

### A complete setup

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: shop
spec:
  replicas: 3
  minReadySeconds: 10
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels:
        app: web
    spec:
      terminationGracePeriodSeconds: 45
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: kubernetes.io/hostname
          whenUnsatisfiable: ScheduleAnyway
          labelSelector:
            matchLabels:
              app: web
      containers:
        - name: web
          image: registry.example.com/web:1.4.2
          ports:
            - name: http
              containerPort: 8080
          resources:
            requests:
              cpu: 100m
              memory: 128Mi
          readinessProbe:
            httpGet:
              path: /ready
              port: http
            periodSeconds: 5
          lifecycle:
            preStop:
              sleep:
                seconds: 10
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: web
  namespace: shop
spec:
  maxUnavailable: 1
  unhealthyPodEvictionPolicy: AlwaysAllow
  selector:
    matchLabels:
      app: web
```

| Setting | Covers |
|---|---|
| `readinessProbe` | No traffic before the pod can serve |
| `minReadySeconds: 10` | A pod that crashes in its first seconds does not count as progress |
| `maxSurge: 1`, `maxUnavailable: 0` | A rollout never goes below three available pods by its own action |
| `preStop` sleep | The time that the network needs to forget the pod |
| `terminationGracePeriodSeconds: 45` | 10 s pause, up to 20 s for open requests, 15 s in reserve |
| `topologySpreadConstraints` | One node failure or drain does not take several replicas |
| PDB | Drains take one pod at a time. Drains may go down to two ready pods, unlike the rollout. |

The numbers are an example. Two rules determine yours:

- `preStop` pause > the time until the slowest sender has stopped using the pod
- `terminationGracePeriodSeconds` > pause + longest request + reserve

If a pod has sidecar containers, such as a service mesh proxy, declare them as native sidecars. They are stopped after the main containers, so the application keeps its network while it drains ([[03 - Init Containers, Sidecars and Multi-Container Patterns]]).

What none of this covers: a new version that is incompatible with the old one. During a rollout both versions run side by side. Database schemas, message formats and cached data have to work for both ([[11 - Designing Applications for Kubernetes]]).

## Worked examples

> [!info] These examples are illustrative
> They are calculated from the documented rules and the v1.38.0 source code. Nothing was run on a cluster. Start times and request lengths are assumptions, stated in each example. Real runs are a little slower, because of polling and API latency.

### Example 1: two drains at the same time

Deployment `web`, 3 replicas, one each on node-1, node-2 and node-3. node-4 is free. The PDB says `maxUnavailable: 1`. A new pod is ready 15 seconds after its creation. A stopping pod needs 30 seconds. Node-1 and node-2 are drained at the same moment.

| Time | Event | `currentHealthy` | `disruptionsAllowed` |
|---|---|---|---|
| before | All three pods are ready. `desiredHealthy` = 3 - 1 = 2. | 3 | 1 |
| 0 s | Both drains send an eviction. `web-a` on node-1 is written first and takes the unit. `web-b` on node-2 gets 429. | 2 | 0 |
| 0 s | The ReplicaSet no longer counts `web-a` and creates `web-d`. It lands on node-3 or node-4, because the other two are cordoned. | 2 | 0 |
| 5 s, 10 s | The second drain tries again: 429 | 2 | 0 |
| 15 s | `web-d` is ready | 3 | 1 |
| 15 to 20 s | The next try succeeds, and `web-b` begins to stop. `web-e` is created. | 2 | 0 |
| 30 s | `web-a` is gone. The first drain ends. | 2 | 0 |
| 30 to 35 s | `web-e` is ready | 3 | 1 |
| 45 to 50 s | `web-b` is gone. The second drain ends. | 3 | 1 |

There were never fewer than two ready pods. Note the line at 15 seconds: the budget opens when the *replacement* is ready, although `web-a` is still shutting down. A slow shutdown makes the drain of its own node longer, but not the wait of the others.

Now remove node-4 and assume that node-3 has no room. `web-d` stays `Pending`, `currentHealthy` stays at 2, and the second drain never ends. The budget is correct. The cluster lacks capacity.

### Example 2: a broken application holds a node

3 replicas, `maxUnavailable: 1`, so `desiredHealthy` is 2. A bad configuration makes two of the pods crash. One is still ready. `currentHealthy` is 1.

| Eviction of | `IfHealthyBudget` (default) | `AlwaysAllow` |
|---|---|---|
| A crashing pod | 1 is less than 2: refused | Allowed |
| The ready pod | 1 - 2 is below 0, so 0 allowed: refused | Refused as well |

`AlwaysAllow` does not weaken the protection of the pod that still works. A node that holds only crashing pods can be drained. The node with the last good pod still has to wait until somebody repairs the application.

### Example 3: who is evicted for memory?

The node is below its memory threshold. Five pods run on it.

| Pod | Class | Priority | Request | Usage | Above request |
|---|---|---|---|---|---|
| A | `BestEffort` | 0 | 0 | 300Mi | 300Mi |
| B | `Burstable` | 0 | 1024Mi | 1536Mi | 512Mi |
| C | `Burstable` | 1000 | 512Mi | 2048Mi | 1536Mi |
| D | `Guaranteed` | 0 | 2048Mi | 1800Mi | no |
| E | `Burstable` | 0 | 1024Mi | 600Mi | no |

1. **Above the request?** A, B and C are. D and E come later.
2. **Priority** within A, B, C: A and B have 0, C has 1000. C goes last of the three.
3. **Amount above the request** between A and B: B has 512Mi, A has 300Mi. B goes first.

The order is B, A, C, and then D and E. Two things are surprising. The `BestEffort` pod is not first. And C, which causes the largest excess by far, is protected by its priority until two others are gone. Between D and E the same rules continue: equal priority, so the pod closer to its request (D, 248Mi below) goes before E (424Mi below).

### Example 4: a soft threshold over time

The configuration is the one from above: soft 1Gi for 90 seconds, hard 500Mi, `evictionMaxPodGracePeriod: 60`. The chosen pod has a grace period of 45 seconds.

| Time | Available | What the kubelet does |
|---|---|---|
| 0 s | 900Mi | Soft threshold crossed. `MemoryPressure` becomes `True`, and the timer starts. No eviction yet. |
| 10 to 80 s | 900Mi | Checks and waits |
| 90 s | 900Mi | The threshold has held for 90 s. One pod is evicted with min(60, 45) = 45 s to stop. The kubelet waits for it and makes no periodic check meanwhile. |
| up to 135 s | 2Gi | The pod is gone. The next check sees that memory has recovered. |
| about 390 s | 2Gi | 5 minutes after the last check that saw the shortage (at 90 s), `MemoryPressure` becomes `False` |

If memory had dropped to 400Mi at 40 s, the hard threshold would have applied at the next check, and the pod would have had no time to stop. A soft threshold helps only against slow growth.

### Example 5: a node is shut down

`shutdownGracePeriod: 120s`, `shutdownGracePeriodCriticalPods: 20s`. Regular pods have 120 - 20 = 100 seconds.

| Pod | Priority | Own grace period | Gets | What happens |
|---|---|---|---|---|
| `web` | 0 | 45 s | 45 s | Exits after 15 s. Phase `Failed`. Only now is a replacement created. |
| Log agent (DaemonSet) | 0 | 30 s | 30 s | Stops in the first phase and misses what the database writes later |
| Database | 0 | 600 s | 100 s | Killed at 100 s in the middle of its shutdown |
| Network agent | system-node-critical | 30 s | 20 s | Starts to stop at 100 s, because the database used the whole first phase |

The machine goes down after 120 seconds at the latest. Two repairs follow from the table. Give the log agent a high priority. Drain the node before a planned shutdown, because a drain gives the database its full 600 seconds.

### Example 6: the arithmetic of a rollout

The Deployment from the complete setup. A pod is ready 8 seconds after its creation. The longest request takes 20 seconds.

**One step.** 8 s to become ready + 10 s `minReadySeconds` = 18 s. Then one old pod is deleted and the next new one is created.

**The whole rollout.** 3 steps x 18 s = 54 s. The last old pod needs up to 10 + 20 = 30 s more. After about 84 s, only new pods exist.

**The most pods at one time.** 3 + 1 surge = 4 that count. An old pod takes up to 30 s to leave, and the next one is deleted 18 s later, so two can be terminating together. That makes 6 pods. Plan capacity, database connections and quota for 6, not for 4.

**With a slow load balancer.** Suppose an external load balancer sends directly to pods and notices a leaving pod only through its own health check, 3 failures at 10-second intervals. That takes up to 30 s. A pause of 10 s is too short. With 35 s, the grace period must be at least 35 + 20 = 55 s, plus a reserve: 70 s.

## Good practice

- **Create a PDB for every application with two or more replicas that somebody would miss.** Documented as the owner's part of the contract. Start with `maxUnavailable: 1`.
- **Prefer `maxUnavailable` to `minAvailable`.** Documented: it follows changes in the replica count.
- **For quorum systems, use `maxUnavailable: 1`.** Documented. It is right for 3 and for 5 members.
- **Set `unhealthyPodEvictionPolicy: AlwaysAllow`.** Documented recommendation. Decide separately for storage systems in which an unready pod can hold the only copy of data.
- **Do not put a PDB with `minAvailable: 1` on a single replica** unless you really want to be asked before each drain. Then write down who has to be asked.
- **Compare each PDB with the lower limit of its autoscaler.** Rule of thumb: `disruptionsAllowed` should be at least 1 at the *smallest* size. To test it, scale down to the minimum and read ALLOWED DISRUPTIONS.
- **Spread the replicas.** Three replicas on one node leave together when it fails, and one after another when it is drained.
- **Set memory requests to real use.** They decide the eviction order. Documented: pods that exceed their requests go first.
- **Give node agents a suitable priority class.** Documented for DaemonSets that should not be evicted.
- **Reserve resources for the system, and set all thresholds.** Documented. Otherwise the kernel's OOM killer decides in place of the kubelet.
- **Use `--timeout` for every scripted drain, and alert on the failure.** Rule of thumb: a drain without a time limit turns a wrong PDB into a maintenance that never ends.
- **Do not use `--disable-eviction` or `--force` as a habit.** First find out why the budget says no.
- **Drain before every planned shutdown, and configure graceful node shutdown for the others.**
- **Test the whole path.** Rule of thumb: send constant traffic, restart the Deployment, then drain a node, and count the errors. Both should give zero.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `kubectl drain` repeats "Cannot evict pod as it would violate the pod's disruption budget." | No disruption is allowed at the moment | `kubectl get pdb`, compare the numbers, then repair the application or the budget |
| The same, and the application is broken | Unready pods under the default policy | Repair it, or set `AlwaysAllow` |
| The same, one replica, `maxUnavailable: 1`, pod not ready | The special case with `desiredHealthy: 0` | Set `AlwaysAllow` |
| The same, and a replacement is `Pending` | No capacity for the replacement | Add a node before you drain |
| Drain fails with "This pod has more than one PodDisruptionBudget" | Two PDBs select the same pod | Make the selectors distinct |
| ALLOWED DISRUPTIONS is 0, although all pods are ready | `minAvailable` equals the replica count, rounding, or pods without a scalable controller | See the table of budgets that allow nothing |
| Drain refuses: "Pods with local storage" or "Pods that declare no controller" | Protection against data loss | Check whether the data matters, then use the flag |
| Drain hangs after "evicting pod", without an error | The pod is terminating: long grace period, a finalizer, or a node that does not answer | Look at the pod and the node. For a dead node, `--skip-wait-for-delete-timeout`. |
| All replicas gone during maintenance | No PDB, or the tool deletes pods directly | Add a PDB, use the Eviction API |
| Many `Failed` pods with the reason `Evicted` | Node pressure, or the pod's own storage limit | Read `status.message`, fix requests or usage, then delete the old objects |
| Important pods are evicted before unimportant ones | They use more memory than requested | Correct the request. Priority comes only second. |
| A node fills its disk and nothing is evicted | A custom `evictionHard` removed the other defaults | Give all values, or merge the defaults |
| `OOMKilled` or killed containers, but no eviction | Memory grew faster than the kubelet could react | Larger threshold and system reserve, limits on the pods |
| A new pod fails with "The node had condition: [DiskPressure]." | The condition is kept for 5 minutes after the last shortage | Free space. Then wait, or let the pod go to another node. |
| Pods die at once when a node is shut down | Graceful node shutdown is not configured | Set both periods, and drain first |
| Errors for a few seconds in every rollout | The process closes its port before the network has forgotten the pod | `preStop` pause |
| Errors only from clients with persistent connections | Connections to the old pod are cut at exit | Close them in an orderly way on `SIGTERM` |

## Debugging

### Why does the drain not finish?

```bash
kubectl get pdb -A
kubectl -n shop describe pdb web
kubectl -n shop get pdb web -o jsonpath='{.status}'
kubectl get pods -A -o wide --field-selector spec.nodeName=node-1
```

```mermaid
flowchart TD
  A{"What does drain print?"} -- "cannot delete ..." --> B["A flag is missing. Nothing was evicted. The node is cordoned."]
  A -- "would violate the budget" --> C{"currentHealthy below expectedPods?"}
  C -- "yes" --> D["Pods are missing or not ready. Repair the application or add capacity."]
  C -- "no" --> E["The budget allows nothing by design. Check minAvailable, rounding, selector."]
  A -- "more than one PodDisruptionBudget" --> F["Overlapping selectors"]
  A -- "only 'evicting pod', then silence" --> G["The pod is terminating. Check grace period, finalizers, node."]
```

You can ask before you act. `kubectl drain node-1 --ignore-daemonsets --dry-run=server --timeout=10s` sends the evictions as a trial. The API server checks the budgets without changing anything. Blocked pods print the usual 429 message. Without `--timeout`, the trial also retries forever (derived from the source). The trial does not include the effect of one eviction on the next, so it finds hard blocks and not every wait.

### Was it an eviction, and which one?

```bash
kubectl get pods -A --field-selector status.phase=Failed -o custom-columns='NS:.metadata.namespace,NAME:.metadata.name,NODE:.spec.nodeName,REASON:.status.reason,MESSAGE:.status.message'
kubectl -n shop get pod web-7c9d8-abcde -o jsonpath='{.status.conditions[?(@.type=="DisruptionTarget")]}'
kubectl get events -A --field-selector reason=Evicted
kubectl describe node node-1
```

Pods that were deleted are gone, and with them the condition. Events are kept only for a limited time. For the past you need logs, metrics or the audit log ([[03 - Events, Audit Logs and Tracing]]).

| Reason | On | Message (shortened) | Meaning |
|---|---|---|---|
| `Evicted` | Pod | `The node was low on resource: memory. Threshold quantity: ..., available: .... Container web was using ..., request is ...` | Node pressure |
| `Evicted` | Pod | `Container web exceeded its local ephemeral storage limit "2Gi".` | The pod's own limit |
| `Evicted` | Pod | `Usage of EmptyDir volume "cache" exceeds the limit "1Gi".` | The volume's own limit |
| `EvictionThresholdMet` | Node | `Attempting to reclaim memory` | The kubelet begins to act |
| `TaintManagerEviction` | Pod | `Marking for deletion Pod shop/web-...` | A `NoExecute` taint |
| `Preempted` | Pod | `Preempted by ... on node ...` | The scheduler needed the room |
| `Preempting` | Pod | `Preempted in order to admit critical pod` | The kubelet needed the room |
| `Shutdown` | Node | `Shutdown manager detected shutdown event` | Graceful node shutdown began |
| `MultiplePodDisruptionBudgets` | Pod | `... matches multiple PodDisruptionBudgets ...` | Overlapping selectors |
| `UnmanagedPods` | PDB | `Pods selected by this PodDisruptionBudget ... were found to be unmanaged. ...` | Pods without a controller, budget not calculable |
| `CalculateExpectedPodCountFailed` | PDB | `Failed to calculate the number of expected pods: ...` | For example an owner without a `scale` subresource |

The kubelet counts its evictions in the metric `kubelet_evictions`, by signal. Monitor also `disruptionsAllowed` = 0 over a long time: it announces a drain that will hang ([[02 - Metrics and Monitoring]]).

### Where the docs and the code differ

| Topic | What the docs say (page) | What v1.38.0 does (path) | What it means for you |
|---|---|---|---|
| Unready pod when `desiredHealthy` is 0 | `IfHealthyBudget` allows the eviction if `currentHealthy` is at least `desiredHealthy` ("Specifying a Disruption Budget for your Application") | It also requires `desiredHealthy` above 0, and otherwise answers 429 (`pkg/registry/core/pod/storage/eviction.go`) | A single unready replica with `maxUnavailable: 1` blocks a drain. Use `AlwaysAllow`. |
| Grace period of a hard eviction | 0 seconds ("Node-pressure Eviction") | The kubelet passes 1 second and never waits less than 2 before the kill (`pkg/kubelet/eviction/eviction_manager.go`, `pkg/kubelet/kuberuntime/kuberuntime_container.go`) | The process does get a stop signal and about 2 seconds. Do not build on it. |
| Full `nodefs` with a separate image filesystem | The kubelet removes dead pods and containers first ("Node-pressure Eviction") | There is no such step for this layout. The kubelet goes directly to evicting pods (`buildSignalToNodeReclaimFuncs` in `pkg/kubelet/eviction/helpers.go`). | With a separate image disk, watch the size of logs and `emptyDir` volumes more closely. |
| Minimum reclaim that cannot be reached | If less than the minimum can be reclaimed, the kubelet reclaims nothing ("Node-pressure Eviction") | No such check exists. The kubelet frees what it can and then evicts pods (`eviction_manager.go`). | A large minimum causes more evictions, not fewer. |
| Interval of the checks | Follows `housekeeping-interval`, default 10s ("Node-pressure Eviction") | A fixed 10 seconds (`evictionMonitoringPeriod` in `pkg/kubelet/kubelet.go`) | Changing the flag does not make this loop faster. |
| Static pods under pressure | May be evicted, and `priority` protects them ("Node-pressure Eviction") | Never evicted by the eviction manager (`evictPod` in `eviction_manager.go`, `IsCriticalPod` in `pkg/kubelet/types/pod_update.go`) | Set a high `priority` anyway. |
| STATUS after a node shutdown | `kubectl get pods` shows `Terminated` ("Node Shutdowns") | A reason in a container's state has precedence over the pod's reason (`pkg/printers/internalversion/printers.go`), so the column can show `Error` or `Completed`. The same applies to evicted pods. | Read `status.reason`, not the column. |
| Node condition during a shutdown | The *reason* is "node is shutting down" ("Node Shutdowns") | The reason is `KubeletNotReady`. The text is in the *message* (`pkg/kubelet/nodestatus/setters.go`). | Match on the message in alerts. |
| Pods on unreachable nodes | The node controller triggers API-initiated eviction ("Nodes") | A plain delete, without a PDB check (`pkg/controller/tainteviction/taint_eviction.go`). The "Disruptions" page also lists it separately. | A PDB does not delay it. |
| Answer to a successful eviction | `200 OK` ("API-initiated Eviction") | The handler fills in 201 for a created resource (`staging/src/k8s.io/apiserver/pkg/endpoints/handlers/create.go`) | Accept every 2xx code in your own clients. |
| First version of `EvictionRequestAPI` | Alpha since v1.38 (feature gate page) | Registered as alpha since v1.37 (`pkg/features/kube_features.go`) | No effect in v1.38: alpha and off. |
| Interrupted drain with condition reporting | The reason becomes `KubectlDrainInterrupted` ("Node lifecycle conditions") | This reason does not exist in the code (`staging/src/k8s.io/kubectl/pkg/drain/conditions.go`) | After an interrupt, `DrainInProgress` may stay `True`. Check its time. |

The documentation is also not of one mind about pods *below* their request. "Pod Priority and Preemption" says that node-pressure eviction does not evict them. "Node-pressure Eviction" says that they are evicted last. The code ranks all pods and agrees with the second.

## Checklist

- [ ] Every replicated application has a PDB, and `disruptionsAllowed` is at least 1 in normal operation.
- [ ] That is still true at the autoscaler's minimum.
- [ ] No pod is matched by two PDBs.
- [ ] `unhealthyPodEvictionPolicy` is a decision, not an oversight.
- [ ] Single-replica applications have an owner who accepts a short outage, or a procedure to avoid it.
- [ ] Replicas are spread over nodes, and there is capacity for one more pod during a drain.
- [ ] Memory requests match real use.
- [ ] `evictionHard` lists all signals, or the defaults are merged.
- [ ] `shutdownGracePeriod` and `shutdownGracePeriodCriticalPods` are set on nodes that can be shut down.
- [ ] Node agents have a priority class.
- [ ] The application handles `SIGTERM`, closes persistent connections and finishes open requests.
- [ ] `preStop` pause and grace period come from measured times.
- [ ] A rollout and a drain under load both produce no client errors.

## Try it yourself

These need a throwaway cluster with at least two nodes that you can afford to break.

1. **Block a drain, then release it.** Goal: see a budget at work. Run a Deployment with a PDB that allows nothing, and drain a node that holds one of its pods. Observe the messages, the PDB's status and the state of the node. Then change *one* number so that the drain finishes.
2. **Break the application first.** Goal: understand the policy for unready pods. Make all pods of a Deployment fail their readiness probe and drain a node, once with each value of `unhealthyPodEvictionPolicy`. Then repeat it with one replica and `maxUnavailable: 1`.
3. **Predict the victim.** Goal: apply the ranking. Run three pods with different requests, priorities and memory use on one node, and write down the order you expect. Raise the memory use until the kubelet reacts. Observe the node's conditions, the events, and how long the condition stays.
4. **Count the errors.** Goal: a rollout and a drain with zero failed requests. Send constant traffic, with and without persistent connections. Change one setting at a time (readiness, `preStop`, grace period, surge) and note which type of error disappears.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Disruptions: `/docs/concepts/workloads/pods/disruptions/`
- Specifying a Disruption Budget for your Application: `/docs/tasks/run-application/configure-pdb/`
- API-initiated Eviction: `/docs/concepts/scheduling-eviction/api-eviction/`
- EvictionRequest API: `/docs/concepts/scheduling-eviction/evictionrequest-api/`
- Node-pressure Eviction: `/docs/concepts/scheduling-eviction/node-pressure-eviction/`
- Pod Priority and Preemption: `/docs/concepts/scheduling-eviction/pod-priority-preemption/`
- Taints and Tolerations: `/docs/concepts/scheduling-eviction/taint-and-toleration/`
- Safely Drain a Node: `/docs/tasks/administer-cluster/safely-drain-node/`
- Node Shutdowns: `/docs/concepts/cluster-administration/node-shutdown/`
- Node lifecycle conditions: `/docs/reference/node/node-lifecycle-conditions/`
- Nodes: `/docs/concepts/architecture/nodes/`
- Termination of Pods: `/docs/concepts/workloads/pods/pod-termination/`
- Pods And Endpoints Termination Flow: `/docs/tutorials/services/pods-and-endpoint-termination-flow/`
- EndpointSlices: `/docs/concepts/services-networking/endpoint-slices/`
- Kubelet Configuration (v1beta1): `/docs/reference/config-api/kubelet-config.v1beta1/`

Kubernetes Enhancement Proposals, the GitHub repository `kubernetes/enhancements`, under `keps/`:

- KEP-3017 Pod Healthy Policy for PDB (`sig-apps`)
- KEP-981 PDB support for custom resources with a scale subresource (`sig-apps`)
- KEP-4563 EvictionRequest API (`sig-node`)
- KEP-2000 Graceful Node Shutdown, and KEP-2712 Pod Priority Based Graceful Node Shutdown (`sig-node`)
- KEP-5683 Node Lifecycle Conditions (`sig-node`)
- KEP-1669 Proxy Terminating Endpoints, and KEP-1672 Tracking Terminating Endpoints in EndpointSlice (`sig-network`)

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/registry/core/pod/storage/eviction.go` (Eviction API), `pkg/controller/disruption/disruption.go` (budget calculation), `staging/src/k8s.io/api/policy/v1/types.go`
- `staging/src/k8s.io/kubectl/pkg/drain/` and `staging/src/k8s.io/kubectl/pkg/cmd/drain/drain.go` (cordon and drain)
- `pkg/kubelet/eviction/eviction_manager.go`, `helpers.go`, `defaults_linux.go` and `defaults_windows.go`, `cmd/kubelet/app/server.go` (merging of defaults)
- `pkg/kubelet/nodeshutdown/nodeshutdown_manager.go` and `nodeshutdown_manager_linux.go`
- `pkg/kubelet/preemption/preemption.go`, `pkg/kubelet/pod_workers.go`, `pkg/kubelet/status/status_manager.go`, `pkg/kubelet/kuberuntime/kuberuntime_container.go`
- `pkg/controller/tainteviction/taint_eviction.go`, `pkg/controller/podgc/gc_controller.go`, `pkg/controller/controller_utils.go`
- `pkg/scheduler/framework/preemption/executor.go` and `util.go`, `pkg/proxy/topology.go`
- `plugin/pkg/auth/authorizer/rbac/bootstrappolicy/policy.go` (default roles)
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)

## Self-check questions

1. A Deployment has a PDB with `maxUnavailable: 1`. Its rolling update has `maxUnavailable: 3`. How many pods can the rollout take away at once?
2. An application has 3 replicas and a PDB with `minAvailable: 75%`. Why does every drain hang, and which value would you use?
3. Two administrators drain two nodes at the same moment. What stops both from evicting a pod of the same application when only one disruption is allowed?
4. All pods of an application crash after a bad update. Why can this stop the drain of a node, and which field changes that?
5. On a node under memory pressure, pod X has priority 1000 and uses twice its request. Pod Y has priority 0 and stays within its request. Which one is evicted first?
6. A pod is evicted by the Eviction API, another by the kubelet. When does the ReplicaSet create the replacement in each case?
7. `GracefulNodeShutdown` is enabled by default. Why do pods on your nodes still die abruptly when a node is shut down?
8. The application handles `SIGTERM` correctly and finishes all open requests. Why can clients still see errors during a rollout? Name two causes.

> [!success]- Answers
> 1. Up to 3. A rollout deletes pods directly, and the budget is not checked. The missing pods count against the budget, so drains are blocked in the meantime.
> 2. 75% of 3 is 2.25, rounded up to 3. All three pods must stay, so none may go. `maxUnavailable: 1` allows one.
> 3. The API server writes the reduced budget to the PDB's status before it deletes the pod. The write fails if the PDB has changed since it was read. The loser reads again, finds 0 and answers 429.
> 4. Running pods that are not ready may be evicted by default only if the application still has enough healthy pods. It has none, so they hold the node. `unhealthyPodEvictionPolicy: AlwaysAllow` lets them go.
> 5. X. Usage above the request is compared before priority.
> 6. With the Eviction API, as soon as the pod is marked for deletion, while it is still shutting down. With the kubelet, only when the pod has stopped and its phase is `Failed`.
> 7. Both time settings, `shutdownGracePeriod` and `shutdownGracePeriodCriticalPods`, are 0 by default, which leaves the feature inactive.
> 8. New connections arrive after the process has closed its port, because the network learns of the change later (missing `preStop` pause). And clients with persistent connections send a new request on a connection that is being closed. A new pod that is marked ready too early is a third.

**Next:** [[11 - Designing Applications for Kubernetes]]
