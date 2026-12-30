#kubernetes #scheduling #ecosystem

# Batch and AI Workloads - Kueue, JobSet and Friends

> [!abstract] What you will learn
> - What a plain Job cannot do: wait in a queue, share quota fairly, and start all of its pods or none.
> - Which of the new group scheduling features really exist in Kubernetes v1.38.0, at which stage, and that every one of them is off by default.
> - Kueue's model in depth: flavors, ClusterQueues, cohorts, borrowing and lending, with the exact quota arithmetic.
> - How Kueue chooses victims, why a lower-priority job can survive while a higher-priority one is stopped, and what fair sharing changes.
> - How the scheduler places a whole PodGroup in one cycle, and the traps that leave a group pending for ever.
> - What JobSet, LeaderWorkerSet, Kubeflow Trainer and Volcano add, and how to choose between them.
> - The common patterns for serving large models, and where the Gateway API inference extension fits.

## Summary

Kubernetes was built around services: programs that run all the time, where each pod is useful alone. **Batch** work is different. It starts, uses a lot of resources, and ends. Training a large AI model is the hardest kind: hundreds of pods that must all run at the same moment, on hardware that is too expensive to leave idle.

A plain Job ([[07 - Jobs and CronJobs]]) runs pods to completion, but it knows nothing about other Jobs. Three things are missing:

1. **Queueing and quota.** Who may start now, who waits, and how much may each team use?
2. **All-or-nothing start.** A group of pods that needs all its members should get all of its places or none. This is called **gang scheduling**.
3. **Structure.** Many workloads are a set of different Jobs, or groups with a leader and workers, that live and fail together.

Different projects fill these gaps, and they work at different points:

- **Kueue** decides *when* a job may start. It holds jobs back until there is quota for all of their pods. It does not place pods.
- **The scheduler** decides *where* pods run. New in-tree APIs, Workload and PodGroup, let it treat a group as one unit. They are beta in v1.38 and **off by default**.
- **JobSet, LeaderWorkerSet and Kubeflow Trainer** describe *what* the workload looks like. They create Jobs, StatefulSets and pods.
- **Volcano** replaces the scheduler for batch pods and brings its own queues.

The facts that explain most surprises:

- **Quota is bookkeeping, not capacity.** Kueue can admit a job whose pods then fit on no node.
- **Kueue preempts nothing by default.** All three preemption policies of a ClusterQueue default to `Never`. Quota that you lent out comes back only when the borrower finishes.
- **There are two different kinds called Workload**, one from Kueue and one from Kubernetes. They have nothing to do with each other.
- **A PodGroup counts only pods that have not finished.** Near the end of a gang Job, one failed pod can be impossible to replace.

This area changes with every release. "Derived" means that I read the behaviour in the source code of the version named in the next section.

## Versions, and what is really in v1.38.0

### The projects

| Project | Version in this text | Its API | Kubernetes versions it names |
|---|---|---|---|
| Kueue | v0.21.2 (2026-12-17) | `kueue.x-k8s.io/v1beta2` | 1.35 or newer. End-to-end tests for 1.35 to 1.37 |
| JobSet | v0.13.1 (2026-11-18) | `jobset.x-k8s.io/v1alpha2` | "One of the last 3" minor versions |
| LeaderWorkerSet (LWS) | v1.1.0 (2026-12-03) | `leaderworkerset.x-k8s.io/v1` | 1.34 or newer, tested up to 1.37 |
| Kubeflow Trainer | v2.4.0 (2026-11-06) | `trainer.kubeflow.org/v1alpha1` | 1.31 or newer |
| Volcano | v1.16.1 (2026-11-23) | `batch.volcano.sh/v1alpha1`, `scheduling.volcano.sh/v1beta1` | Its table ends at 1.36 |
| Gateway API inference extension | v1.6.2 (2026-09-15) | `inference.networking.k8s.io/v1` | - |

None of them lists Kubernetes 1.38 yet. Check the current release notes before you combine them with it.

### The in-tree features

The effort to teach the scheduler about groups is called **Workload-Aware Scheduling** (WAS). This is its state in the source of v1.38.0 (`pkg/features/kube_features.go`):

| Feature gate | What it adds | Stage in v1.38 | On by default? | Also needs |
|---|---|---|---|---|
| `GenericWorkload` | The kinds Workload and PodGroup, the pod field `spec.schedulingGroup`, gang scheduling, preemption by and of whole groups | Beta since 1.37 | **No** | - |
| `TopologyAwareWorkloadScheduling` | `schedulingConstraints`: all pods of a group in one rack, zone or other domain | Beta since 1.38 | **No** | `GenericWorkload` |
| `CompositePodGroup` | Groups of groups | Beta since 1.38 | **No** | Both gates above |
| `DRAWorkloadResourceClaims` | ResourceClaims that a whole PodGroup shares | Beta since 1.37 | **No** | `GenericWorkload` |
| `WorkloadWithJob` | `spec.scheduling` on a Job | Beta since 1.38 | **No** | `GenericWorkload` |
| `WorkloadWithDeployment` | `spec.scheduling` on a Deployment | Alpha, new in 1.38 | **No** | `GenericWorkload` |

Three former gates no longer exist: `GangScheduling` and `WorkloadAwarePreemption` were merged into `GenericWorkload` in v1.37, and `PodGroupPreemptionPolicy` in v1.38. A component does not start if you set a gate that it does not know, so remove them before an upgrade.

The API needs a second switch. Workload, PodGroup and CompositePodGroup exist only in `scheduling.k8s.io/v1beta1` and `v1alpha3`, and the API server serves neither unless you ask for it:

```bash
# kube-apiserver
--runtime-config=scheduling.k8s.io/v1beta1=true
--feature-gates=GenericWorkload=true,TopologyAwareWorkloadScheduling=true,WorkloadWithJob=true
# kube-controller-manager
--feature-gates=GenericWorkload=true,TopologyAwareWorkloadScheduling=true,WorkloadWithJob=true
# kube-scheduler
--feature-gates=GenericWorkload=true,TopologyAwareWorkloadScheduling=true
```

So on a managed cluster where you cannot set these flags, you do not have in-tree gang scheduling, whatever the version number says. The release blog of v1.38 names v1.39 as the target for the stable version of the core.

The package `scheduling.k8s.io/v1` also contains Go types whose names start with `WorkloadPodGroup`. They are not kinds that you can create. They are building blocks which other APIs, such as the Job, embed in their own `spec.scheduling`.

## Why a plain Job is not enough

### Gap 1: there is no queue

A Job creates its pods at once. If the cluster is full, the pods wait as `Pending`, and the scheduler works on pods, not on jobs. The consequences:

- **No order between jobs.** The scheduler sorts by pod priority and waiting time. It does not know that 200 pods are one job of team A.
- **No fairness.** The team that submits most gets most.
- **Thousands of pending pods** load the scheduler, the API server and the node autoscaler, although none of them can run now.

A ResourceQuota does not solve this. It is a limit, not a queue:

| | ResourceQuota | A queue such as Kueue |
|---|---|---|
| Acts on | Each pod, when it is created | The whole job, before any pod exists |
| When the limit is reached | The API server rejects the pod. The Job controller tries again and again | The job waits in order |
| Half of a job fits | Half of the pods are created | Nothing starts |
| Unused share of another team | Cannot be used | Can be borrowed, and taken back |
| Scope | One namespace | Any set of namespaces |

### Gap 2: there is no all-or-nothing

Many parallel programs begin with a meeting: every process waits until all others have connected. Seven of eight workers do no useful work. They hold their GPUs and wait.

The scheduler places one pod after the other. If two such jobs compete, each can get half of what it needs, and neither can start. Nothing in the cluster is broken, and nothing ever changes. This is a **deadlock**. The first worked example below counts it through.

Pod affinity does not help. It says where a pod may go relative to others, but not "only if all others fit too".

### Gap 3: there is no structure above the Job

A training run may need one coordinator and several groups of workers with stable names, and if one worker dies, all must restart from the last saved state. Serving a model that is too large for one machine needs several copies of "one leader and seven workers". A Job or a StatefulSet describes one uniform set of pods.

### The building block that makes a queue possible

A Job has the field `spec.suspend`. While it is `true`, the Job controller creates no pods. If it changes to `true` later, the controller deletes the active pods without counting them as failures. This gives an outside controller a clean switch, and it needs no change in the scheduler. While a Job is suspended, its node selector, tolerations and resources can still be changed, so the queue can also steer where it will run ([[07 - Jobs and CronJobs]]).

For pods without such a switch there is a second tool, the **scheduling gate**: an entry in `spec.schedulingGates` that keeps the scheduler from looking at the pod until it is removed ([[01 - The Scheduler - Queue, Cycle and Framework]]).

### Who decides what

