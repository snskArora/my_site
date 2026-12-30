#kubernetes #scheduling

# Priority and Preemption

> [!abstract] What you will learn
> - How a PriorityClass name becomes a number on a pod, and why later changes to the class do not reach that pod.
> - What the two built-in `system-` classes are for, and why your applications should not use them.
> - The preemption algorithm step by step: which nodes are searched, which pods are chosen as victims, and all six rules that pick the winning node.
> - What a PodDisruptionBudget can and cannot do against the scheduler.
> - What happens between "victims chosen" and "pod running", including the nominated node and the background evictions.
> - How preemption differs from the other ways to lose a pod.
> - How to keep priorities useful: quotas per class, non-preempting classes, and the traps of priority inflation and starvation.

## Summary

Every pod has a **priority**, a whole number. A higher number means a more important pod. You do not write the number yourself. You name a **PriorityClass**, a cluster-wide object that maps a name to a number, and the API server copies the number into the pod.

The scheduler uses the number twice:

1. **Order.** Pending pods with a higher priority are tried first.
2. **Preemption.** If a pod fits on no node, the scheduler looks for a node where it would fit if pods with a *lower* priority were gone. If there is one, it deletes those pods, which are called **victims**. The pod that needs the room is the **preemptor**.

The facts that explain most surprises:

- **Only strictly lower priorities can be victims.** Pods of equal priority never preempt each other.
- **Preemption makes room. It does not place the pod.** The preemptor goes back to the queue, waits until the victims have stopped, and is then scheduled in a new attempt, perhaps on another node.
- **The first question about a node is how many disruption budgets it would break.** Only after that do the priorities of the victims count.
- **A PodDisruptionBudget is a preference here, not a barrier.** If every choice breaks one, the scheduler breaks one.
- **The search works on one node at a time.** Removing a pod on node A to make a pod fit on node B is not considered.
- **Victims keep their grace period.** A victim with a grace period of one hour can delay the preemptor by one hour.
- **Priority is not protection against everything.** When a node runs out of memory, the kubelet first looks at who uses more than requested, and at priority second.

Priority and preemption have been stable since v1.14, and `preemptionPolicy: Never` since v1.24. This text describes Kubernetes v1.38.0. "Derived" means that I read the behaviour in the source code of that version. The place of preemption in the scheduling cycle is described in [[01 - The Scheduler - Queue, Cycle and Framework]].

## PriorityClass

```yaml
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: business-critical
value: 100000
globalDefault: false
preemptionPolicy: PreemptLowerPriority
description: "Customer-facing services. Ask the platform team before you use it."
```

A PriorityClass has no namespace. It also has no `spec`: the fields sit at the top level.

| Field | Meaning | Can be changed later? |
|---|---|---|
| `value` | The priority. Required. From -2147483648 to 1000000000 for your own classes. | No |
| `preemptionPolicy` | `PreemptLowerPriority` (default) or `Never` | No |
| `globalDefault` | If `true`, the class applies to pods that name no class. Default `false`. | Yes |
| `description` | Free text for people | Yes |

To change a value, you must delete the class and create it again, or create a class with another name. The immutable fields are checked in `ValidatePriorityClassUpdate` (`pkg/apis/scheduling/validation/validation.go`).

### From the name to the number

A pod names the class in `spec.priorityClassName`:

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: checkout
  namespace: shop
spec:
  priorityClassName: business-critical
  containers:
    - name: app
      image: registry.example.com/checkout:2.1.0
      resources:
        requests:
          cpu: "2"
```

The work is done by the admission plugin `Priority`, which is on by default. When a pod is created, it does the following (derived from `plugin/pkg/admission/priority/admission.go`):

1. If the pod names a class, the plugin looks it up. If the class does not exist, the pod is rejected: `no PriorityClass with name business-critical was found`.
2. If the pod names no class, the plugin takes the class with `globalDefault: true` and writes its name into the pod. If there is no such class, the name stays empty, the priority is 0, and the policy is `PreemptLowerPriority`.
3. It writes the number to `spec.priority` and the policy to `spec.preemptionPolicy`. If you set one of these fields yourself to a different value, the pod is rejected.

**Why copy the values into the pod?** KEP-902 gives the reasons for the policy field, and says that `value` works the same way. The scheduler finds everything it needs in the pod and does not have to know PriorityClasses. And a later change to a class does not affect pods that already exist.

The consequences:

- **A new default class affects only new pods.** Pods that exist keep the priority they have.
- **Deleting a class does not touch running pods, but it blocks their replacements.** A Deployment that still names the class cannot create pods any more. Nothing fails until the first pod has to be replaced, perhaps weeks later.
- **The priority of a pod is fixed.** To change it, change the pod template. That starts a rollout.

Only one class can be the default. The API server rejects a second one: `PriorityClass <name> is already marked as default. Only one default can exist`. Two requests at the same moment can slip past this check. The plugin then uses the default class with the lowest value.

> [!warning] The number is not checked against permissions
> Any user who can create pods can name any PriorityClass. The documentation warns that a malicious user could create pods at the highest priority and so push out the pods of others. The protection is a ResourceQuota for the class, described below.

### The two system classes

| Class | Value | Meaning, from its description |
|---|---|---|
| `system-node-critical` | 2000001000 | Pods that must not be moved from their current node |
| `system-cluster-critical` | 2000000000 | Pods that must run in the cluster, but can be moved to another node if necessary |

Every API server creates them at start-up if they are missing (`pkg/registry/scheduling/rest/storage_scheduling.go`). The prefix `system-` is reserved, and so are values above 1000000000. kubeadm uses the node class for its control plane pods and `kube-proxy`, and the cluster class for CoreDNS.

A value of 2000000000 or more makes a pod **critical** for the kubelet as well. This has effects beyond scheduling: the kubelet's eviction code skips such pods, and the kubelet can stop other pods to admit one. If your own application runs in such a class and leaks memory, the kubelet sacrifices its neighbours first. Create your own classes for applications.

**Static pods** start on the node without passing through API admission first. The kubelet uses only the number in `spec.priority` and does not resolve the class name. The Pod object that represents a static pod in the API (the *mirror pod*) does pass admission, so the name and the number must match. kubeadm therefore writes both fields into its manifests.

### Non-preempting classes

With `preemptionPolicy: Never` a pod still goes ahead of lower priorities in the queue, but it never evicts anyone. It waits until enough room becomes free by itself. The typical use, from the documentation, is an important batch job that should be next in line without destroying work that is already running.

Two limits. The setting describes what the pod does to others. It does not protect the pod itself, which can be a victim like any other. And while the pod waits out its backoff after a failed attempt, pods with a lower priority may be scheduled before it and take the room.

## Priority in the scheduling queue

The plugin `PrioritySort` orders the active queue: higher priority first, and for equal priorities the older queue timestamp first. That is the whole rule. There is no ageing: a pod does not gain priority by waiting (derived from `pkg/scheduler/framework/plugins/queuesort/priority_sort.go`).

A pod with a high priority does not block the queue. If it cannot be scheduled, it leaves the active queue, and the scheduler continues with the next pod.

## The preemption algorithm, step by step

Preemption is the work of the plugin `DefaultPreemption` at the extension point PostFilter. It runs inside the scheduling cycle, and only when no node passed the filters. The steps are derived from `pkg/scheduler/framework/preemption/preemption.go` and `pkg/scheduler/framework/plugins/defaultpreemption/default_preemption.go`.

```mermaid
flowchart TD
  F["No node passed the filters"] --> E{"1. May this pod preempt now?"}
  E -->|"no"| W["Back to the queue, nomination unchanged"]
  E -->|"yes"| C["2. Keep nodes where removing pods could help"]
  C --> D["3. Dry run: choose victims on each node"]
  D --> N{"Any candidate?"}
  N -->|"no"| X["Back to the queue, nomination cleared"]
  N -->|"yes"| P["4. Pick one node with six rules"]
  P --> A["5. Delete the victims in the background, nominate the node"]
  A --> Q["Back to the queue, wait for the victims to stop"]