```mermaid
flowchart TB
  U["User creates a JobSet, TrainJob, Job or LeaderWorkerSet"] --> Q{"Kueue: is there quota for all pods?"}
  Q -- "no" --> W["Stays suspended, no pods"]
  Q -- "yes" --> C["Controllers create Jobs and pods"]
  C --> S{"Scheduler: is there a node for each pod, or for the whole PodGroup?"}
  S -- "no" --> P["Pods stay Pending, a node autoscaler may add nodes"]
  S -- "yes" --> K["Kubelet: devices, images, containers"]
```

Each layer can be used without the others. Kueue works with a standard scheduler, and the scheduler's group features work without Kueue. KEP-4671 says explicitly that fairness and several queues are *not* a goal for the in-tree scheduler and stay with projects such as Kueue and Volcano.

## Kueue: the objects

Kueue is a set of controllers and webhooks. It adds these kinds:

| Kind | Scope | Who writes it | Meaning |
|---|---|---|---|
| **ResourceFlavor** | Cluster | Administrator | One kind of capacity, for example "A100 nodes" or "spot nodes". It connects a name to node labels, taints and tolerations |
| **ClusterQueue** | Cluster | Administrator | A pool of quota: how much of each resource in each flavor, and the rules for order and preemption |
| **Cohort** | Cluster | Administrator | A group of ClusterQueues that share unused quota. Cohorts can form a tree |
| **LocalQueue** | Namespace | Administrator | The door for one namespace. It points to one ClusterQueue |
| **WorkloadPriorityClass** | Cluster | Administrator | A priority used only by Kueue |
| **Workload** | Namespace | Kueue | One job as Kueue sees it: the pod sets, their requests, and the decision |
| **AdmissionCheck** | Cluster | Administrator | An extra condition before a job may start |

> [!warning] Two kinds are called Workload
> `workloads.kueue.x-k8s.io` belongs to Kueue. `workloads.scheduling.k8s.io` belongs to Kubernetes. A cluster can have both, and then `kubectl get workloads` is ambiguous. Use the full name, or Kueue's short name `kwl`. The same is true for PodGroup, which also exists in Volcano's API group.

Why does Kueue have its own Workload instead of working on Jobs directly? Because it must handle many kinds: Jobs, JobSets, TrainJobs, Ray clusters, single pods. A small adapter for each kind translates it into a Workload with **pod sets** (a template and a count). The queueing logic then knows only one kind.

### A small setup

The following objects are used in the worked example. Two teams have 16 GPUs each, and a third queue has none of its own.

```yaml
apiVersion: kueue.x-k8s.io/v1beta2
kind: ResourceFlavor
metadata:
  name: a100
spec:
  nodeLabels:
    example.com/gpu-model: a100
---
apiVersion: kueue.x-k8s.io/v1beta2
kind: ClusterQueue
metadata:
  name: research
spec:
  cohortName: ml
  namespaceSelector:
    matchLabels:
      kubernetes.io/metadata.name: research
  resourceGroups:
    - coveredResources: ["nvidia.com/gpu"]
      flavors:
        - name: a100
          resources:
            - name: nvidia.com/gpu
              nominalQuota: 16
              borrowingLimit: 12
  preemption:
    reclaimWithinCohort: Any
    withinClusterQueue: LowerPriority
---
apiVersion: kueue.x-k8s.io/v1beta2
kind: ClusterQueue
metadata:
  name: product
spec:
  cohortName: ml
  namespaceSelector:
    matchLabels:
      kubernetes.io/metadata.name: product
  resourceGroups:
    - coveredResources: ["nvidia.com/gpu"]
      flavors:
        - name: a100
          resources:
            - name: nvidia.com/gpu
              nominalQuota: 16
              lendingLimit: 12
  preemption:
    reclaimWithinCohort: Any
    withinClusterQueue: LowerPriority
---
apiVersion: kueue.x-k8s.io/v1beta2
kind: ClusterQueue
metadata:
  name: sandbox
spec:
  cohortName: ml
  namespaceSelector:
    matchLabels:
      kubernetes.io/metadata.name: sandbox
  resourceGroups:
    - coveredResources: ["nvidia.com/gpu"]
      flavors:
        - name: a100
          resources:
            - name: nvidia.com/gpu
              nominalQuota: 0
---
apiVersion: kueue.x-k8s.io/v1beta2
kind: LocalQueue
metadata:
  name: training
  namespace: product
spec:
  clusterQueue: product
```

Details that matter:

- **The Cohort object is optional.** Queues with the same `cohortName` belong together even if no Cohort `ml` exists. You need the object only for a quota of its own, a tree, or a weight.
- **`namespaceSelector` defaults to nothing.** If you leave it out, no namespace may use the queue. An empty selector `{}` means all namespaces.
- **A quota covers only what it lists.** `coveredResources` here names only GPUs. All flavors of one resource group must list the same resources, so that CPU, memory and GPUs of a pod come from the same kind of node.
- **A ClusterQueue can borrow only what it defines.** `sandbox` lists the flavor with a quota of 0. Without that entry it could not borrow GPUs at all.
- **`pods` is a special resource name** that limits the number of pods.
- If a flavor or an AdmissionCheck does not exist, the whole ClusterQueue becomes inactive (condition `Active` = `False`).

Every namespace needs its own LocalQueue. In this text they are all called `training`. A user only adds a label to an ordinary Job:

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: rank-model
  namespace: product
  labels:
    kueue.x-k8s.io/queue-name: training
spec:
  parallelism: 3
  completions: 3
  completionMode: Indexed
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: trainer
          image: registry.example.com/trainer:3.0.1
          resources:
            limits:
              nvidia.com/gpu: 4
```

## Kueue: from Job to running pods

```mermaid
sequenceDiagram
  participant U as User
  participant A as API server
  participant K as Kueue
  participant J as Job controller
  participant S as Scheduler
  U->>A: create Job with queue-name label
  A->>K: admission webhook
  K-->>A: set spec.suspend to true
  K->>A: create Workload (pod sets and requests)
  K->>K: scheduling cycle, reserve quota
  K->>A: Workload QuotaReserved=True
  Note over K: AdmissionChecks run now, if any
  K->>A: Workload Admitted=True
  K->>A: patch Job: node selector, tolerations, suspend false
  J->>A: create pods
  S->>A: bind pods to nodes
```

1. **Hold.** A mutating webhook sees the create request and sets `spec.suspend: true`. This must be a webhook. If a controller did it afterwards, the Job controller could already have created pods.
2. **Translate.** Kueue's job controller creates the Workload, owned by the Job. Requests come from the pod template. If a container has only limits, the limits count as requests. Defaults from a LimitRange and the overhead of a RuntimeClass are included.
3. **Reserve quota.** Kueue's own scheduler picks the job, chooses a flavor for each resource, and writes the condition `QuotaReserved`.
4. **Check.** If the ClusterQueue has AdmissionChecks, all of them must report `Ready`.
5. **Start.** With `Admitted=True`, the Job gets the labels of the flavor as node selector, plus the flavor's tolerations, and `suspend: false`. From here on, the usual controllers work.
6. **Finish.** When the Job completes, the Workload gets the condition `Finished` and its quota is free. Before that, a Job can already give back the share of pods that will not be needed any more ("dynamic reclaim").

**Eviction** is the way back. Kueue sets the condition `Evicted` on the Workload. The job controller suspends the Job and restores the original pod template. Only when the Job has no active pods left is the quota released (derived from `pkg/controller/jobframework/reconciler.go`). So a victim with a long termination grace period delays the job that takes its place, exactly as in [[04 - Priority and Preemption]].

> [!warning] An evicted job starts again from the beginning
> Kueue stops pods. It cannot save the memory of your program. Any job in a queue with preemption must write checkpoints to storage outside the pod and read them at start.

### One scheduling cycle

Kueue's scheduler runs as a single loop in the elected leader (derived from `pkg/scheduler/scheduler.go`):

1. Take the **head** of every ClusterQueue: at most one waiting Workload each.
2. Take a snapshot of all quotas and usage.
3. For each head, find a flavor assignment. The result is *fits*, *fits after preemption*, or *does not fit*.
4. Sort the heads: those that need no borrowing first, then higher priority, then the older one.
5. Go through the list and check each one again against the snapshot, because an earlier one may have taken the quota. Admit it, or start its preemptions.
6. Put the rest back into their queues.

The order in step 4 is a design decision: a team that stays inside its own quota goes before a team that wants to borrow, even if the borrower has a higher priority.

Within one ClusterQueue, `queueingStrategy` decides what happens when the head does not fit:

| Strategy | Behaviour | Risk |
|---|---|---|
| `BestEffortFIFO` (default) | A job that does not fit is set aside, and younger jobs that fit may go first | A very large job can wait for ever while small ones pass it |
| `StrictFIFO` | Nothing passes the head | Quota stays unused while the head waits |

Both sort by priority first and by time second.

## Kueue: the quota arithmetic

Three numbers describe a resource in a flavor of a ClusterQueue:

- **`nominalQuota`**: what the queue owns.
- **`borrowingLimit`**: how much it may use above that. Empty means no limit of its own.
- **`lendingLimit`**: how much of the nominal quota others may use. Empty means all of it.

Kueue calculates with a tree. Each ClusterQueue passes to its cohort only what it is willing to lend. The formulas below are derived from `pkg/cache/scheduler/resource_node.go`, for one resource and one flavor:

```text
guaranteed   = max(0, nominal - lendingLimit)        0 if there is no lendingLimit
shared       = nominal - guaranteed                  what the queue puts into the pool
pool         = sum of "shared" of all queues + the cohort's own quota
poolUsed     = sum over all queues of max(0, usage - guaranteed)
poolFree     = pool - poolUsed