```

### Step 1: may this pod preempt now?

The answer is no in two common cases:

- The pod has `preemptionPolicy: Never`. The message is `not eligible due to preemptionPolicy=Never.`
- The pod preempted before, and it is still waiting. The check looks at the node in `status.nominatedNodeName`. If a pod with a lower priority is terminating there *because of a preemption*, the answer is `not eligible due to a terminating pod on the nominated node.`

The second check stops a waiting pod from evicting pods on one node after another. It counts only pods that carry the condition `DisruptionTarget` with the reason `PreemptionByScheduler`. A pod that terminates for another reason does not count. There is one exception: if the nominated node has become impossible for the pod, for example because of a new taint, it may preempt again at once.

### Step 2: which nodes are worth looking at?

Each filter plugin that rejects a node also says whether removing pods could change the answer.

| Removing pods could help | Removing pods cannot help |
|---|---|
| Not enough free CPU, memory or other resources | The request is larger than the whole node |
| A host port is taken | A taint that the pod does not tolerate, or a cordoned node |
| Anti-affinity against a pod that is there | `nodeSelector`, node affinity or `nodeName` does not match |
| The topology spread limit is exceeded | Required pod affinity is not satisfied, or the node lacks the topology label |
| The volume limit of the node is reached | The volume is in another zone |

The framework calls the left column `Unschedulable` and the right column `UnschedulableAndUnresolvable`. Only nodes of the left column continue. In events, the others are counted as `Preemption is not helpful for scheduling`.

### Step 3: choose the victims on each node

For each remaining node the scheduler plays the change through on a copy:

1. **Collect** all pods on the node with a priority lower than the preemptor's. If there are none, the node is out: `No preemption victims found for incoming pod`.
2. **Remove all of them** from the copy and run the filters again. If the preemptor still does not fit, the node is out.
3. **Sort** them by importance. The higher priority comes first. For equal priorities, the pod that started *earlier* is more important.
4. **Split** them into two groups: pods whose removal would violate a PodDisruptionBudget, and the rest.
5. **Reprieve.** Put the pods back one by one, first the budget group, then the rest, in each group from the most important to the least. After each one, run the filters. If the preemptor still fits, the pod is spared. If not, the pod is taken out again and becomes a victim.

**Why start by removing everything?** It answers the expensive question first. If the pod does not fit on a node without any lower pods, no selection of victims can help, and one run of the filters is enough to know it. Putting pods back in order of importance then saves the most important ones first. The price is a known gap: if the preemptor has a required affinity to a pod of lower priority, that pod is removed in the test, the affinity fails, and the node is dropped. The documentation recommends affinity only towards pods of equal or higher priority.

The result is not always the *smallest number* of victims. Suppose that 2 CPUs are needed, and the node holds a pod with priority 200 (2 CPUs) and two pods with priority 100 (1 CPU each). The pod with 200 is put back first and stays. Both small pods go. One victim would have been enough, but it would have been the more important one.

The quality of service class of a pod plays no role in any of this.

#### How budgets are counted

A **PodDisruptionBudget** (PDB) states how many pods of an application may be missing ([[10 - Disruptions, Eviction and Graceful Shutdown]]). The scheduler reads `status.disruptionsAllowed` and hands these permits out to the possible victims on the node, from the most important to the least. A pod that gets no permit is "violating". A pod listed in `status.disruptedPods` has already been approved by the eviction API and costs nothing.

This happens *before* it is known who will be spared. It has a consequence that surprises even experienced users. Take two pods of the same application, priority 200 and priority 100, one permit, and a need for one of them. The permit goes to the pod with 200. The pod with 100 is now "violating", is put back first, and stays. The pod with priority 200 is evicted. The budget holds, but the more important pod is gone. With no budget at all, the pod with 100 would have been the victim. (Derived from `FilterVictimsWithPDBViolation` in `preemption/util.go` and `SelectVictimsOnNode`.)

The scheduler only reads the budget. It does not write to it, unlike the eviction API, which reserves each eviction in the PDB. Two preemptions in quick succession can therefore both see the same free permit.

### Step 4: pick one node

Each node that passed step 3 is now a **candidate** with a list of victims. The scheduler applies the following rules in order. A rule is used only if the previous ones left a tie (`pickOneNodeForPreemption`).

| # | Rule | Preferred |
|---|---|---|
| 1 | Number of victims that violate a budget | Fewest |
| 2 | Priority of the most important victim | Lowest |
| 3 | Sum over all victims of (priority + 2147483648) | Smallest |
| 4 | Number of victims | Fewest |
| 5 | Start time of the oldest victim among those with the highest priority | Latest, so the shortest running time is lost |
| 6 | Still a tie | The first in the list. The list comes from a Go map, so the order is not predictable |

**Rule 3 is mostly a count.** The constant is there so that negative priorities work: without it, a node with several pods of priority -10 would have a lower sum than a node with one, and more pods would die. But the constant is so large that it dominates. As long as no victim has a negative priority, each additional victim costs at least 2147483648, and typical priorities are far smaller. In practice, rule 3 prefers fewer victims, and compares the priorities only if the numbers are equal. Rule 4 can then hardly ever decide anything. (My arithmetic from the source.)

### How many nodes are compared

The scheduler does not always look at every node. It starts at a random node and collects candidates until it has enough. "Enough" is 10% of the nodes from step 2, but at least 100, and never more than there are. Both numbers are arguments of the plugin:

```yaml
# not-validated: component configuration file, not an API object
apiVersion: kubescheduler.config.k8s.io/v1
kind: KubeSchedulerConfiguration
profiles:
  - schedulerName: default-scheduler
    pluginConfig:
      - name: DefaultPreemption
        args:
          apiVersion: kubescheduler.config.k8s.io/v1
          kind: DefaultPreemptionArgs
          minCandidateNodesPercentage: 10
          minCandidateNodesAbsolute: 100
```

For 5000 possible nodes, that is max(500, 100) = 500. For 800 nodes, max(80, 100) = 100. There is one refinement: the search does not stop while *every* candidate found so far violates a budget. It continues until it finds one that does not, or until it has seen all nodes.

So in a large cluster, the chosen node is the best of a sample. A better one may exist.

An extender (an external HTTP service called by the scheduler) that supports preemption can now remove candidates or change their victims, before step 4.

### Step 5: carry it out

The scheduler writes to the API in two places at the same time. This is **asynchronous preemption** (KEP-4832, gate `SchedulerAsyncPreemption`, beta, on by default since v1.33).

**In the scheduling cycle**, the failed attempt is recorded as usual. The preemptor goes back to the queue. The scheduler remembers the nomination in memory, records a `FailedScheduling` event, and writes the condition `PodScheduled: False` and `status.nominatedNodeName` to the pod.

**In the background** (`preemption/executor.go`), it does the following:

1. It clears `nominatedNodeName` on pods of lower priority that were nominated to the same node. They probably no longer fit, and can look for another place now.
2. For each victim, it adds the condition `DisruptionTarget: True` with the reason `PreemptionByScheduler`. Then it sends an ordinary DELETE for the pod, and records the event `Preempted` on it. All victims except the last are handled in parallel, and the last one follows. Victims that are already terminating are skipped.
3. While this runs, the preemptor is held back at PreEnqueue: `waiting for the preemption for this pod to be finished`. If a call fails, the preemptor is put back into the active queue and starts again.

**Why in the background?** Scheduling cycles run one after another. Before, the cycle waited for all these API calls, and no other pod could be placed in the meantime. The nomination is recorded before the next cycle starts, so other pods already respect the space.

The DELETE is not a request to the eviction API. This is why the API server cannot refuse it because of a budget. It also carries no grace period of its own, so each victim gets the one from its pod spec.

A victim may be in the middle of its own binding cycle, chosen for the node but not bound yet. The scheduler then tries to cancel that binding instead of deleting the pod. The event ends with `(in kube-scheduler memory).`

### Step 6: wait, and try again

The room is not free yet. A terminating pod counts with its full requests until the scheduler sees it finished or deleted. The delay for the preemptor is therefore:

```text
time = slowest victim's shutdown (at most its grace period, if the node responds)
     + time until the preemptor is tried again
     + image pull and start