usedInPool   = max(0, usage - guaranteed)
fromPool     = min(poolFree, shared - usedInPool + borrowingLimit)
available    = max(0, guaranteed - usage) + fromPool
```

A Workload fits if its request is at most `available`. Usage always fills the guaranteed part first.

Consequences:

- **`lendingLimit` is a guarantee.** The part that is not lent is always free for its owner, without any preemption. The price is that it stands idle when the owner has no work.
- **`borrowingLimit` is a brake.** It stops one queue from taking the whole pool, even at a moment when nobody else needs it.
- **A Cohort can have a quota of its own.** It is added to the pool and belongs to nobody. This suits a shared reserve.
- **Lowering a quota evicts nothing by itself.** `available` can become negative. New jobs wait until usage has fallen.
- **Nominal quota is what you type.** The sum of all quotas should match the machines that Kueue may use, after system pods and pods outside Kueue. In a cluster with node autoscaling, it can include nodes that do not exist yet.

### Flavors: which hardware

When a job is considered, Kueue goes through the flavors in the order of the list. It skips flavors whose taints the pods do not tolerate, and flavors whose node labels contradict the pods' node selector or required node affinity.

Two settings under `flavorFungibility` decide how hard it looks for a better flavor:

| Setting | Default | Meaning of the default |
|---|---|---|
| `whenCanBorrow` | `MayStopSearch` | If the job fits by borrowing in this flavor, take it and stop looking |
| `whenCanPreempt` | `TryNextFlavor` | If this flavor needs a preemption, look at the next flavors first |

So with the flavors `reserved` and `spot` in this order and default settings, a job prefers borrowing `reserved` GPUs of another team to its own `spot` GPUs. With `whenCanBorrow: TryNextFlavor` it uses its own spot quota first.

> [!warning] Use the same label key for sibling flavors
> Kueue compares only the label keys that a flavor itself declares. If one flavor has the label `spot: "true"` and another has `on-demand: "true"`, a job that asks for `spot: "true"` also matches the second flavor. Use one key with different values, for example `provisioning: spot` and `provisioning: on-demand`.

## Kueue: preemption

Kueue's preemption acts on whole jobs and on quota. It has nothing to do with the scheduler's preemption of pods on nodes.

| Policy of the ClusterQueue | Question it answers | Values (default first) |
|---|---|---|
| `withinClusterQueue` | May a job stop jobs in its own queue? | `Never`, `LowerPriority`, `LowerOrNewerEqualPriority` |
| `reclaimWithinCohort` | May a job that fits into the nominal quota stop jobs of queues that are borrowing? | `Never`, `LowerPriority`, `Any` |
| `borrowWithinCohort` | May a job that itself needs to borrow stop lower-priority borrowers? | `Never`, `LowerPriority` with an optional `maxPriorityThreshold` |

> [!warning] With the defaults, lent quota does not come back
> A cohort without `reclaimWithinCohort` lets others use your quota, but you cannot take it back. You wait until their jobs finish, which can be days for a training run. Set `reclaimWithinCohort: Any` on every queue that lends, or hold back a part with `lendingLimit`.

### The classic algorithm

It has three parts.

**Candidates.** Jobs in the own queue, according to `withinClusterQueue`. Jobs in other queues of the cohort, according to `reclaimWithinCohort`, but only if their queue currently uses more than its nominal quota. A job in a queue within its quota is never touched.

**Order.** Jobs of other queues first, then lower priority first, then the most recently admitted first.

**Selection.** Kueue takes candidates in this order and removes them in its snapshot until the new job fits. Before each one it checks again whether that queue is still borrowing. As soon as a queue is back at its nominal quota, the rest of its jobs is safe. At the end, Kueue goes through the chosen list backwards and gives back every job that turned out not to be needed.

This last step has a surprising effect. The list is built from the least important job upwards, but it is reduced by a different question: does the new job still fit if this one stays? A small low-priority job may survive, because the larger one that was added after it already frees enough. The second worked example shows it.

If the job does not fit even with all candidates gone, nobody is stopped.

### Priority: two different numbers

A job can carry a WorkloadPriorityClass in the label `kueue.x-k8s.io/priority-class`. Kueue uses it for the queue and for preemption. The pods do not see it. Without the label, Kueue takes the pod's PriorityClass.

**Rule of thumb:** give all batch pods the same low PriorityClass, and express the order between jobs with WorkloadPriorityClass. Otherwise the kube-scheduler may preempt single pods of a running job to place pods of another job, a decision that Kueue did not make. Test it by filling a small cluster and submitting a job with a higher class.

### Fair sharing

Classic borrowing is first come, first served. Kueue has two ways to change that, for two different questions:

| | Fair sharing (preemption based) | Admission fair sharing |
|---|---|---|
| Between | ClusterQueues and Cohorts | LocalQueues of one ClusterQueue |
| Based on | What is borrowed *now* | Usage in the *past*, which fades with a half-life |
| Effect | Order, and preemption until shares are balanced | Order between LocalQueues. It starts no preemption, but it influences who is chosen first as a victim |
| Switched on by | `fairSharing` in Kueue's configuration, for the whole installation | `admissionFairSharing` in the configuration, and `admissionScope` in the ClusterQueue |
| State | Stable since v0.7, not active until configured | Beta, needs the settings above |

The **share value** of a queue is the borrowed amount in relation to what the cohort can lend (derived from `pkg/cache/scheduler/fair_sharing.go`):

```text
share = max over all resources of ( borrowed x 1000 / lendable in the cohort ) / weight
```

A queue that stays within its nominal quota has share 0. The weight comes from `spec.fairSharing.weight` and defaults to 1. A queue with weight 0 that borrows anything has an infinite share: it is served last and stopped first. The maximum over all resources follows an idea called **dominant resource fairness**: what counts is the resource of which you take the largest part.

A job may then stop a job in another queue only if a *strategy* allows it. With both default strategies, tried in this order:

1. `LessThanOrEqualToFinalShare`: my share with the new job is at most their share *after* the loss.
2. `LessThanInitialShare`: my share with the new job is strictly less than their share *before* the loss.

The Kueue documentation contains a proof that two jobs in a flat cohort cannot preempt each other in circles under these rules. `borrowWithinCohort` cannot be used together with fair sharing.

### Admission checks

An AdmissionCheck adds a condition between "quota reserved" and "admitted". A controller, built in or your own, watches the Workload and sets the state of its check to `Pending`, `Ready`, `Retry` or `Rejected`. `Retry` releases the quota and tries again later. `Rejected` deactivates the Workload (`spec.active: false`), and a person must switch it on again.

Two checks are built in:

- **ProvisioningRequest.** Kueue creates a ProvisioningRequest, and Cluster Autoscaler answers whether the capacity exists or can be created. This closes the gap between quota and real nodes in a cluster that grows. With the class `check-capacity.autoscaling.x-k8s.io` it only checks. With `best-effort-atomic-scale-up.autoscaling.x-k8s.io` it may add nodes, and whether they arrive all together depends on the cloud provider. See [[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]].
- **MultiKueue** (beta, on by default). A manager cluster reserves quota, copies the Workload to worker clusters, and the first one that admits it runs the job. The manager mirrors the status back.

### All-or-nothing in Kueue

Kueue reserves quota for all pods of a job or for none. That is necessary, but not enough, because quota does not know the nodes. The project documentation lists four layers, and recommends adding them in this order:

1. **Quota admission.** Two jobs never share the last free quota.
2. **Topology-aware scheduling (TAS)**, beta and on by default, but inactive until a ResourceFlavor names a Topology object. Kueue then also tracks the free capacity of the nodes themselves, subtracts pods that it does not manage, and admits a job only if every pod has a place. The user can ask for one rack or block with an annotation on the pod template, for example `kueue.x-k8s.io/podset-required-topology`.
3. **ProvisioningRequest**, for clusters with node autoscaling.
4. **`waitForPodsReady`**, a safety net with a timer. If not all pods of an admitted job are ready in time, Kueue evicts the job, frees the quota and puts it back into the queue.

`waitForPodsReady` has been **on without any configuration since v0.19**. The defaults (from `apis/config/v1beta2/defaults.go`):

| Setting | Default | Effect |
|---|---|---|
| `timeout` | 30 minutes | Time from admission until all pods are ready |
| `recoveryTimeout` | Same as `timeout` | Time for a replacement pod to become ready in a job that was already running |
| `blockAdmission` | `false` | If `true`, jobs start one after the other, each only when the previous one is ready |
| `requeuingStrategy.backoffBaseSeconds` | 60 | Waits of about 60, 120, 240 seconds and so on, up to 3600 |
| `requeuingStrategy.backoffLimitCount` | Not set | It tries for ever |

> [!warning] A slow start looks like a failed start
> A job that needs more than 30 minutes to pull a huge image or load data before its readiness probe succeeds is stopped and started again, without end. Raise `timeout` for such clusters, or set a limit for the number of attempts so that somebody notices.

### Which workloads Kueue manages, and what happens when it is down

By default, Kueue touches only objects with the label `kueue.x-k8s.io/queue-name`. A Job without it starts at once and uses capacity that Kueue does not count, unless TAS is on. To close this gap, either create a LocalQueue with the name `default` in the namespace, which gives the label to every new job there, or set `manageJobsWithoutQueueName: true`.

Besides Jobs, the default configuration covers JobSet, TrainJob, LeaderWorkerSet, Ray, MPIJob, plain pods, Deployments and StatefulSets. Pods without a suspend switch are held with the scheduling gate `kueue.x-k8s.io/admission`. For a Deployment, Kueue creates one Workload for *each pod*, so half a Deployment can be admitted.

> [!warning] Kueue's webhooks are in the path of every new pod
> The default manifests install webhooks for pods, Jobs, Deployments and other kinds in all namespaces except `kube-system` and `kueue-system`, with `failurePolicy: Fail`, and run one replica of the manager (`config/components/webhook`, `config/components/manager`). If that pod is down, new pods and changes to existing pods are rejected almost everywhere, with or without a queue label. Run more than one replica, spread them over nodes, and remove the integrations that you do not use. [[05 - Admission Control, Webhooks and CEL Policies]] explains webhook failure in general.

Jobs that are already running continue while Kueue is down. Waiting jobs stay suspended.

## Group scheduling inside Kubernetes

Everything in this section needs the gates and the API version from the table above.

### Three objects

- **Workload** is a template. It lists up to 8 `podGroupTemplates`, each with a scheduling policy. A controller writes it once. Only the minimum counts can change later.
- **PodGroup** is one real group. It carries its own copy of the policy, and its status says whether the group was placed.
- **Pod**: `spec.schedulingGroup.podGroupName` names the group. The field is immutable.

The first alpha version, in v1.35, kept the groups inside the Workload. KEP-4671 explains why they were separated: the template lives long while groups come and go, hundreds of groups in one object could reach etcd's size limit, and every status change would compete for the same object.

A group has one of two policies:

| Policy | Meaning |
|---|---|
| `gang` with `minCount` | At least `minCount` pods must fit at the same time. Otherwise none is bound |
| `basic` | As many pods as possible are placed. The group is a unit for the queue and for observation only |

You can create a PodGroup by hand and point pods to it:

```yaml
apiVersion: scheduling.k8s.io/v1beta1
kind: PodGroup
metadata:
  name: solver-run-17
  namespace: research
spec:
  schedulingPolicy:
    gang:
      minCount: 4
```

Create the PodGroup before the pods, and never use the same name for a second run. The scheduler knows a group only by namespace and name.

### One cycle for the whole group

The order inside the scheduler (from the PodGroup Scheduling page and `pkg/scheduler/schedule_one_podgroup.go`):

1. **Gate.** The plugin `GangScheduling` holds the pods at PreEnqueue until the PodGroup exists and at least `minCount` of its pods exist. The group is one entry in the queue, and its priority sets its position.
2. **Snapshot.** The scheduler takes one snapshot of the cluster for the whole group.
3. **Check consistency.** All pods must have the same `schedulerName`, and the same priority and preemption policy as the group. If not, the group gets the reason `PodGroupError` and is not scheduled.
4. **Try.** It places pod after pod with the normal filter and score plugins, but only in the snapshot. After each pod, the plugin says whether `minCount` is reached, can still be reached, or cannot be reached any more. In the last case the cycle stops early.
5. **Decide.** If the minimum is reached, all pods that found a node go to binding, also those above the minimum. Pods that did not fit return to the queue. If the minimum is not reached, nothing is bound, and the scheduler tries preemption for the group.

**Why one cycle?** The first version let the pods pass one by one and wait at the Permit point until all had a node. That was correct, but waiting pods held their nodes, so two large groups could block each other. Now the places exist only inside one cycle. Nothing is held while nothing is decided.

**What is not guaranteed.** "All or nothing" ends with the decision. After it, each pod binds for itself. If a node fails in between, the group is incomplete. `minCount` is also not watched later: if running pods die, the rest continues. And the algorithm is greedy. It does not try other orders, so for a group with different kinds of pods, or with affinity between its pods, it can miss a solution that exists.

### Keeping a group close together

With `TopologyAwareWorkloadScheduling`, a group can name one node label:

```yaml
apiVersion: scheduling.k8s.io/v1beta1
kind: PodGroup
metadata:
  name: solver-run-18
  namespace: research
spec:
  schedulingPolicy:
    gang:
      minCount: 8
  schedulingConstraints:
    topology:
      - key: topology.example.com/rack
```

The scheduler makes one **placement**, a set of nodes, for each value of the label. It runs the group algorithm for each placement and scores those that work. By default, a placement scores better if it is filled more tightly and if more pods of the group fit. In large clusters it stops after enough feasible placements (`percentageOfPlacementsToScore`).

The choice is final for the life of the group. A replacement pod must go to the same rack, and it stays pending if that rack is full, even if another rack is empty. With pod affinity on a rack label, by comparison, the first pod chooses the rack alone, and the others may find it too small.

**CompositePodGroup** adds levels: for example, everything in one zone, and each group of workers in one rack of that zone. A tree can have at most 5 levels, each list at most 8 entries. Children of a gang must be gangs too.

### Preemption by and of groups

When a group does not fit, the scheduler looks for victims in the whole cluster at once, not node by node. It removes all lower-priority pods in its simulation, places the group with a preference for cheap victims, and then puts back as many victims as possible.

A running group can also be a victim. `disruptionMode` says how: `single` (the default) allows the scheduler to take one pod, `all` means all pods or none. `all` requires the `gang` policy.

> [!warning] `disruptionMode: all` binds only the scheduler
> A drain, a node failure, node pressure and the taint controller still remove single pods. The Deployment page says it explicitly for evictions through the API. For drains, use a PodDisruptionBudget for the group. For pods of a Job it must have `minAvailable` as a whole number ([[10 - Disruptions, Eviction and Graceful Shutdown]]).

### The Job integration

With `WorkloadWithJob`, you do not write these objects yourself:

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: solver
  namespace: research
spec:
  parallelism: 8
  completions: 8
  completionMode: Indexed
  scheduling:
    schedulingPolicy:
      gang: {}
    disruptionMode:
      all: {}
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: solver
          image: registry.example.com/solver:2.0.0
          resources:
            limits:
              nvidia.com/gpu: 1
```

The Job controller creates a Workload, then a PodGroup, then the pods. An empty `gang: {}` takes `parallelism` as the minimum. If the Job is suspended, the controller deletes the PodGroup and keeps the Workload. After a resume, there is a new group.

Points to know before you switch the gate on:

- **It affects every standalone Job.** A Job without `spec.scheduling` and without an owner also gets a Workload and a PodGroup, with the policy `basic`. Jobs of a CronJob do not.
- **Running Jobs are left alone.** A Job that started before the gate was enabled never gets a group.
- **If the objects cannot be used**, the controller creates no pods. The Job gets the condition `SchedulingBlocked`.

> [!warning] A disabled gate drops fields without an error
> The Job API accepts `schedulingConstraints` even if `TopologyAwareWorkloadScheduling` is off. The API server then removes the field from the PodGroup. The Job runs, but not in one rack. The same happens with `resourceClaims` and `DRAWorkloadResourceClaims`. If `WorkloadWithJob` itself is off, as it is by default, the API server drops the whole `spec.scheduling` from a new Job (`pkg/api/job/util.go`), and the pods are scheduled one by one. Always read back what was stored.

The Deployment integration works the same way, with one PodGroup for each active ReplicaSet. Gang scheduling there requires the strategy `Recreate`, so an update stops the whole service first ([[04 - ReplicaSets and Deployments]]).

### Two traps in groups

**The last pods of a Job.** The scheduler watches only pods that have not finished (`pkg/scheduler/scheduler.go`, a field selector on `status.phase`). Finished pods therefore do not count towards `minCount`. When some pods of a gang Job have succeeded and one of the others fails, the replacement may be held back for ever, because the group is now smaller than its minimum. Worked example 4 shows the numbers and the way out.

**One gated pod holds the group.** If any waiting pod of a group is held back at PreEnqueue, for example by a scheduling gate, the whole group waits (`pkg/scheduler/backend/queue/scheduling_queue.go`). This is true for `basic` groups as well.

### Kueue together with in-tree groups

Kueue v0.21 does not read `spec.scheduling`. It reserves quota, unsuspends the Job, and then the scheduler applies the gang. This is a useful pair: Kueue keeps the number of competing jobs small, and the gang prevents a half-started job. Its documentation names the combinations to avoid:

| Do not combine | Because |
|---|---|
| A gang with Kueue's partial admission (`kueue.x-k8s.io/job-min-parallelism`) | Kueue lowers `parallelism` below `minCount`. The Job cannot start, or cannot finish |
| Different topology labels in Kueue's TAS and in the PodGroup | Each chooses a domain without knowing of the other |
| Partial scale-up of elastic Jobs with `WorkloadWithJob` | The gated new pods hold the group |
| `schedulingGroup` in the pod template of a Job that Kueue manages | Kueue cannot see that group's minimum and holds quota even if the group does not exist |

## JobSet

A **JobSet** is a group of Jobs with one life cycle. Each entry of `replicatedJobs` is a Job template with a number of copies.

```yaml
apiVersion: jobset.x-k8s.io/v1alpha2
kind: JobSet
metadata:
  name: pretrain
  namespace: research
  labels:
    kueue.x-k8s.io/queue-name: training
spec:
  failurePolicy:
    maxRestarts: 3
  replicatedJobs:
    - name: workers
      replicas: 4
      template:
        spec:
          parallelism: 8
          completions: 8
          backoffLimit: 0
          template:
            spec:
              containers:
                - name: trainer
                  image: registry.example.com/trainer:3.0.1
                  resources:
                    limits:
                      nvidia.com/gpu: 1
```

This makes 4 Jobs with 8 pods each, `pretrain-workers-0` to `pretrain-workers-3`. What JobSet adds to them:

- **Stable names.** It creates a headless Service. Pod 5 of Job 2 is `pretrain-workers-2-5.pretrain`. Addresses are published before the pods are ready, so that the processes can find each other during start.
- **A common failure rule.** Without `failurePolicy`, the first failed Job fails the whole JobSet. With it, the default action recreates *all* Jobs, up to `maxRestarts` times. This fits programs that must restart together from a checkpoint. `backoffLimit: 0` above makes sure that one lost pod fails its Job at once. Rules can choose other actions for certain failure reasons, for example fail at once on a bug.
- **Order.** `dependsOn` starts one replicated Job only after another is ready or complete.
- **A common success rule**, for example "done when the driver is done".
- **Suspend**, so Kueue can hold all of it as one job with 32 pods.

Restarting only the failed Job (`RestartJob`), restarting in place and `spec.scheduling` for in-tree gangs exist in v0.13.1, but all three are alpha and off. JobSet's own API version is still an alpha version (`v1alpha2`).

## LeaderWorkerSet

A **LeaderWorkerSet** (LWS) is for services, not for jobs. It copies a *group* of pods: one leader and its workers. Its main use is a model that is too large for one machine, where one copy of the server consists of several pods.

```yaml
apiVersion: leaderworkerset.x-k8s.io/v1
kind: LeaderWorkerSet
metadata:
  name: llm
  namespace: product
spec:
  replicas: 3
  leaderWorkerTemplate:
    size: 4
    restartPolicy: RecreateGroupOnPodRestart
    workerTemplate:
      metadata:
        labels:
          app: llm
      spec:
        containers:
          - name: server
            image: registry.example.com/llm-server:1.8.0
            resources:
              limits:
                nvidia.com/gpu: 8
```

`replicas` counts groups and `size` counts pods in a group, the leader included. This is 3 x 4 = 12 pods and 96 GPUs. In the default mode, LWS creates one StatefulSet for the leaders and one StatefulSet with 3 workers for each leader.

- **Failure:** with `RecreateGroupOnPodRestart`, the default, one failed or restarted pod causes the whole group to be recreated. The other groups go on serving.
- **Scaling:** the `scale` subresource counts groups. A HorizontalPodAutoscaler sees the pods of the leaders, so the leader's metric must speak for its group.
- **Rollout:** `maxUnavailable` (default 1) and `maxSurge` (default 0) count groups. A surge of 1 means 4 more pods and 32 more GPUs here.
- **Names:** every container gets the address of its leader in `LWS_LEADER_ADDRESS`, the size of the group in `LWS_GROUP_SIZE` and its own number in `LWS_WORKER_INDEX`.
- **Gangs:** `spec.scheduling: {}` asks for one in-tree PodGroup for each group. It needs the alpha gate `WorkloadAwareScheduling` of LWS and the Kubernetes gates.

The same project contains **DisaggregatedSet**, which manages several LeaderWorkerSets as roles of one service, such as prefill and decode (see below), and updates them in step.

## Kubeflow Trainer and Volcano in outline

**Kubeflow Trainer** v2 is the successor of the Kubeflow Training Operator, whose kinds (`PyTorchJob`, `TFJob` and others) it replaces with one: **TrainJob**. The idea is a division of work. A platform team writes a (Cluster)TrainingRuntime, which is a JobSet template with settings for a framework such as PyTorch. A data scientist writes only a short TrainJob that names the runtime, the image and the number of nodes. Trainer creates a JobSet from both. Queueing comes from Kueue, and gangs from the in-tree API (alpha gate, off), Volcano or other schedulers.

```yaml
apiVersion: trainer.kubeflow.org/v1alpha1
kind: TrainJob
metadata:
  name: finetune
  namespace: research
  labels:
    kueue.x-k8s.io/queue-name: training
spec:
  runtimeRef:
    name: torch-distributed
  trainer:
    image: registry.example.com/finetune:0.4.0
    numNodes: 4
    resourcesPerNode:
      limits:
        nvidia.com/gpu: 8
```

**Volcano** takes another way. It is a complete batch scheduler that runs beside the default one. Pods choose it with `schedulerName: volcano`. It has had its own Queue, PodGroup and Job kinds for years, so it offers gangs, queues with borrowing, and topology without any Kubernetes feature gate. A Volcano Job has several `tasks` and a `minAvailable` for the gang.

- The scheduler works in **actions**, and each action asks **plugins**. The default configuration runs `enqueue, allocate, backfill`. `preempt` and `reclaim` are not in that list, so by default Volcano takes nothing back from anybody. Add them when you want it.
- The plugin `proportion` divides capacity between queues by weight. The plugin `capacity` works with fixed amounts for each queue and with borrowing. Use one of them, not both.

> [!warning] Two schedulers for the same nodes
> Each scheduler decides from its own view. Both can give the last GPU of a node to different pods at the same moment. The kubelet then rejects one of them. Give Volcano its own nodes, separated by a taint ([[03 - Placement - Affinity, Taints and Topology Spread]]), or let it schedule everything that uses GPUs.

## Which one do I need?

| Situation | Start with |
|---|---|
| Independent tasks, one team, enough room | A plain Indexed Job |
| Several teams share expensive nodes | Kueue. Nothing else in this list gives you quota with borrowing and works with the default scheduler |
| Pods of one job need each other, and jobs compete | Kueue with TAS and `waitForPodsReady`. In-tree gangs if you control the flags and accept a beta API |
| Several different Jobs that live and fail together | JobSet |
| Data scientists who should not write Kubernetes manifests | Kubeflow Trainer on top of JobSet and Kueue |
| A server that spans several machines | LeaderWorkerSet |
| A large batch system with its own scheduling rules, and people who can run a second scheduler | Volcano |

This table is my summary. GPUs themselves, how they are shared and how a pod asks for a certain model, are the topic of [[08 - Devices, GPUs and Dynamic Resource Allocation]]. Kueue can also count devices that are requested through ResourceClaims (beta, on by default).

## Serving models in outline

Serving a trained model is called **inference**. For large language models it differs from a web service in four ways: the pod starts slowly because it loads many gigabytes, requests differ in cost by a factor of a thousand, the server keeps useful state in GPU memory, and CPU usage says nothing about the load.

A model server works in two phases. **Prefill** reads the whole prompt and needs computing power. **Decode** writes the answer token by token and needs memory bandwidth. In between, the server keeps the intermediate results of the prompt in the **KV cache**. A second request with the same beginning can reuse them.

| Pattern | When | Built from |
|---|---|---|
| One pod is one copy | The model fits into one machine | Deployment and HorizontalPodAutoscaler |
| One group is one copy | The model needs several machines | LeaderWorkerSet |
| Separate prefill and decode | High load, and each phase should scale for itself | DisaggregatedSet, or two LeaderWorkerSets, and a router that knows both |
| Many small variants on one base model | Fine-tuned adapters (LoRA) that share the base model in memory | One pool of servers, routing by model name |

**Scaling.** Use a metric of the server, such as the number of waiting requests or the use of the KV cache, through a custom metric or KEDA ([[05 - Autoscaling Pods - HPA, VPA and KEDA]]). Because new pods need minutes, scale up early and down late.

**Starting.** Give the container a startup probe that allows for the loading time ([[02 - Pod Lifecycle, Probes and Termination]]). An image volume can deliver the model files as an image of its own ([[01 - Volumes and Ephemeral Storage]]).

**Routing.** A Service spreads connections without looking at the servers. For language models this is poor: one server may have a long queue, while another already has the prompt in its cache. The **Gateway API inference extension** solves this with one extra question for each request:

```mermaid
sequenceDiagram
  participant C as Client
  participant G as Gateway
  participant E as Endpoint picker
  participant M as Model server pod
  C->>G: request with model name and prompt
  G->>E: which pod? (Envoy external processing)
  E->>E: compare queue length, KV cache, loaded adapters
  E-->>G: address of one pod
  G->>M: forward the request
  M-->>C: answer, token by token
```

An **InferencePool** takes the place of the Service in an HTTPRoute:

```yaml
apiVersion: inference.networking.k8s.io/v1
kind: InferencePool
metadata:
  name: llm
  namespace: product
spec:
  selector:
    matchLabels:
      app: llm-frontend
  targetPorts:
    - number: 8000
  endpointPickerRef:
    name: llm-picker
    port:
      number: 9002
    failureMode: FailOpen
```

- The selector must match only pods that can answer a request. With a LeaderWorkerSet, that is normally the leader, so give leaders a label of their own.
- `failureMode` defaults to `FailClose`: if the picker does not answer, requests are dropped. With `FailOpen` the gateway chooses a pod itself. That is slower, but it works.
- `endpointPickerRef` was required in older releases. It is optional now, for gateways that bring their own picker. Check the documentation of your gateway.
- **The full endpoint picker has moved.** It now lives in the repository `llm-d/llm-d-router`, together with the kinds InferenceObjective and InferenceModelRewrite. The original repository keeps the InferencePool API, a small picker for tests, and the conformance tests. Older guides point to the wrong place.

The Gateway side is described in [[09 - The Gateway API]].

## Worked examples

> [!info] These examples are illustrative
> I worked them out by hand from the source code of Kubernetes v1.38.0 and Kueue v0.21.2, and checked the quota sums with a small script. Nothing was run on a cluster. Messages are put together from the format strings in the source.

### Example 1: a deadlock, and the same case with gangs

Ten GPUs are free. Job A and Job B arrive together. Each has 8 pods with 1 GPU each, and each needs all 8 to begin.

**Without groups.** The pods have the same priority, so the scheduler takes them by age, and the pods of A and B are mixed. After ten pods, the result can be:

| | Pods running | Pods pending | Progress |
|---|---|---|---|
| Job A | 5 | 3 | None, waits for 3 |
| Job B | 5 | 3 | None, waits for 3 |

All 10 GPUs are in use, and no work is done. No pod fails, so no controller reacts. A node autoscaler could help by adding 6 GPUs. Otherwise the state lasts until somebody deletes a job.

**With two gang PodGroups, `minCount: 8`.**

1. The scheduler takes group A from the queue. All 8 pods find a place in the snapshot. 8 are bound, 2 GPUs are left.
2. It takes group B. Pods 1 and 2 fit. Pod 3 does not. Now 2 are scheduled and 5 are not yet tried: 2 + 5 = 7, less than 8. The cycle stops here.
3. Nothing of B is bound. The scheduler looks for victims with a lower priority and finds none.
4. The PodGroup gets `PodGroupInitiallyScheduled=False` with the reason `Unschedulable` and a message that contains: `scheduling policy's minimum threshold (8) cannot be satisfied: 2 scheduled, 1 unschedulable, 5 not-evaluated`. Each pod says only `parent pod group "..." is unschedulable`.
5. When A finishes, the freed GPUs trigger a new attempt for B.

In between, 2 GPUs are idle, and a small job can use them. This is the price of a gang, and it is much lower than 10 idle GPUs.

**With Kueue** and a quota of 10 GPUs, B would not even have pods. It would stay suspended with `QuotaReserved=False`.

### Example 2: borrowing, lending and a surprising victim

The three ClusterQueues are those from the setup above: cohort `ml`, flavor `a100`, no fair sharing.

| Queue | Nominal | Borrowing limit | Lending limit | Guaranteed | Shared |
|---|---|---|---|---|---|
| `research` | 16 | 12 | - | 0 | 16 |
| `product` | 16 | - | 12 | 16 - 12 = 4 | 12 |
| `sandbox` | 0 | - | - | 0 | 0 |

The pool is 16 + 12 + 0 = 28. The other 4 of the 32 GPUs are only for `product`.

**Step 1.** `research` runs R1 (8 GPUs, priority 100) and R2 (8 GPUs, priority 100). Usage 16, pool used 16, pool free 12.

**Step 2.** R3 arrives in `research` (8 GPUs, priority 50). Available: min(12, 16 - 16 + 12) = 12. It fits. `research` now uses 24 and borrows 8. Pool free: 4.

**Step 3.** S1 arrives in `sandbox` (4 GPUs, priority 10). Available: min(pool free 4, no limit) = 4. It fits, all of it borrowed. Pool free: 0.

**Step 4.** The Job `rank-model` arrives in `product`: 3 pods with 4 GPUs each, 12 in total. Available: guaranteed 4 - 0, plus pool 0 = 4. It does not fit:

```text
insufficient unused quota for nvidia.com/gpu in flavor a100, 8 more needed
```

But 12 is within the nominal quota of 16, and `reclaimWithinCohort` is `Any`. So Kueue looks for victims.

- Candidates are the jobs of queues above their nominal quota: `research` (24 > 16) and `sandbox` (4 > 0).
- In order of priority: S1 (10), R3 (50), then R1 and R2 (100).

| Action in the snapshot | Pool free | Available to `product` | Fits 12? |
|---|---|---|---|
| Start | 0 | 4 | No |
| Remove S1 | 4 | 8 | No |
| Remove R3 | 12 | 16 | **Yes** |
| Give back S1 (check in reverse) | 8 | 12 | **Yes**, so S1 stays |

The only victim is **R3, with priority 50. S1, with priority 10, goes on running.** This looks unfair, but it follows from the goal of stopping as few jobs as possible. Without the last step, both would have been stopped. R1 and R2 were safe: once R3 was gone, `research` was back at its nominal 16.

**Step 5.** What the objects show:

1. The Workload of R3 gets `Evicted` with the reason `Preempted`, and `Preempted` with the reason `InCohortReclamation`. The Workload of `rank-model` waits with the reason `WaitingForPreemptedWorkloads`.
2. Kueue suspends the Job of R3. The Job controller deletes its pods. They get their grace period.
3. When the last pod has ended, R3's quota is released, and R3 goes back into its queue.
4. The next cycle admits `rank-model`: usage of `product` is 12, of which 12 - 4 = 8 are in the pool. Pool used: 16 + 4 + 8 = 28. The pool is full.
5. R3 waits. It needs to borrow, the pool is empty, and it may not preempt: R1 and R2 have a higher priority, and `borrowWithinCohort` is `Never`.

> [!tip] Quota says yes, the nodes may say no
> `rank-model` needs three nodes with 4 free GPUs each. If the 12 free GPUs are spread as 2 on each of six nodes, all three pods stay pending although the job is admitted. After 30 minutes `waitForPodsReady` evicts it. Topology-aware scheduling in Kueue would have seen this before the start.

### Example 3: the same cohort with fair sharing

Go back to the end of step 3, with fair sharing switched on, equal weights, and `reclaimWithinCohort: Any` in `sandbox` as well. The cohort can lend 28 GPUs in total.

| Queue | Borrowed | Share: borrowed x 1000 / 28 |
|---|---|---|
| `research` | 24 - 16 = 8 | 285.7 |
| `sandbox` | 4 | 142.9 |
| `product` | 0 | 0 |

A second job S2 arrives in `sandbox`. The pool is empty. May S2 stop R3?

| Request of S2 | New share of `sandbox` | Rule 1: at most the share of `research` without R3 (0) | Rule 2: less than its share before (285.7) | Result |
|---|---|---|---|---|
| 2 GPUs | 6 x 1000 / 28 = 214.3 | No | Yes | R3 is stopped |
| 4 GPUs | 8 x 1000 / 28 = 285.7 | No | No, equal is not less | S2 waits |

With 2 GPUs, the result is fairer but not better used: 8 GPUs are freed for a job of 2, and pool usage falls from 28 to 16 + 6 = 22. R3 cannot strike back. It needs 8, only 6 are free, and its share would again be 285.7, more than the 214.3 of `sandbox`. It can only wait. This is the trade-off of fair sharing with large jobs, and the reason why the strategies can be configured.

If `sandbox` had the weight 2, its shares would be halved. With 4 GPUs for S2 it would have 142.9, and R3 would be stopped.

Without fair sharing, S2 would wait in both cases, because `sandbox` has no quota of its own to reclaim.

### Example 4: the last pods of a gang Job

The Job `solver` from above has `parallelism: 8`, `completions: 8` and `gang: {}`, so `minCount` is 8.

1. All 8 pods start together. Pods 0, 1 and 2 succeed.
2. The node of pod 5 fails. The Job controller creates a replacement.
3. The scheduler now knows 4 running pods and the replacement: 5 in total. The three finished pods are not in its view.
4. 5 is less than 8. The replacement is held at PreEnqueue: `waiting for podgroup/research/<name> to meet its quorum`. No filter ever runs, so adding nodes changes nothing.
5. The Job stays at 3 of 8 completions, or 7 of 8 when the others are done.