```

When a victim disappears, the queue moves the preemptor back to be tried. The new attempt tests the nominated node first. If the pod fits there, it is taken, and no other node is examined.

`nominatedNodeName` is an expectation, not a reservation that nobody can touch:

| What happens while the pod waits | Result |
|---|---|
| A pod of lower or equal priority arrives | The filters count the waiting pod as if it were already on the node. The newcomer cannot take its room. |
| A pod of higher priority arrives | It ignores the nomination and may take the room. The first pod must try again, and may preempt again. |
| Another node becomes free | If the pod is tried again and does not fit on the nominated node, it can go to the other node. The victims have then died for nothing. |
| The scheduler restarts | The nomination is in the pod's status. The new process tries that node first, and the check in step 1 still works. |
| The preemptor is deleted | The victims are not saved. A deletion cannot be undone. |

Other schedulers in the same cluster do not take part in this protection, because the filter logic is part of each scheduler ([[01 - The Scheduler - Queue, Cycle and Framework]]).

## What the algorithm does not do

**No cross-node preemption.** Suppose pod P has zone-wide anti-affinity against pod Q. Q runs on node 2, and P could run on node 1 in the same zone if Q were gone. The scheduler tests node 1 by removing pods from node 1 only, so P stays pending. The documentation says that this may be added if there is enough demand and an algorithm with reasonable performance.

**No guaranteed budgets.** KEP-3280 proposed a field on the PriorityClass that would protect the budgets of important classes. It is not in the API of v1.38.

**No partial solutions.** If the pod would not fit even without all lower pods, nobody is evicted.

**No look at the victims' future.** The scheduler does not check whether a victim can run anywhere else. Its replacement may stay pending, or preempt someone even less important. This is a **preemption cascade**, shown in the second worked example.

## Newer forms of preemption

| Form | State in v1.38 | What differs |
|---|---|---|
| For an in-place resize, gate `InPlacePodVerticalScalingSchedulerPreemption` | Beta, on by default | The preemptor already runs. If the kubelet has to defer its resize, the scheduler can evict lower pods *on that node only*. `nominatedNodeName` is not used. It can be switched off per node in `spec.podPreemptionPolicy.disableResizePreemption` of the Node. See [[08 - Resource Requests, Limits and Quality of Service]]. |
| For groups of pods (workload-aware preemption), gate `GenericWorkload` | Beta, off by default | A PodGroup preempts as one unit, and the search covers the whole cluster instead of one node. A group can also be a victim, pod by pod or as a whole. See [[09 - Batch and AI Workloads - Kueue, JobSet and Friends]]. |
| For devices of Dynamic Resource Allocation, gate `DRAPreemption` | Alpha, off by default | Without it, the scheduler does not preempt pods to free such devices. See [[08 - Devices, GPUs and Dynamic Resource Allocation]]. |

**The kubelet has its own, separate preemption.** If a critical pod reaches a node without enough free resources, the kubelet stops other pods to admit it. This matters most for static pods, which no scheduler placed. It works differently (derived from `pkg/kubelet/preemption/preemption.go`): it goes by quality of service class, `BestEffort` pods before `Burstable` before `Guaranteed`, and tries to match the missing amount closely. The victims end as `Failed` with the reason `Preempting`.

## Preemption compared with eviction

These four mechanisms remove running pods. The full comparison, with grace periods and traces, is in [[10 - Disruptions, Eviction and Graceful Shutdown]]. This table shows only what priority does in each.

| Mechanism | Trigger | Who is chosen | Role of priority | Budget |
|---|---|---|---|---|
| Preemption | A pending pod fits nowhere | The algorithm above, based on *requests* | Decides who can be a victim, and helps to choose | Preferred, not guaranteed |
| API-initiated eviction | A client asks, for example `kubectl drain` | The client names the pod | None in the API server | Enforced |
| Taint-based eviction | A `NoExecute` taint on the node | Every pod that does not tolerate it | None | Ignored |
| Node-pressure eviction | The node runs short of memory, disk or process IDs | The kubelet ranks the pods, based on *usage* | Second, after "uses more than it requested" | Ignored |

The two that people mix up most are the first and the last. Preemption is a decision about *bookkeeping*: nobody is short of anything, but the requests do not add up. The victim may be idle and perfectly behaved. Node-pressure eviction is about a *real* shortage. A high-priority pod that uses more memory than it requested goes before a low-priority pod that stays within its request. A high priority is therefore no replacement for an honest memory request.

Priority can also decide the order in which pods stop in a graceful node shutdown.

## Limiting who can use a class

### A quota for a class

A **ResourceQuota** limits what a namespace may use. With a **scope** it counts only some pods, here those of one class:

```yaml
apiVersion: v1
kind: ResourceQuota
metadata:
  name: business-critical
  namespace: shop
spec:
  hard:
    pods: "10"
    requests.cpu: "20"
    requests.memory: 40Gi
  scopeSelector:
    matchExpressions:
      - scopeName: PriorityClass
        operator: In
        values: ["business-critical"]
```

The operators are `In`, `NotIn`, `Exists` and `DoesNotExist`. The quota compares the class *name*, not the number. A pod without a class in a cluster with a global default counts under the name of the default class, because the `Priority` plugin has already filled it in when the quota is checked. The scope has been stable since v1.17.

### Closing the default

A quota limits only the namespace it is in. A namespace *without* a quota may use the class freely. To reverse this, an administrator lists the class in the admission configuration of the API server (flag `--admission-control-config-file`):

```yaml
# not-validated: API server configuration file, not an API object
apiVersion: apiserver.config.k8s.io/v1
kind: AdmissionConfiguration
plugins:
  - name: ResourceQuota
    configuration:
      apiVersion: apiserver.config.k8s.io/v1
      kind: ResourceQuotaConfiguration
      limitedResources:
        - resource: pods
          matchScopes:
            - scopeName: PriorityClass
              operator: In
              values: ["business-critical"]