**The way out:** lower the minimum. `spec.scheduling.schedulingPolicy.gang.minCount` is the one field that can be changed while the Job runs. The Job controller copies it to the Workload and the PodGroup, and a lower value triggers a new attempt. At this moment any value up to 5 helps. When the four others have finished, only 1 does.

**The better way:** ask whether the program needs a gang at all if its pods finish one by one. A program that communicates all the time normally ends in all pods together, and if one is lost, all must restart. That is the behaviour of JobSet, which creates all pods anew.

### Example 5: what one failure costs in a JobSet

The JobSet `pretrain` has 4 Jobs with 8 pods and `maxRestarts: 3`. It writes a checkpoint every 30 minutes, and a start takes 10 minutes. These times are invented.

1. One pod dies. With `backoffLimit: 0`, its Job fails at once.
2. No rule matches, so the default action applies: all 4 Jobs are recreated. 32 pods stop for the loss of one.
3. On average, half a checkpoint interval is lost: 15 minutes, plus 10 minutes to start. That is 25 minutes x 32 GPUs, about 13 GPU hours for each failure.
4. After the third restart, the next failure makes the JobSet `Failed`. In total it can run 1 + 3 = 4 times.

The numbers show what to improve. Checkpoints every 10 minutes reduce the loss to 5 + 10 = 15 minutes. A faster start, for example with images already on the node, helps as much. Also check `maxRestarts`: with one node failure a day, a run of two weeks needs far more than 3.

## Good practice

- **Documented:** set resource requests on every pod. Kueue's quota is calculated from them.
- **Documented:** combine quota with TAS, and keep `waitForPodsReady` as a safety net (Kueue, All-or-nothing Scheduling).
- **Documented:** keep the pods of one PodGroup alike, and put different roles into different groups (PodGroup Scheduling, workload design recommendations).
- **Documented:** use a new PodGroup name for every run.
- **Rule of thumb:** let the sum of nominal quotas be a little below the real capacity. Quota above it turns into pending pods. Test it by comparing `flavorsUsage` of the ClusterQueues with the allocatable GPUs of the nodes.
- **Rule of thumb:** every queue that lends has `reclaimWithinCohort: Any`, and every queue that needs capacity within minutes has a `lendingLimit` too. A reclaim takes at least the grace period of the victim.
- **Rule of thumb:** no preemption without checkpoints. Test it: stop a job by hand in the middle and see how much work it repeats.
- **Rule of thumb:** give every batch job an end, with `activeDeadlineSeconds` or Kueue's label `kueue.x-k8s.io/max-exec-time-seconds`. A stuck job holds its quota for ever.
- **Rule of thumb:** write admission rules for the queue label and the priority class label. By default, any user may name any WorkloadPriorityClass, and priority inflation follows ([[04 - Priority and Preemption]]).
- **Rule of thumb:** do not base a production platform on `spec.scheduling` before it is on by default. A beta API can still change.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| A Job stays suspended, no Workload exists | The kind is not in Kueue's `integrations`, the priority class does not exist, or Kueue is down | Read the events of the Job and Kueue's log |
| A Workload exists, `QuotaReserved=False`, reason `WaitingForQuota` | The quota is in use | Wait, or check who borrows |
| Reason `ExceedsMaxQuota` | The job is larger than nominal quota plus everything it may borrow. It can never start | Smaller job, higher limits |
| Reason `NoMatchingFlavor` | Node selector, affinity or taints match no flavor | Compare the pod template with the ResourceFlavors |
| Nothing at all is admitted in a queue | `Active=False` (missing flavor or check), `stopPolicy`, or `namespaceSelector` not set | `kubectl describe clusterqueue` |
| `QuotaReserved=True`, never `Admitted` | An AdmissionCheck is `Pending` | Look at `status.admissionChecks` of the Workload |
| Admitted, but the pods are pending | Quota without real room: fragmented nodes, other pods, quota too high | TAS, ProvisioningRequest, correct quotas |
| A job starts, stops after 30 minutes, and starts again | `waitForPodsReady` timeout | Find out why pods are not ready, or raise the timeout |
| You lent quota and cannot get it back | `reclaimWithinCohort` is `Never` | Set it, or use `lendingLimit` |
| A large job never starts, small ones do | `BestEffortFIFO` lets small jobs pass | `StrictFIFO`, higher priority, or an own queue |
| New pods are rejected with a webhook error in many namespaces | Kueue's manager is down | Restore it. Run more replicas |
| `FailedWorkloadCreate` on a Job | `WorkloadWithJob` is on, but the API `v1beta1` is not served | Set `--runtime-config` |
| Pods of a group stay pending with no scheduling attempt | PodGroup missing, fewer pods than `minCount`, or one pod with a scheduling gate | Count the unfinished pods, look for gates |
| PodGroup reason `PodGroupError` | Different scheduler names, priorities or preemption policies | Make them equal |
| `spec.scheduling` is missing from a stored Job | `WorkloadWithJob` is off on the API server | Enable the gates, create the Job again |
| A gang runs in several racks | The topology gate was off when the PodGroup was created | Enable the gate, recreate the group |
| A replacement pod stays pending, other racks are free | The group is bound to its first rack | Make room there, or restart the group |
| kube-scheduler does not start after the upgrade to v1.38 | The configuration lists `GangScheduling` under `permit`, or a flag sets a removed gate | Remove the entry |
| A LeaderWorkerSet recreates a group again and again | One pod fails at each start, and the restart policy recreates all | Fix the pod. Set `maxGroupRestarts` and `restartBackoff` |
| Requests to a model fail, all servers are healthy | The endpoint picker is down, `FailClose` | Several replicas of the picker, or `FailOpen` |

## Debugging

Go from the outside in. At each layer, ask whether it has said yes.

**1. Kueue: is the job admitted?**

```bash
kubectl get job rank-model -n product -o jsonpath='{.spec.suspend}'
kubectl get workloads.kueue.x-k8s.io -n product
kubectl describe workloads.kueue.x-k8s.io <name> -n product
```

The columns `Reserved in` and `Admitted` separate the two phases. The message of `QuotaReserved` names the resource, the flavor and the missing amount.

**2. Kueue: who has the quota?**

```bash
kubectl get clusterqueues -o wide
kubectl get clusterqueue research -o jsonpath='{.status.flavorsUsage}'
kubectl get --raw "/apis/visibility.kueue.x-k8s.io/v1beta2/clusterqueues/product/pendingworkloads"
```

`flavorsUsage` shows `total` and `borrowed`. The last command returns the waiting jobs in order, with their position.

**3. Kueue: who stopped my job?** The condition `Preempted` contains the UID of the job that took its place. With `JobUID`:

```bash
kubectl get workloads.kueue.x-k8s.io -A --selector=kueue.x-k8s.io/job-uid=<JobUID>
```

**4. Kubernetes groups: does the API exist, and was the group placed?**

```bash
kubectl api-resources --api-group=scheduling.k8s.io
kubectl get podgroups.scheduling.k8s.io -n research
kubectl describe podgroups.scheduling.k8s.io <name> -n research
```

If the first command lists only `priorityclasses`, the feature is off. The PodGroup has the detailed reason. The pods only point to it. The condition describes the *first* placement. Once `True`, it stays `True`, even if pods are lost later.

**5. Pods.** From here on it is an ordinary pending pod: events, node resources, taints ([[01 - The Scheduler - Queue, Cycle and Framework]]).

Useful metrics: `kueue_pending_workloads` (with the status `active` or `inadmissible`), `kueue_admission_wait_time_seconds`, `kueue_evicted_workloads_total` and `kueue_preempted_workloads_total` by reason. For groups in the scheduler: `scheduler_podgroup_schedule_attempts_total` by result.

### Where the docs and the code differ

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| Which pods count for a gang | "The number of Pods created for the PodGroup (both already scheduled and unscheduled)" must reach `minCount` (Gang Scheduling) | Pods in the phases `Succeeded` and `Failed` are filtered out of the scheduler's watch (`pkg/scheduler/scheduler.go`) and do not count | Example 4: a replacement near the end of a Job can hang |
| Who creates PodGroups | The Job controller "is the only built-in workload controller" (PodGroup API) | The ReplicaSet controller does it too, with the alpha gate `WorkloadWithDeployment`. The Deployment page describes it | The PodGroup page is behind |
| The `basic` policy | "each Pod is scheduled independently using standard Kubernetes behavior" (Scheduling Group) | The group is one queue entry and goes through the group cycle, as the policies page says. One gated pod holds all of them (`scheduling_queue.go`) | `basic` is not the same as no group |
| Minimal PodGroup | An example has only `priorityClassName` (Pod Group Disruption and Priority) | `schedulingPolicy` is required, with exactly one of `basic` and `gang` (`v1beta1/types.go`) | The example is rejected. Add a policy |
| Kueue: joining a cohort | `.spec.cohort` in the text of the ClusterQueue page | The field is `spec.cohortName` in `v1beta2`, as in the page's own examples | Use `cohortName` |
| Kueue: retry of a ProvisioningRequest | Wait = `backoffBaseSeconds` to the power of n | The base is doubled each time: 60, 120, 240 seconds (`pkg/workload/admissionchecks.go`) | The second retry comes after about 2 minutes, not after the maximum |
| Kueue: elastic Jobs | "Alpha", the gate must be enabled (Run A Kubernetes Job) | Beta and on since v0.18 (`pkg/features/kube_features.go`), as the Elastic Workloads page says | Only the annotation on the Job is needed |

## Checklist

- [ ] I know which gates and API versions my control plane has, and I do not rely on group features that are off.
- [ ] The versions of Kueue, JobSet and the others support my Kubernetes version.
- [ ] Nominal quotas together do not exceed the real capacity for batch work.
- [ ] Every ClusterQueue has a `namespaceSelector`, and preemption policies that somebody chose on purpose.
- [ ] Queues that lend can reclaim, or have a `lendingLimit`.
- [ ] Jobs without a queue label are impossible, or accepted knowingly.
- [ ] The timeout of `waitForPodsReady` is longer than the slowest normal start.
- [ ] Kueue's manager runs with several replicas, and unused integrations are removed.
- [ ] Every job that can be preempted writes and reads checkpoints.
- [ ] Every job has a time limit.
- [ ] If gangs are in use: priorities in a group are equal, no pod has a stray gate, and the PodGroup really contains the topology constraint.
- [ ] Model servers scale on a metric of the server, and have startup probes for the loading time.
- [ ] The endpoint picker has several replicas and a chosen `failureMode`.

## Try it yourself

These need a throwaway cluster that you can afford to break. No GPUs are needed. Use CPU as the resource with quota.

1. **Build the deadlock.** Fill a small cluster with two Jobs whose pods wait for each other, so that neither can start. Then let Kueue manage both with a fitting quota. Observe which objects exist in each case.
2. **Predict the victim.** Rebuild the cohort of example 2 with CPU instead of GPUs. Before you submit the last job, write down who will be stopped. Then change one priority or one size so that a different job is the victim.
3. **Quota without room.** Set a nominal quota higher than the capacity of your nodes. Observe the conditions of the Workload from admission until the timeout. Use a short timeout.
4. **Read back what you wrote.** On a cluster with `GenericWorkload` and `WorkloadWithJob` but without the topology gate, create a Job with a topology constraint. Compare the Job with its PodGroup.

## Sources

Kubernetes documentation (kubernetes.io, state of 2026-12-27):

- Workload API: `/docs/concepts/workloads/workload-api/`, with the pages on policies, disruption and priority, topology-aware scheduling, and the workloadbuilder library
- PodGroup API and lifecycle: `/docs/concepts/workloads/podgroup-api/`
- CompositePodGroup API: `/docs/concepts/workloads/compositepodgroup-api/`
- Scheduling Group: `/docs/concepts/workloads/pods/scheduling-group/`
- Gang Scheduling: `/docs/concepts/scheduling-eviction/gang-scheduling/`
- PodGroup Scheduling: `/docs/concepts/scheduling-eviction/podgroup-scheduling/`
- Workload-Aware Preemption: `/docs/concepts/scheduling-eviction/workload-aware-preemption/`
- Topology-Aware Workload Scheduling: `/docs/concepts/scheduling-eviction/topology-aware-scheduling/`
- Jobs, "Integrate with Workload APIs": `/docs/concepts/workloads/controllers/job/`
- Deployments, "Automatic PodGroup management": `/docs/concepts/workloads/controllers/deployment/`
- Kubernetes blog, 2026-12-17: "Kubernetes v1.38: Workload-Aware Scheduling Core Is Now Beta"

Kubernetes enhancement proposals (the GitHub repository `kubernetes/enhancements`):

- KEP-4671: Gang Scheduling
- KEP-5710: Workload-aware preemption
- KEP-5732: Topology-aware workload scheduling
- KEP-6012: CompositePodGroup API
- KEP-6089: Workload Aware Scheduling Controller APIs
- KEP-5547 (Job integration) and KEP-6276 (Deployment integration)
- KEP-5729: DRA: ResourceClaim Support for Workloads

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/features/kube_features.go`, `pkg/registry/scheduling/rest/storage_scheduling.go`, `pkg/controlplane/instance.go`
- `staging/src/k8s.io/api/scheduling/v1beta1/types.go`, `staging/src/k8s.io/api/scheduling/v1/types.go`
- `pkg/scheduler/schedule_one_podgroup.go`, `pkg/scheduler/algorithm_podgroup.go`, `pkg/scheduler/scheduler.go`, `pkg/scheduler/backend/queue/scheduling_queue.go`
- `pkg/scheduler/framework/plugins/gangscheduling/`, `pkg/scheduler/framework/plugins/topologyaware/`, `pkg/scheduler/framework/preemption/podgrouppreemption.go`
- `pkg/controller/job/job_scheduling_manager.go`, `pkg/apis/batch/validation/validation.go`

Kueue, the GitHub repository `kubernetes-sigs/kueue` at tag v0.21.2:

- Docs under `site/content/en/docs/`: Cluster Queue, Cohort, Resource Flavor, Workload, Preemption, Fair Sharing, Admission Check, ProvisioningRequest, MultiKueue, All-or-nothing Scheduling, Workload-Aware Scheduling, Topology-Aware Scheduling, Setup All-or-nothing with ready Pods, installation
- `apis/kueue/v1beta2/`, `apis/config/v1beta2/defaults.go`, `config/components/`, `pkg/features/kube_features.go`
- `pkg/cache/scheduler/resource_node.go`, `pkg/cache/scheduler/fair_sharing.go`, `pkg/scheduler/scheduler.go`, `pkg/scheduler/preemption/`, `pkg/controller/jobframework/reconciler.go`

Other projects:

- The GitHub repository `kubernetes-sigs/jobset` at tag v0.13.1: `api/jobset/v1alpha2/jobset_types.go`, `pkg/features/features.go`, `pkg/controllers/failure_policy.go`, docs (Concepts, Declarative Scheduling)
- The GitHub repository `kubernetes-sigs/lws` at tag v1.1.0: `api/leaderworkerset/v1/leaderworkerset_types.go`, `pkg/features/features.go`, docs (LeaderWorkerSet, Failure handling, Gang scheduling, DisaggregatedSet)
- The GitHub repository `kubeflow/trainer` at tag v2.4.0: `docs/operator-guides/`, `pkg/apis/trainer/v1alpha1/`
- The GitHub repository `volcano-sh/volcano` at tag v1.16.1: `README.md`, `pkg/scheduler/util.go`, `docs/user-guide/how_to_use_capacity_plugin.md`
- The GitHub repository `kubernetes-sigs/gateway-api-inference-extension` at tag v1.6.2: `README.md`, `api/v1/inferencepool_types.go`, `site-src/api-types/inferencepool.md`

## Self-check questions

1. A cluster runs v1.38.0 with default flags. A user creates a Job with `spec.scheduling.schedulingPolicy.gang: {}`. Is there a gang?
2. A ClusterQueue has a nominal quota of 20, a `lendingLimit` of 5 and usage 12. The cohort's pool has 3 free. How much is available to this queue, without a borrowing limit?
3. Why does Kueue suspend a Job in a webhook and not in its controller?
4. Team A lent 8 GPUs to team B with default settings. A new job of team A needs them. What happens?
5. In example 2, S1 has 8 GPUs instead of 4, in a pool that is larger by 4. `rank-model` still needs 8 more than is available. Who is stopped?
6. A Workload is `Admitted=True`, and its pods have been pending for 10 minutes. Name two causes and what will happen next.
7. Why does the scheduler evaluate a whole gang in one cycle instead of letting pods wait at the Permit point?
8. A LeaderWorkerSet has `replicas: 2`, `size: 5` and `maxSurge: 1`. How many pods can exist during a rollout?

> [!success]- Answers
> 1. No. `WorkloadWithJob` is off, so the API server drops the field when the Job is created, without an error. No Workload and no PodGroup are created, and the pods are scheduled one by one.
> 2. Guaranteed: 20 - 5 = 15. Of this, 15 - 12 = 3 is free. The pool gives 3 more. Together 6.
> 3. The webhook acts before the Job is stored. If a controller did it later, the Job controller might already have created pods.
> 4. It waits until B's job finishes. `reclaimWithinCohort` is `Never` by default.
> 5. S1. It is the first candidate because of its lowest priority, and 8 GPUs are enough. The search stops there, and R3 is not touched.
> 6. Quota is not capacity: the nodes may be fragmented, or pods outside Kueue use them. With the default configuration, Kueue evicts the job 30 minutes after admission and queues it again after a wait.
> 7. Pods that wait at Permit hold their nodes. Two large gangs could hold half of the cluster each and block one another. In one cycle, places are only simulated until the decision is made.
> 8. Up to 3 groups with 5 pods each, 15 pods. The surge counts groups, not pods.

**Next:** [[Kubernetes/06 Security/_landing]]