```

Now a pod with this class is accepted only in a namespace that has a matching quota with room left. Elsewhere the request fails with `insufficient quota to match these scopes`. If you list the `system-` classes, create the quota in `kube-system` *first*. Otherwise the replacements of CoreDNS and `kube-proxy` pods are rejected. On a managed platform you may not be able to set this flag. An admission policy can do the same job ([[05 - Admission Control, Webhooks and CEL Policies]]).

## Starvation and inflation

**Starvation.** There is no ageing, and preemption works only downwards. If the higher classes always fill the cluster, the lowest class never runs, and what does run is evicted again and again. The scheduler sees no problem in this. The answers lie outside it: more nodes ([[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]]), quotas for the higher classes, or a queueing system that knows about fair shares ([[09 - Batch and AI Workloads - Kueue, JobSet and Friends]]).

**Inflation.** Priority is relative. If each team moves its service to the highest class, all are equal again, and preemption stops working, because equal priorities cannot preempt each other. A new class above the others only starts the next round. The number of pods in a high class has to be limited by a quota, not by good will.

## The descheduler in outline

The scheduler places a pod once and never moves it. Preemption does not repair a bad distribution either: it acts only when a pod is pending. The **descheduler** (v0.37.0) is a separate project of the Kubernetes community for this. It runs as a Job, CronJob or Deployment, looks for pods that would be placed differently today, and evicts them. It does not place the replacements. That is left to the scheduler.

| | Preemption | Descheduler |
|---|---|---|
| Part of Kubernetes | Yes, in the scheduler | No, you install it |
| Trigger | A pending pod | Its own schedule |
| Goal | Room for one pod | Better balance, or rules that no longer hold (affinity, taints, spread) |
| Budgets | Best effort | Enforced, because it uses the eviction API |
| Priority | Victims are lower than the preemptor | Evicts only below a threshold, by default the value of `system-cluster-critical` |

According to its compatibility table, v0.37 supports Kubernetes v1.37. No release for v1.38 was available when I checked on 2026-12-28.

## Worked examples

> [!info] These examples are illustrative
> I calculated them by hand from the v1.38.0 source code, and checked them with a small script that repeats the selection rules. Nothing was run on a cluster. Messages are put together from the strings in the source.

### Example 1: three nodes, one budget

Each node has 4 CPUs that pods can use. CPU is the only scarce resource. The pod `checkout` has priority 1000, requests 2 CPUs, and is pending.

| Node | Pod | Priority | CPU | Started | Budget |
|---|---|---|---|---|---|
| node-a | `pay` | 2000 | 1 | 08:00 | |
| | `api` | 500 | 1 | 08:00 | |
| | `cache` | 100 | 2 | 09:00 | PDB `cache` |
| node-b | `report-1` | 300 | 2 | 08:00 | |
| | `web` | 300 | 1 | 09:00 | |
| | `batch` | 100 | 1 | 10:00 | |
| node-c | `report-2` | 300 | 2 | 08:00 | |
| | `report-3` | 300 | 2 | 11:00 | |

The PDB `cache` covers three pods in the cluster and has `maxUnavailable: 1`. One of them is already down, so `disruptionsAllowed` is 0.

All nodes are full. Each fails with `Insufficient cpu`, which preemption could solve. With three nodes, all are examined.

**node-a.** `pay` has a higher priority and is not touched. Possible victims: `api` and `cache`. Without them, 3 CPUs are free, so the node qualifies. There is no permit for `cache`, so it is in the budget group and is tried first.

| Put back | Free afterwards | Does `checkout` (2) fit? | Result |
|---|---|---|---|
| `cache` (2) | 1 | No | Victim, 1 violation |
| `api` (1) | 2 | Yes | Spared |

**node-b.** All three are possible victims, 4 CPUs free. The order is `report-1` (300, older), `web` (300), `batch` (100).

| Put back | Free afterwards | Fits? | Result |
|---|---|---|---|
| `report-1` (2) | 2 | Yes | Spared |
| `web` (1) | 1 | No | Victim |
| `batch` (1) | 1 | No | Victim |

**node-c.** 4 CPUs free. `report-2` is older and is put back first.

| Put back | Free afterwards | Fits? | Result |
|---|---|---|---|
| `report-2` (2) | 2 | Yes | Spared |
| `report-3` (2) | 0 | No | Victim |

**Which node wins?**

| Rule | node-a: `cache` | node-b: `web`, `batch` | node-c: `report-3` | Left |
|---|---|---|---|---|
| 1. Violations | 1 | 0 | 0 | b, c |
| 2. Highest victim | | 300 | 300 | b, c |
| 3. Sum | | 300 + 100 + 2 x 2147483648 = 4294967696 | 300 + 2147483648 = 2147483948 | **c** |

node-c wins, and `report-3` is deleted. The event on `checkout` reads:

```text
0/3 nodes are available: 3 Insufficient cpu. preemption: found a potential placement for pod on node node-c, preempting 1 victims
```

Three variations show the other rules:

- **The budget has one permit.** Then `cache` violates nothing, and rule 1 is a tie. Rule 2 compares 100, 300 and 300. node-a wins. One permit in the status of a PDB has moved the damage to another node.
- **node-b holds only two pods of priority 300 with 2 CPUs each, and the newer one started at 12:00.** node-b and node-c now tie on rules 1 to 4: no violation, 300, the same sum, one victim each. Rule 5 prefers the later start, 12:00 instead of 11:00. node-b wins.
- **No candidate without a violation exists.** Rule 1 still picks the lowest count. Somebody's budget is broken.

### Example 2: the timeline, and the cascade

`report-3` belongs to a ReplicaSet, has a grace period of 30 seconds, and needs 12 seconds to stop.

| Time | Who | What happens |
|---|---|---|
| 0 s | Scheduler | The attempt fails. PostFilter chooses node-c. `checkout` returns to the queue and is nominated to node-c, in memory at once and in its status through the API. |
| 0 s | Scheduler, background | Sets `DisruptionTarget` on `report-3` and sends the DELETE. The API server sets `deletionTimestamp`. |
| 0 s | ReplicaSet controller | Counts one pod too few and creates `report-4`, priority 300, 2 CPUs. |
| 0 s | kubelet on node-c | Runs the preStop hook, if there is one, and sends the stop signal. |
| soon after | Scheduler | Tries `report-4`. See below. |
| 12 s | kubelet | The containers are gone. The Pod object is removed from the API. |
| 12 s | Scheduler | Sees the deletion and tries `checkout` again. node-c is tested first and fits. The pod is bound. |

What about `report-4`? It needs 2 CPUs and also finds no node. It may preempt pods below 300:

- node-c: `checkout` is counted, because it is nominated with a higher priority. Nobody there is below 300. Out.
- node-b: only `batch` is below 300. Removing it frees 1 CPU. Not enough. Out.
- node-a: only `cache` is below 300. Removing it frees 2 CPUs. One candidate, one violation.

There is only one candidate, so it wins. **`cache` is evicted, and its budget is broken after all.** In the first preemption the scheduler avoided exactly this. It could not foresee the second one.

The replacement of `cache` has priority 100. No pod in the cluster is lower. It stays pending:

```text
0/3 nodes are available: 3 Insufficient cpu. preemption: 0/3 nodes are available: 3 No preemption victims found for incoming pod.
```

One pending pod caused two preemptions, and the shortage ended up where it belongs, at the lowest priority. The lesson: a preemption touches more pods than its event names, and a budget on a low class is weak when several classes above it compete for a full cluster.

### Example 3: the grace period decides the delay

A pod with priority 1000 preempts a database replica with `terminationGracePeriodSeconds: 3600` that needs 25 minutes to flush its data. During these 25 minutes:

1. The preemptor is pending, with `nominatedNodeName` set.
2. If it is tried again, for example because some other pod was deleted, and still does not fit, it does not preempt elsewhere. Its step 1 fails: a pod of lower priority is terminating on the nominated node because of a preemption.
3. If another node becomes free in the meantime, a new attempt can use it.

The documentation recommends a short or zero grace period for pods of low priority, to keep this gap small. The other solution is to keep pods with long shutdowns on nodes that the high classes cannot use, or to give them a higher priority.

## Good practice

- **Use few classes with wide gaps.** For example 0 for the default, 1000 for services, 10000 for critical services, and -1000 for work that may be interrupted. **Rule of thumb**, because the value cannot be changed later, and the gaps leave room for a new class. Test: for any two classes, everybody can say who should win. If Cluster Autoscaler adds your nodes, remember that it ignores pods with a priority below -10 by default (`--expendable-pods-priority-cutoff`): such a pod never causes a new node and does not keep a node from being removed ([[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]]).
- **Create classes before you need them, and never delete one that a template still names.** **Rule of thumb**, because a missing class blocks every new pod that names it. Search all workload templates first.
- **Keep the `system-` classes for node agents and cluster add-ons.** **Rule of thumb**, for the reasons given above.
- **Give important DaemonSets a high class.** **Documented**: the DaemonSet pod can then evict others if a node is full. Without it, the agent is missing on exactly the busiest nodes ([[06 - DaemonSets]]).
- **Limit every high class with a quota.** **Documented** as the protection against abuse.
- **Use `preemptionPolicy: Never` for urgent batch work.** **Documented** as the example use. It moves ahead in the queue without destroying work in progress.
- **Give low classes a short grace period.** **Documented.** Low-priority work should be safe to stop at any time.
- **Set correct memory requests as well.** **Documented**: under node pressure the kubelet first ranks pods by usage above their requests. Priority does not save a pod that uses more than it requested.
- **Do not rely on a PDB against preemption.** **Documented**: the scheduler respects budgets only as best effort. **Rule of thumb** for the rest: to be safe from it, a pod needs a priority at least as high as every pod that could compete with it.
- **Point required pod affinity at equal or higher priorities.** **Documented.**

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| A Deployment cannot create pods, event `FailedCreate` with `no PriorityClass with name ... was found` | The class was deleted or never created in this cluster | Create the class again. Install classes before the workloads that use them. |
| A high-priority pod stays pending and nobody is evicted | The reasons cannot be solved by removing pods, the class is non-preempting, or all pods have an equal or higher priority | Read the part after `preemption:` in the event |
| Victims are gone, but the preemptor is still pending | A slow victim, or a pod of higher priority took the room | Check for terminating pods on the nominated node, and what was scheduled there |
| Replicas die although a PDB exists | Preemption treats the budget as best effort | Raise the priority of the application, or limit the classes above it |
| Low-priority pods are evicted again and again | The cluster is full with higher classes | Add nodes, or limit the higher classes |
| After a new `globalDefault` class, new pods evict old ones | Old pods without a class still have priority 0. New ones have the default value. | Restart the old workloads in a controlled way, or use the value 0 for the default class |
| All pods are important and preemption never happens | Priority inflation: all values are equal | Fewer classes, and quotas |
| CoreDNS pods are rejected after a change to the admission configuration | A `system-` class was limited, and `kube-system` has no quota for it | Create the quota there |
| A critical application is stopped by the kubelet | Memory usage above the request. Priority comes second. | Correct the request |

## Debugging

Start with the pod that is pending:

```bash
kubectl -n shop get pod checkout -o jsonpath='{.spec.priorityClassName}{" "}{.spec.priority}{" "}{.spec.preemptionPolicy}{" "}{.status.nominatedNodeName}{"\n"}'
kubectl -n shop describe pod checkout
```

The last part of the `FailedScheduling` event tells you which step ended the search:

| Text after `preemption:` | Meaning |
|---|---|
| `found a potential placement for pod on node X, preempting N victims` | Preemption started. Wait for the victims on node X. |
| `not eligible due to preemptionPolicy=Never.` | The class does not preempt |
| `not eligible due to a terminating pod on the nominated node.` | It preempted before, and the victims are still stopping |
| `N Preemption is not helpful for scheduling` | On N nodes the obstacle is not a pod: a taint, a label, a zone, or a node that is too small |
| `N No preemption victims found for incoming pod` | On N nodes there is no pod of lower priority |
| `N Insufficient cpu`, or another normal reason | On N nodes the pod would not fit even without all lower pods |

To find out why a pod disappeared, look at the victim's events:

```bash
kubectl get events -A --field-selector reason=Preempted
kubectl get pods -A -o custom-columns=NS:.metadata.namespace,NAME:.metadata.name,NODE:.spec.nodeName,PRIO:.spec.priority --sort-by=.spec.priority
```

The event reads `Preempted by pod <UID> on node <node>`. It contains the UID of the preemptor and not its name, so find the pod with that `metadata.uid`. Events are deleted after some time, and the victim's object is gone too. If you need to answer such questions later, send events to a log system ([[03 - Events, Audit Logs and Tracing]]).

Metrics of the scheduler:

| Metric | Stability | What it tells you |
|---|---|---|
| `scheduler_preemption_attempts_total` | Stable | How often PostFilter ran for a pod. It also counts attempts that evicted nobody. |
| `scheduler_preemption_victims` | Stable | Histogram: victims per preemption |
| `scheduler_preemption_pdb_violations_total` | Alpha | Violated budgets. An alert on an increase is useful. |
| `scheduler_preemption_evaluation_duration_seconds` | Alpha | Time spent on the search, which blocks other pods |
| `scheduler_preemption_execution_duration_seconds` | Alpha | Time for the API calls |

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Resources in a quota with the `PriorityClass` scope | `ephemeral-storage`, `requests.ephemeral-storage` and `limits.ephemeral-storage` are allowed (Resource Quotas) | They are rejected with `unsupported scope applied to resource`. Only `pods` and the CPU and memory resources are valid (`IsResourceQuotaScopeValidForResource` in `pkg/apis/core/helper/helpers.go`) | Limit ephemeral storage with a quota without this scope |
| When a more important pod is evicted | Only if removing the lowest pods is not enough, or if budgets protect them (Pod Priority and Preemption) | Also if the budget would have allowed the eviction of the lower pod, but the permit was assigned to the higher one first (`preemption/util.go`, derived) | Do not mix priorities inside one PDB |
| A more important pod takes the nominated node | The scheduler clears `nominatedNodeName` of the first pod (Pod Priority and Preemption) | It clears the field at once only if the newcomer *preempts* on that node. If the newcomer simply fits, the old value stays until the next attempt of the first pod replaces or clears it (`preemption/executor.go`, derived) | The field can be out of date for a while |
| Priority of static pods | Set `priority`. `priorityClassName` is not supported (Node-pressure Eviction) | The kubelet ignores the name, but warns if only one of the two is set, because the mirror pod may be rejected (`pkg/kubelet/config/common.go`) | Set both, with matching values |

## Checklist

- [ ] I can say what priority each pod in my cluster has, including pods without a class.
- [ ] There are only a few classes, with gaps, and each has a description.
- [ ] No application uses a `system-` class.
- [ ] Every high class is limited by a quota, and I decided what happens in namespaces without one.
- [ ] Important DaemonSets have a class that lets them preempt.
- [ ] Low-priority work can be stopped at any time and has a short grace period.
- [ ] I do not count on a PDB to stop preemption.
- [ ] I can name the six rules for the node in order.
- [ ] I can tell from a `FailedScheduling` event why preemption did not help.
- [ ] I watch preemptions and violated budgets.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Predict the victim.** Fill a node with pods of three priorities. Write down who will be evicted when a pod of a higher class arrives, then create it. Observe the events of the victims and the field `nominatedNodeName`.
2. **Break a budget.** Protect a low-priority Deployment with a PDB that allows no disruption. First offer the scheduler a node with an unprotected victim, then remove that choice. Observe what happens to the protected pods, and compare it with a drain of the same node.
3. **Measure the gap.** Give a victim a long grace period and a process that ignores the stop signal. Observe how long the preemptor waits. Then create a pod with an even higher priority during the wait, and observe who gets the room.
4. **Close a class.** Put a quota with a `PriorityClass` scope into one namespace. Observe what happens at the limit, and in a namespace without a quota.

## Sources

Kubernetes documentation, kubernetes.io, source of 2026-12-27:

- Pod Priority and Preemption: `/docs/concepts/scheduling-eviction/pod-priority-preemption/`
- Workload-Aware Preemption: `/docs/concepts/scheduling-eviction/workload-aware-preemption/`
- Pod Group Disruption and Priority: `/docs/concepts/workloads/workload-api/disruption-and-priority/`
- Node-pressure Eviction: `/docs/concepts/scheduling-eviction/node-pressure-eviction/`
- Disruptions: `/docs/concepts/workloads/pods/disruptions/`
- DaemonSet: `/docs/concepts/workloads/controllers/daemonset/`
- Resource Quotas: `/docs/concepts/policy/resource-quotas/`
- Admission Control in Kubernetes: `/docs/reference/access-authn-authz/admission-controllers/`
- Guaranteed Scheduling For Critical Add-On Pods: `/docs/tasks/administer-cluster/guaranteed-scheduling-critical-addon-pods/`
- Scheduler Configuration: `/docs/reference/scheduling/config/`
- Dynamic Resource Allocation features, section Preemption: `/docs/concepts/resource-management/dynamic-resource-allocation/dra-features/`

Kubernetes Enhancement Proposals (`sig-scheduling`):

- KEP-268: Promote Pod Priority and Preemption to GA
- KEP-902: Add NonPreempting Option For PriorityClasses
- KEP-986: Resource Quota Scope Selectors
- KEP-1923: Prefer Nominated Node
- KEP-3280: Guarantee PodDisruptionBudget When Preemption Happens (not in the v1.38 API)
- KEP-4832: Asynchronous Preemption

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/scheduler/framework/preemption/preemption.go`, `executor.go`, `util.go`, `victims.go`
- `pkg/scheduler/framework/plugins/defaultpreemption/default_preemption.go`
- `pkg/scheduler/framework/plugins/queuesort/priority_sort.go`, `pkg/scheduler/framework/plugins/helper/resource_fit.go`
- `pkg/scheduler/framework/runtime/framework.go` (`RunFilterPluginsWithNominatedPods`), `pkg/scheduler/schedule_one.go`, `pkg/scheduler/util/utils.go`
- `pkg/scheduler/apis/config/v1/defaults.go`, `pkg/scheduler/metrics/metrics.go`
- `plugin/pkg/admission/priority/admission.go`, `pkg/apis/scheduling/types.go`, `pkg/apis/scheduling/v1/helpers.go`, `pkg/apis/scheduling/validation/validation.go`
- `pkg/registry/scheduling/rest/storage_scheduling.go`
- `pkg/quota/v1/evaluator/core/pods.go`, `pkg/apis/core/helper/helpers.go`, `staging/src/k8s.io/apiserver/pkg/admission/plugin/resourcequota/controller.go`
- `pkg/kubelet/preemption/preemption.go`, `pkg/kubelet/types/pod_update.go`, `pkg/kubelet/config/common.go`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`

Other projects:

- The GitHub repository `kubernetes-sigs/descheduler` at tag v0.37.0, `README.md` and `pkg/descheduler/evictions/evictions.go`

## Self-check questions

1. You raise the value of an important class by deleting it and creating it again. What changes for the pods that already use it?
2. Two pods have the same priority. One is pending and one is running on the only node. Can the first preempt the second?
3. Node X would lose one pod of priority 50 whose budget allows nothing. Node Y would lose three pods of priority 900 without budgets. The preemptor has priority 1000. Which node is chosen, and by which rule?
4. Two nodes tie on violations, and the highest victim has priority 300 on both. Node X has one more victim, with priority 0. Which rule decides, and for which node?
5. A pod has `nominatedNodeName: node-c`. Why is it not certain that it will run there?
6. Why can the API server not protect a PodDisruptionBudget against the scheduler, although it protects it against `kubectl drain`?
7. A pod is pending with `3 Preemption is not helpful for scheduling`. Would a higher priority help?
8. A pod with priority 100000 uses twice the memory it requested, and the node runs short of memory. Its neighbour has priority 0 and stays within its request. Who goes first, and why is this not a contradiction to priority?

> [!success]- Answers
> 1. Nothing. The number was copied into each pod at creation. Only new pods get the new value.
> 2. No. Only pods with a strictly lower priority can be victims.
> 3. Node Y, by rule 1. The number of violated budgets is compared before any priority.
> 4. Rule 3. The sum for node X is larger by 0 + 2147483648, because each victim adds the constant. The node with fewer victims wins.
> 5. The nomination does not bind anything. A pod of higher priority can take the room, or the pod can be placed on another node that becomes free first.
> 6. `kubectl drain` uses the eviction API, which checks the budget. The scheduler sends an ordinary DELETE for the pod, and no budget check applies to it. The scheduler only considers the budget when it chooses.
> 7. No. On these nodes the obstacle is not another pod but, for example, a taint, a label, or a node that is too small.
> 8. The pod with priority 100000. For node-pressure eviction the kubelet first asks who uses more than requested. Priority is second. The priority still works in the scheduler, which decides by requests.

**Next:** [[05 - Autoscaling Pods - HPA, VPA and KEDA]]
