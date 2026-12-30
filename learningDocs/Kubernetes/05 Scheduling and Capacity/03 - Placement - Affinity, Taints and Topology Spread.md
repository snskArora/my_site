#kubernetes #scheduling

# Placement - Affinity, Taints and Topology Spread

> [!abstract] What you will learn
> - The exact rule behind each placement control: `nodeSelector`, node affinity, pod affinity and anti-affinity, taints and tolerations, topology spread constraints and `nodeName`.
> - How the controls combine, and why a pod can match every rule separately and still have no node.
> - How to calculate skew by hand, including `minDomains`, `matchLabelKeys` and the two node inclusion policies.
> - Which taints Kubernetes adds by itself, which tolerations it adds to your pods, and when a tainted node loses its running pods.
> - What happens to a good spread during a rollout, a scale-down and a zone failure, because spread is checked only when a pod is scheduled.
> - How to read a `FailedScheduling` event and find the control that rejected each node.

## Summary

The scheduler chooses a node for every pod that has none. Without instructions from you it looks at resources, taints and some soft spreading. The fields in this file let you say more. They fall into three groups, by what they look at:

| Question | Control | Set on | Looks at |
|---|---|---|---|
| Which nodes may or should this pod use? | `nodeSelector`, node affinity | Pod | Labels of nodes |
| Which pods does this node refuse? | Taints, answered by tolerations | Node and pod | Taints of the node, tolerations of the pod |
| Where should this pod be relative to other pods? | Pod affinity and anti-affinity, topology spread constraints | Pod | Labels of running pods, grouped by a label of their nodes |

Five rules explain most of what you will see:

1. **Every hard rule must pass.** Hard rules are joined with AND. A node that fails one is out. If all nodes are out, the pod stays `Pending`.
2. **Soft rules only rank what is left.** They never exclude a node, and they compete with the other scores.
3. **The check happens once, at scheduling time.** Kubernetes does not move a running pod because a label changed or a zone became crowded. The exception is a taint with the effect `NoExecute`, which removes running pods.
4. **A toleration is permission, not attraction.** It lets a pod use a tainted node. It does not send the pod there.
5. **Spread is counted, not planned.** For each new pod, the scheduler counts the matching pods that exist now. It does not know about future replicas, a rollout in progress or zones that have no nodes.

This file describes Kubernetes v1.38.0. "Derived" marks behaviour that I read in the source code, with the path. The queue and the scheduling cycle are in [[01 - The Scheduler - Queue, Cycle and Framework]], and the scoring formulas are in [[02 - Scheduler Plugins One by One]].

## The common ground

### Hard, soft and "ignored during execution"

Affinity fields have long names that are easy to read in halves:

| Part of the name | Meaning |
|---|---|
| `requiredDuringScheduling` | A hard rule. Checked while nodes are filtered. |
| `preferredDuringScheduling` | A soft rule with a weight from 1 to 100. Used while nodes are scored. |
| `IgnoredDuringExecution` | If the facts change later, the running pod stays. |

A variant `requiredDuringSchedulingRequiredDuringExecution` appears only as a commented-out, "not yet implemented" field in the API types. Of the controls in this file, only `NoExecute` taints act on running pods.

The other controls have the same split under other names: `NoSchedule` against `PreferNoSchedule` for taints, and `DoNotSchedule` against `ScheduleAnyway` for spread.

### Topology keys and domains

Pod affinity and spread both have a `topologyKey`. This is the key of a **node** label. All nodes with the same value for that key form one **domain**. With `kubernetes.io/hostname`, each node is normally its own domain. With `topology.kubernetes.io/zone`, each zone is one. A zone is a group of machines that can fail together, for example one data centre of a cloud region.

Kubernetes sets or uses these labels ([[07 - Namespaces, Labels, Annotations and Selectors]] explains labels in general):

| Node label | Set by | Remark |
|---|---|---|
| `kubernetes.io/hostname` | kubelet | Not guaranteed to equal the node name |
| `kubernetes.io/os`, `kubernetes.io/arch` | kubelet | For mixed clusters |
| `topology.kubernetes.io/zone`, `topology.kubernetes.io/region` | kubelet or cloud controller, only with a cloud provider | On your own hardware you must set them |
| `node.kubernetes.io/instance-type` | kubelet or cloud controller | Only with a cloud provider |

The documentation says it is safe to assume that topology labels do not change on a node. Follow that yourself: replace a node rather than relabel its zone.

### What can be changed later

The placement fields of an existing Pod are almost entirely fixed. Validation allows only this (`pkg/apis/core/validation/validation.go`):

- You may add tolerations, and change `tolerationSeconds` of an existing one. You may not remove one.
- If the pod still has a scheduling gate, you may narrow its `nodeSelector` and its required node affinity. You may not widen them. Gates are explained in [[01 - The Scheduler - Queue, Cycle and Framework]].

For a Deployment, you edit the pod template instead. That starts a rollout with new Pods ([[04 - ReplicaSets and Deployments]]).

## Choosing nodes: nodeSelector and node affinity

### nodeSelector

`nodeSelector` is a map of labels. The node must have **all** of them, with exactly these values. It is the simplest tool, and often enough:

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: web
spec:
  nodeSelector:
    kubernetes.io/arch: arm64
    disktype: ssd
  containers:
    - name: web
      image: registry.example.com/web:1.4.2
```

### Required node affinity: OR outside, AND inside

Node affinity says the same with more operators. Its structure decides its meaning:

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: web
spec:
  affinity:
    nodeAffinity:
      requiredDuringSchedulingIgnoredDuringExecution:
        nodeSelectorTerms:
          - matchExpressions:
              - key: disktype
                operator: In
                values: [ssd, nvme]
              - key: topology.kubernetes.io/zone
                operator: NotIn
                values: [zone-c]
          - matchExpressions:
              - key: dedicated
                operator: In
                values: [web]
  containers:
    - name: web
      image: registry.example.com/web:1.4.2
```

- The entries of `nodeSelectorTerms` are joined with **OR**. One matching term is enough.
- The expressions inside one term are joined with **AND**.
- `nodeSelector` and required node affinity are joined with **AND**.

So this pod may run on a node that is (SSD or NVMe, and not in `zone-c`) or (dedicated to `web`). A common mistake is to write two expressions as two terms. That turns "SSD *and* zone A" into "SSD *or* zone A". The pod still schedules, sometimes in the wrong place, and no error appears.

| Operator | Matches when | If the node lacks the label |
|---|---|---|
| `In` | The value is in the list | No match |
| `NotIn` | The value is not in the list | **Match** |
| `Exists` | The label exists | No match |
| `DoesNotExist` | The label does not exist | Match |
| `Gt`, `Lt` | The node's value is an integer greater or less than the single given value | No match |

The `NotIn` row surprises people. "Not in `zone-c`" is also true for a node with no zone label. If you mean "in a known zone, but not C", add `Exists` for the same key.

Two more details:

- **An empty term matches nothing.** At least one term is required. A term with neither `matchExpressions` nor `matchFields` selects no node.
- **`matchFields`** compares fields of the Node object. Only `metadata.name` is supported, with `In` or `NotIn` and exactly one value. The DaemonSet controller uses it to aim each Pod at one node ([[06 - DaemonSets]]). For a single node, it is better than `nodeName`, because the scheduler still does its other checks.

### Preferred node affinity

Each entry has a `weight` and one `preference` term. For each node, the scheduler adds up the weights of all entries that match. A higher sum is better.

The weight is **not** a percentage and not a guarantee. The sums are scaled so that the best node gets 100. Then they are multiplied by the weight of the plugin (2 by default) and added to the scores for free resources, spread, taints and others. With a single preferred rule, weight 1 and weight 100 therefore give the same result. Weights matter only relative to each other, within one pod. The arithmetic is in [[02 - Scheduler Plugins One by One]].

### Labels as a security boundary

If you use labels to keep sensitive workloads on trusted nodes, a compromised node must not be able to give itself the label. The admission plugin `NodeRestriction` stops kubelets from setting labels with the prefix `node-restriction.kubernetes.io/`. **Documented:** use this prefix for isolation, with the Node authorizer and `NodeRestriction` enabled ([[03 - Authorization and RBAC]]).

### Affinity set by the administrator

A scheduler profile can carry `addedAffinity`, which applies to all pods that use the profile, in addition to their own rules. Users cannot see it in their Pod. They only see the message `node(s) didn't match scheduler-enforced node affinity`. A RuntimeClass can also add a node selector and tolerations to pods that use it, during admission. If its selector conflicts with the pod's own, the API server rejects the pod.

## Refusing pods: taints and tolerations

A **taint** is a mark on a node: a key, an optional value and an effect. It repels every pod that does not have a matching **toleration**. The direction is what makes taints useful. With affinity, each pod must opt out of the special nodes. With a taint, the node refuses by default, and only the few pods that belong there need a change.

```text
kubectl taint nodes node-7 dedicated=db:NoSchedule
kubectl taint nodes node-7 dedicated=db:NoSchedule-
```

The first command adds the taint, the second, with the trailing minus, removes it. A node can have several taints, but each pair of key and effect only once.

### The three effects

| Effect | New pods without a toleration | Running pods without a toleration |
|---|---|---|
| `PreferNoSchedule` | Avoid the node if possible | Stay |
| `NoSchedule` | Not scheduled there | Stay |
| `NoExecute` | Not scheduled there | Deleted |

### The matching rule

A toleration matches a taint if all three parts match:

| Part | Rule |
|---|---|
| Effect | Equal, or the toleration's `effect` is empty, which means all effects |
| Key | Equal, or the toleration's `key` is empty, which means all keys. An empty key requires `operator: Exists` |
| Value | With `Equal` (the default), the values must be equal. With `Exists`, the value is not compared and must not be set |

Think of it as a filter. Take all taints of the node, and cross out each one that any toleration of the pod matches. The taints that remain act on the pod. **Every** `NoSchedule` and `NoExecute` taint must be crossed out before the pod can be scheduled there.

| Node taints | Pod tolerations | Schedulable? | Already running? |
|---|---|---|---|
| `dedicated=db:NoSchedule` | none | No | Stays |
| `dedicated=db:NoSchedule` | `dedicated` `Exists`, `NoSchedule` | Yes | Stays |
| `dedicated=db:NoSchedule` | `dedicated` `Equal` `web`, `NoSchedule` | No, the value differs | Stays |
| `dedicated=db:NoExecute` | `dedicated` `Exists`, `NoSchedule` | No, the effect differs | Deleted |
| `dedicated=db:NoSchedule`, `gpu=yes:NoSchedule` | `dedicated` `Exists`, `NoSchedule` | No, `gpu` remains | Stays |
| anything | `operator: Exists` only | Yes | Stays |

The last row is the toleration for everything. It suits a few node agents. On an ordinary application it also means "never leave a dead node", as shown below.

**Numeric operators.** `Gt` and `Lt` compare the taint's value with the toleration's value as integers. They need the feature gate `TaintTolerationComparisonOperators`, which is alpha since v1.35 and off by default. Without it, the API server rejects a new pod that uses them.

### Dedicated nodes need two halves

A toleration does not attract. To dedicate nodes to a group you need both halves:

1. A **taint** on the nodes keeps other pods out.
2. A **label** on the nodes, and a node selector or required affinity in the group's pods, keep these pods in.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: db-0
spec:
  nodeSelector:
    dedicated: db
  tolerations:
    - key: dedicated
      operator: Equal
      value: db
      effect: NoSchedule
  containers:
    - name: db
      image: registry.example.com/db:3.1.0
```

> [!warning] A taint alone is not a security boundary
> Anyone who may create pods can write any toleration, unless an admission policy forbids it. The admission plugins `PodTolerationRestriction` and `PodNodeSelector` limit this by namespace, but both are alpha and disabled by default. A policy is another way ([[05 - Admission Control, Webhooks and CEL Policies]], [[11 - Multi-Tenancy]]).

### Taints that Kubernetes adds itself

| Taint key | Effect | Added when | Added by |
|---|---|---|---|
| `node.kubernetes.io/not-ready` | `NoSchedule` and `NoExecute` | Condition `Ready` is `False`. The `NoSchedule` one is also put on each new Node | Node lifecycle controller. For new Nodes, the admission plugin `TaintNodesByCondition` |
| `node.kubernetes.io/unreachable` | `NoSchedule` and `NoExecute` | Condition `Ready` is `Unknown` | Node lifecycle controller |
| `node.kubernetes.io/memory-pressure` | `NoSchedule` | Condition `MemoryPressure` is `True` | Node lifecycle controller |
| `node.kubernetes.io/disk-pressure` | `NoSchedule` | Condition `DiskPressure` is `True` | Node lifecycle controller |
| `node.kubernetes.io/pid-pressure` | `NoSchedule` | Condition `PIDPressure` is `True` | Node lifecycle controller |
| `node.kubernetes.io/network-unavailable` | `NoSchedule` | Condition `NetworkUnavailable` is `True` | Node lifecycle controller |
| `node.kubernetes.io/unschedulable` | `NoSchedule` | `spec.unschedulable` is `true`, for example after `kubectl cordon` | Node lifecycle controller |
| `node.kubernetes.io/out-of-service` | You choose, normally `NoExecute` | You know that the machine is off | You ([[10 - Disruptions, Eviction and Graceful Shutdown]]) |
| `node.cloudprovider.kubernetes.io/uninitialized` | `NoSchedule` | The kubelet starts with an external cloud provider | kubelet. The cloud controller removes it |
| `node.cloudprovider.kubernetes.io/shutdown` | `NoSchedule` | The cloud says the machine is shut down | Cloud node lifecycle controller |
| `node-role.kubernetes.io/control-plane` | `NoSchedule` | kubeadm sets up a control plane node | kubeadm |

The scheduler reads taints, not conditions. That keeps one rule for all node problems, and lets you override each problem with a toleration.

Note the pairs in the first two rows. `NoSchedule` stops new pods at once. `NoExecute` is added through a rate-limited queue, so that a network fault does not delete the pods of half the cluster in a minute ([[05 - Node Lifecycle, Heartbeats and Failure Handling]]).

### Tolerations that Kubernetes adds itself

- **Every pod** gets `not-ready:NoExecute` and `unreachable:NoExecute` with `tolerationSeconds: 300`, from the admission plugin `DefaultTolerationSeconds` (on by default). Each is added only if the pod does not already have a toleration for that key, or for all keys, with the effect `NoExecute` or with no effect. The API server flags `--default-not-ready-toleration-seconds` and `--default-unreachable-toleration-seconds` change the 300.
- **DaemonSet pods** get the same two without a time limit, plus `NoSchedule` tolerations for the pressure taints and for `unschedulable`. With `hostNetwork: true` they also get one for `network-unavailable`.
- **Pods that are not `BestEffort`** get a toleration for `memory-pressure`, according to the documentation. See the warning.
- **Pods that request an extended resource** (such as a GPU) can get a toleration for a taint with the resource's name, from the plugin `ExtendedResourceToleration`. It is disabled by default.

> [!warning] Do not count on the memory-pressure toleration
> In v1.38.0 the only code that adds this toleration to ordinary pods is the plugin `PodTolerationRestriction`, which is off by default (derived from `plugin/pkg/admission/podtolerationrestriction/admission.go`). In a default cluster, the scheduler therefore places no new pods on a node with memory pressure, except those that tolerate the taint explicitly.

### NoExecute and tolerationSeconds

A `NoExecute` taint starts the work of the **taint eviction controller** (`taint-eviction-controller`, part of `kube-controller-manager`). For each pod on the node:

| The pod's tolerations | What happens |
|---|---|
| At least one `NoExecute` taint is not tolerated | Deleted at once |
| All tolerated, none with `tolerationSeconds` | Stays without limit |
| All tolerated, some with `tolerationSeconds` | Deleted after the **smallest** of those times |
| The taint is removed before the time ends | The deletion is cancelled |

The controller sets the condition `DisruptionTarget` with the reason `DeletionByTaintManager`, records the event `TaintManagerEviction`, and then sends a normal DELETE for the Pod. It does not use the eviction API, so a PodDisruptionBudget cannot stop it.

`tolerationSeconds` is allowed only with `effect: NoExecute`. Zero or a negative number means "at once".

Some timer details, derived from `pkg/controller/tainteviction/taint_eviction.go`:

- The time runs from the moment the controller **sees** the taint, not from the taint's `timeAdded`. The timers are in memory. After a restart or a change of leader they begin again.
- A timer that is already running is not shortened or extended by later changes. When a node goes from `not-ready` to `unreachable`, the new taint is added before the old one is removed, so the pod keeps its first deadline.
- If two tolerations of a pod match the same taint, the first one in the list decides the time.
- If the node becomes ready for a moment, the timer is cancelled. The next failure begins with the full time.

A shorter time moves stateless pods away from a dead node sooner, but also reacts to short network faults. A longer time suits pods with a lot of local data. For StatefulSets a shorter time does **not** speed up recovery from a dead node, because the old Pod must be gone first ([[05 - StatefulSets]], [[06 - Running Stateful Workloads]]).

## Placing pods near or away from other pods

### One rule, read slowly

Pod affinity says: put this pod in a domain that already runs a pod matching X. Anti-affinity says: do not. X is a label selector for **pods**, in certain namespaces. The domain is defined by `topologyKey`.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: web
  namespace: shop
  labels:
    app: web
spec:
  affinity:
    podAffinity:
      requiredDuringSchedulingIgnoredDuringExecution:
        - topologyKey: topology.kubernetes.io/zone
          labelSelector:
            matchLabels:
              app: cache
    podAntiAffinity:
      requiredDuringSchedulingIgnoredDuringExecution:
        - topologyKey: kubernetes.io/hostname
          labelSelector:
            matchLabels:
              app: web
  containers:
    - name: web
      image: registry.example.com/web:1.4.2
```

This pod must be in a zone that runs a `cache` pod, and on a node without another `web` pod.

### What a term matches

| Field | Rule |
|---|---|
| `labelSelector` | `{}` matches all pods. Not set matches **no** pod. The operators are `In`, `NotIn`, `Exists`, `DoesNotExist` |
| `namespaces` and `namespaceSelector` | Both unset: the pod's own namespace. Otherwise the **union** of the listed names and the selected namespaces. `namespaceSelector: {}` means all namespaces |
| `topologyKey` | Required, not empty |
| `matchLabelKeys` | Adds "same value as mine" for these label keys |
| `mismatchLabelKeys` | Adds "a different value from mine" for these label keys |

The last two are merged into `labelSelector` as `key in (value)` and `key notin (value)` when the Pod is created. They are stable since v1.33. `matchLabelKeys: [pod-template-hash]` limits a rule to pods of the same Deployment revision. `mismatchLabelKeys: [tenant]` with anti-affinity keeps a domain free of other tenants. In that case also require `tenant` `Exists` in the selector, or the rule repels every pod that has no `tenant` label, such as node agents.

### How required rules are evaluated

For the incoming pod P and a candidate node N, three checks must pass:

1. **P's affinity.** For every term, N has the topology label, and N's domain contains a matching pod.
2. **P's anti-affinity.** For no term does N's domain contain a matching pod. If N lacks the topology label, the term cannot be violated there, so N passes.
3. **The anti-affinity of pods that already run.** If a running pod Q has a required anti-affinity term that matches P, then P may not enter Q's domain. P needs no rule for this, and its owner may never have heard of Q.

Check 3 makes required anti-affinity **symmetric**. Without it the rule would depend on order: "Q alone in this zone" would hold only until the next pod arrived. Affinity is not symmetric in this hard sense. If the web pod must be near the cache, the cache may still be scheduled anywhere.

The consequences of a missing node label are opposite. With affinity, such a node is never allowed. With anti-affinity, it is always allowed. The documentation therefore asks for consistent labels on all nodes.

Details that matter in practice (derived from `pkg/scheduler/framework/plugins/interpodaffinity/filtering.go`):

- **Several affinity terms look for one pod.** The code looks for existing pods that match *all* terms of P together. A cache pod for the first term and a different queue pod for the second do not count. See the table under Debugging.
- **Pods that are shutting down still count** until they are gone. An old pod blocks its node for its successor during the whole grace period.
- **Pods in phase `Succeeded` or `Failed` do not count.** The scheduler does not watch them.

### The first pod of a group

If all replicas require affinity to each other, the first one would wait for ever. So there is an exception: a pod passes its affinity check if no pod in the cluster matches its terms, the pod matches its own terms, and the node has all the topology labels. The first replica then chooses the domain freely, and the rest must follow. If that zone fills up, they stay `Pending`, although other zones have room.

### Preferred terms

Each preferred term has a weight from 1 to 100. Each matching pod in the domain adds the weight for affinity, or subtracts it for anti-affinity. Ten matching pods count ten times.

By default, running pods also influence the score of a pod that has no rules: their preferred terms count if they match the incoming pod, and so do their *required affinity* terms, with the weight `hardPodAffinityWeight` (default 1). One documentation page says that such preferred terms are ignored. The configuration reference and the code say otherwise. See the table under Debugging.

### The cost

The documentation does not recommend pod affinity and anti-affinity in clusters larger than several hundred nodes, because they can slow down scheduling significantly. The reason is visible in the three checks. The other controls need only the node and the pod. This one must compare the terms with all pods on all nodes, for each pod that is scheduled. And because of check 3, one team's anti-affinity adds work for the pods of all other teams.

An optimisation for rules that use only `kubernetes.io/hostname` exists behind the gate `InterPodAffinityHostnameFastPath` (alpha since v1.37, off).

The admission plugin `LimitPodHardAntiAffinityTopology` rejects required anti-affinity with any other key than `kubernetes.io/hostname`. It prevents one pod from closing a whole zone to others. It is disabled by default.

## Spreading: topology spread constraints

Anti-affinity can only say "at most one per domain". That fails at the fourth replica in three zones. Affinity can only say "all together". Neither can say "evenly". Topology spread constraints fill this gap (KEP-895).

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: shop
spec:
  replicas: 6
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels:
        app: web
    spec:
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: topology.kubernetes.io/zone
          whenUnsatisfiable: DoNotSchedule
          labelSelector:
            matchLabels:
              app: web
          matchLabelKeys:
            - pod-template-hash
          nodeTaintsPolicy: Honor
      containers:
        - name: web
          image: registry.example.com/web:1.4.2
```

### The fields

| Field | Default | Meaning |
|---|---|---|
| `maxSkew` | Required, at least 1 | The largest permitted difference |
| `topologyKey` | Required | The node label that defines the domains |
| `whenUnsatisfiable` | Set it always | `DoNotSchedule` is hard, `ScheduleAnyway` is soft |
| `labelSelector` | Unset matches no pod | Which pods are counted. Only the pod's own namespace |
| `matchLabelKeys` | Empty | Adds "same value as mine" to the selector. Beta, on by default since v1.27 |
| `minDomains` | Behaves as 1 | How many domains must exist before the real minimum is used. Only with `DoNotSchedule`. Stable since v1.30 |
| `nodeAffinityPolicy` | `Honor` | Do nodes that the pod's node selector or affinity excludes count as domains? Stable since v1.33 |
| `nodeTaintsPolicy` | `Ignore` | Do nodes with taints that the pod does not tolerate count as domains? Stable since v1.33 |

A pod may have several constraints, but only one for each pair of `topologyKey` and `whenUnsatisfiable`.

### The skew formula

For a hard constraint and a candidate node in domain D:

```text
skew(D) = matching pods in D + self - global minimum
the node passes if skew(D) <= maxSkew
```

- **Matching pods in D**: pods in the same namespace that match the selector, on the nodes of D that count. Derived from `podtopologyspread/common.go`: pods that are being deleted are **not** counted. This is the opposite of pod affinity.
- **self**: 1 if the pod matches its own selector, else 0.
- **Global minimum**: the smallest count among all **eligible** domains. It is 0 if there are fewer eligible domains than `minDomains`.

A domain is eligible if at least one of its nodes counts. A node counts if:

1. it has the topology labels of all constraints of the pod, and
2. with `nodeAffinityPolicy: Honor`, it matches the pod's `nodeSelector` and required node affinity, and
3. with `nodeTaintsPolicy: Honor`, the pod tolerates all its `NoSchedule` and `NoExecute` taints.

Three consequences are easy to miss:

- **The check is about the target domain only.** With counts of 5, 1 and 1 and `maxSkew: 1`, a new pod may go to the second or third domain, because 1 + 1 - 1 = 1. The total skew remains 3 for now. The rule means "do not make it worse", not "refuse until it is even".
- **An empty domain that cannot take the pod still sets the minimum to 0.** Resources do not matter for eligibility. If zone C has nodes but no free CPU, its count holds back all other zones.
- **A domain without nodes does not exist.** The scheduler learns domains only from Node objects. If zone C has scaled to zero nodes, the scheduler spreads over A and B and is satisfied. `minDomains` is the answer to that.

### The soft form

`ScheduleAnyway` never excludes a node. It gives a better score to nodes in domains with fewer matching pods. `maxSkew` only changes how strongly small differences count. The score competes with all other scores. A nearly empty node in a crowded zone can win.

### Default constraints

A pod without its own constraints gets the cluster's defaults, if it belongs to a Service, ReplicaSet, StatefulSet or ReplicationController. The built-in defaults are:

```yaml
defaultConstraints:
  - maxSkew: 3
    topologyKey: "kubernetes.io/hostname"
    whenUnsatisfiable: ScheduleAnyway
  - maxSkew: 5
    topologyKey: "topology.kubernetes.io/zone"
    whenUnsatisfiable: ScheduleAnyway
```

They are soft, so they promise nothing. Three points:

- **All or nothing.** One constraint of your own switches off both defaults. If you add a zone rule, add a host rule too if you want one.
- **The selector is worked out for you**: the selectors of all matching Services and of the owning controller, joined with AND. The ReplicaSet of a Deployment has `pod-template-hash` in its selector, so the defaults already count each revision separately (derived from `plugins/helper/spread.go`).
- **Pods of a Job** are covered only if a Service selects them.

An administrator can replace the defaults with `defaultingType: List` in the arguments of the `PodTopologySpread` plugin. An empty list switches them off.

### Spread is checked only at scheduling time

Nothing watches the skew afterwards. These events change it without any check:

| Event | Effect on spread | Repair |
|---|---|---|
| Scale-down | The ReplicaSet controller does not look at zones or constraints when it chooses Pods to delete | The next scale-up fills the emptiest domain first |
| Rolling update without `matchLabelKeys` | Old pods are counted and then disappear | `matchLabelKeys: [pod-template-hash]` |
| Node or zone failure | Pods move to the surviving zones | None when the zone returns. Restart the rollout, or use a descheduler |
| New zone added | It is empty. New pods go there, old ones stay | As above |

The descheduler is a separate project that evicts pods which violate such rules, so that the scheduler places them again ([[04 - Priority and Preemption]] outlines it). The KEP states the principle: "we don't do proactive re-scheduling. Our goal is to not make things worse."

### Spread, anti-affinity or both?

| You want | Use |
|---|---|
| Never two on one node, whatever the price | Required anti-affinity on `kubernetes.io/hostname` |
| Even over nodes or zones, any number of replicas | Spread constraint |
| Prefer even, but always run | Spread with `ScheduleAnyway` |
| Near another application | Pod affinity, preferred if you can |
| A zone free of a *different* application | Anti-affinity |

## Bypassing the scheduler: nodeName

`spec.nodeName` is the field that the scheduler fills in through a binding. If you set it yourself, the scheduler ignores the Pod, and the kubelet of that node tries to run it. The documentation says it overrules `nodeSelector` and the affinity rules, and recommends it only for custom schedulers and advanced cases.

What is still checked is what the kubelet checks for every pod before it starts it (`pkg/kubelet/lifecycle/predicate.go`):

| Check | With `nodeName` set |
|---|---|
| CPU, memory and other resources | Checked. The Pod fails, for example with `OutOfcpu` |
| `NoExecute` taints | Checked, except for static pods |
| `NoSchedule` taints | Not checked |
| `nodeSelector` and required node affinity | Checked by v1.38.0. The Pod fails with the reason `NodeAffinity` |
| Pod affinity, anti-affinity, spread | Not checked |

A Pod that is rejected like this has the phase `Failed` and does not return to the scheduler. If a controller owns it, the controller creates another one with the same `nodeName`, which can fail in the same way again and again. If the node does not exist, the Pod does not run and may be deleted automatically. Use a node selector or `matchFields` instead.

> [!warning] Removing a node label can stop running pods after a kubelet restart
> "Ignored during execution" is true for the scheduler and for a running kubelet. But when the kubelet restarts, it runs its admission checks again for the pods it finds. A pod whose required node affinity or `nodeSelector` no longer matches is then set to `Failed`. This is derived from `pkg/kubelet/kubelet.go` (`HandlePodAdditions`), and a project test relies on it (`test/e2e_node/restart_test.go`). Drain a node before you remove a label that its pods require.

## How the controls combine

All hard rules are joined with AND. The default filters run in this order for each node, and the first failure ends the check of that node (`pkg/scheduler/apis/config/v1/default_plugins.go`; plugins without a role here are left out):

```mermaid
flowchart TD
  A["Pod without a node"] --> B["Node cordoned? (NodeUnschedulable)"]
  B --> C["Untolerated NoSchedule or NoExecute taint? (TaintToleration)"]
  C --> D["nodeSelector AND required node affinity (NodeAffinity)"]
  D --> E["Ports, resources, volumes"]
  E --> F["DoNotSchedule constraints (PodTopologySpread)"]
  F --> G["Required pod affinity and anti-affinity (InterPodAffinity)"]
  G --> H["Soft rules rank the remaining nodes"]
  H --> I["Bind to the best node"]
```

Some combinations need thought:

- **Node affinity with spread.** By default, spread counts only the nodes that the affinity allows. A pod restricted to zones A and B is spread over A and B, and zone C does not matter.
- **Taints with spread.** By default, the opposite holds. Tainted nodes count, although the pod cannot use them. For most applications, `nodeTaintsPolicy: Honor` is what people expect. Why is `Ignore` the default? The policy was added later (KEP-3094), and the default keeps the earlier behaviour.
- **Two spread constraints.** Both must pass on the same node. A zone rule can demand zone B while a host rule excludes every node in B.
- **Anti-affinity with spread.** One pod per node plus even zones works only if each zone has enough nodes. The smallest zone limits the total.
- **Volumes.** A PersistentVolume that exists in one zone is a hard node rule that you do not see in the Pod ([[02 - Persistent Volumes, Claims and Storage Classes]]). It easily conflicts with a spread rule.
- **Resources.** Hard spread never relaxes because a zone is full.
- **Preemption.** Evicting a pod with lower priority can solve a conflict over anti-affinity, spread or resources. It cannot solve a taint, a node affinity or a missing neighbour for pod affinity, and the scheduler does not try ([[04 - Priority and Preemption]]).
- **Node autoscaling.** A pod that fails a hard rule asks the autoscaler for a node. That helps only if a new node could satisfy the rule ([[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]]).

## Worked examples

> [!info] How these examples were built
> All are illustrative and were calculated, not run on a cluster. The spread results were checked with a small model of the skew formula. Where the scheduler could choose among several nodes, the text says which choice is assumed. "Pods" means pods of `web` with the label `app: web`.

### Example 1: six replicas over three zones

`maxSkew: 1`, `DoNotSchedule`, zones A, B and C with enough room. The cell shows count + 1 - minimum.

| Pod | Counts before (A/B/C) | Minimum | A | B | C | Allowed | Assumed choice |
|---|---|---|---|---|---|---|---|
| 1 | 0/0/0 | 0 | 1 | 1 | 1 | A, B, C | A |
| 2 | 1/0/0 | 0 | 2 | 1 | 1 | B, C | B |
| 3 | 1/1/0 | 0 | 2 | 2 | 1 | C | C |
| 4 | 1/1/1 | 1 | 1 | 1 | 1 | A, B, C | A |
| 5 | 2/1/1 | 1 | 2 | 1 | 1 | B, C | C |
| 6 | 2/1/2 | 1 | 2 | 1 | 2 | B | B |

The result is 2/2/2. With `maxSkew: 2`, pod 2 could join pod 1 in zone A, because 1 + 1 - 0 = 2. Two replicas could then share one zone. For small numbers of replicas, only `maxSkew: 1` guarantees different zones.

Now zone C has nodes, but no free CPU. At pod 3, A and B are refused by the constraint, and C by its resources. Pod 3 stays `Pending`, although A and B have room. This is the price of `DoNotSchedule`.

**Scale-down.** You reduce 2/2/2 to four replicas. The controller ignores zones, so 2/2/0 is a possible result. Nothing repairs it. When you scale back to six, A and B would have a skew of 2 + 1 - 0 = 3, C has 1. So the fifth pod goes to C. With 2/2/1, A and B still have 2, so the sixth goes to C too.

### Example 2: minDomains with a zone that has no nodes

Four replicas, `maxSkew: 1`. The node group in zone C has scaled to zero, so only A and B exist.

**Without `minDomains`** the pods end as 2/2. The constraint is satisfied, and nobody asks for a node in C.

**With `minDomains: 3`** there are 2 eligible domains, fewer than 3, so the minimum is treated as 0:

| Pod | Counts (A/B) | Real minimum | Minimum used | A | B | Result |
|---|---|---|---|---|---|---|
| 1 | 0/0 | 0 | 0 | 1 | 1 | A |
| 2 | 1/0 | 0 | 0 | 2 | 1 | B |
| 3 | 1/1 | 1 | 0 | 2 | 2 | `Pending` |
| 4 | 1/1 | 1 | 0 | 2 | 2 | `Pending` |

The pending pods are the signal for a node autoscaler that understands spread. When a node in zone C joins, there are 3 domains. The real minimum is 0, because C is empty. Pod 3 goes to C, giving 1/1/1. Pod 4 may go anywhere.

If no third zone ever appears, each domain is limited to `maxSkew` pods for ever. Never set `minDomains` higher than the number of zones you can really have.

### Example 3: a rolling update with and without matchLabelKeys

Three replicas at 1/1/1, `maxSkew: 1`, `maxSurge: 1`, `maxUnavailable: 0`. Every pod is on its own node, and the order in which old pods are deleted is assumed. A deleted old pod stops counting as soon as its deletion begins.

**Without `matchLabelKeys`**, old and new pods are counted together:

| Step | Old (A/B/C) | New (A/B/C) | Total | Allowed for the next new pod |
|---|---|---|---|---|
| Start | 1/1/1 | 0/0/0 | 1/1/1 | All. Assume A |
| New pod 1 in A | 1/1/1 | 1/0/0 | 2/1/1 | |
| Old pod in B deleted | 1/0/1 | 1/0/0 | 2/0/1 | Only B (0 + 1 - 0 = 1) |
| New pod 2 in B | 1/0/1 | 1/1/0 | 2/1/1 | |
| Old pod in A deleted | 0/0/1 | 1/1/0 | 1/1/1 | All. Assume A |
| New pod 3 in A | 0/0/1 | 2/1/0 | 2/1/1 | |
| Old pod in C deleted | 0/0/0 | 2/1/0 | **2/1/0** | |

Each step was legal. The end is not: the skew is 2, and zone C is empty. This is the problem that KEP-3243 describes.

**With `matchLabelKeys: [pod-template-hash]`**, only pods of the same revision count. When the API server creates a new Pod, it adds the pod's own value to the selector. The hash is an example:

```yaml
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: topology.kubernetes.io/zone
    whenUnsatisfiable: DoNotSchedule
    labelSelector:
      matchLabels:
        app: web
      matchExpressions:
        - key: pod-template-hash
          operator: In
          values: ["6d4cf56db6"]
    matchLabelKeys:
      - pod-template-hash
```

The new pods see 0/0/0, then 1/0/0, then 1/1/0, so they end at 1/1/1, whatever happens to the old ones. During the rollout, one zone can briefly hold more pods in total. The template in the Deployment is not changed. Only the Pods have the merged selector.

### Example 4: the control plane node that blocks workers

Three workers and one control plane node with the `control-plane:NoSchedule` taint. Five replicas, `topologyKey: kubernetes.io/hostname`, `maxSkew: 1`, no toleration.

- **`nodeTaintsPolicy: Ignore` (default).** Four domains. The control plane node has 0 pods and can never get one, so the minimum stays 0. Each worker accepts one pod (0 + 1 - 0 = 1) and refuses a second (1 + 1 - 0 = 2). Three pods run, two stay `Pending`.
- **`nodeTaintsPolicy: Honor`.** Three domains. After three pods the minimum is 1, and a second pod per worker is allowed. The result is 2/2/1.

A worker that you cordon and drain has the same effect. It has a taint and 0 pods, but it still counts as a domain.

The mirror case is `nodeAffinityPolicy`. A pod with a node selector for zones A and B, in a cluster with zone C, spreads as 2/2 under `Honor`. Under `Ignore`, zone C counts with 0 pods, and only 1/1 can run.

### Example 5: a zone fails

Six replicas at 2/2/2, `maxSkew: 1`, `DoNotSchedule`. All nodes of zone C lose power.

1. The node lifecycle controller marks the nodes `Unknown` and adds `unreachable:NoSchedule`, and then, at a limited rate, `unreachable:NoExecute`.
2. The two pods in C tolerate `NoExecute` for 300 seconds. Then the taint eviction controller deletes them. They stay `Terminating`, because no kubelet answers, but they no longer count for spread.
3. The ReplicaSet controller creates two replacements. The counts are 2/2/0.

With **`Ignore`** (default), zone C is still a domain, because its Node objects exist. The minimum is 0. In A and B the skew is 2 + 1 - 0 = 3. Both replacements stay `Pending`, in the middle of an outage. They wait until zone C returns or its Node objects are deleted.

With **`Honor`**, the pods do not tolerate `unreachable:NoSchedule` (the default toleration covers only `NoExecute`), so the nodes in C do not count. The domains are A and B, the minimum is 2, and the skew is 1. The replacements start, and the result is 3/3.

When zone C returns, nothing moves back. The next rollout restores 2/2/2 if the constraint uses `matchLabelKeys`.

Which behaviour is right? If A and B must not be overloaded, waiting can be correct. If capacity matters more, use `Honor` or `ScheduleAnyway`. Decide this before the outage. `minDomains: 3` would bring back the waiting, because only two domains are left and the minimum becomes 0 again.

### Example 6: anti-affinity stops a rollout

Three nodes, three replicas, required anti-affinity on `kubernetes.io/hostname` against `app: web`. The default strategy is 25% for both limits: `maxSurge` rounds up to 1, `maxUnavailable` rounds down to 0.

1. The rollout creates one new pod. Each node has an old `web` pod, so all three nodes are refused.
2. No old pod may be removed before a new one is available.
3. Both wait for each other. After the progress deadline, the Deployment reports that it is not progressing. Nothing else happens.

Ways out:

- **`maxUnavailable: 1`, `maxSurge: 0`.** One old pod goes first. The new pod waits until the old one is completely gone, because terminating pods count for anti-affinity.
- **`matchLabelKeys: [pod-template-hash]`** in the term. New pods then ignore old ones. The rule holds within one revision only.
- **A spread constraint**, if "even" is what you meant.

There is a trap in the second way. The old pods were created *without* the key, and their own rule matches every `web` pod. Because of the symmetric check, they still repel the new pods. The rollout that adds `matchLabelKeys` is therefore blocked with `node(s) didn't satisfy existing pods anti-affinity rules`. Combine it with `maxUnavailable: 1` that one time. This follows from check 3 above.

### Example 7: two constraints that cannot both hold

Zone A has nodes `n1` and `n2`. Zone B has only `n3`. Two constraints, zone and hostname, both `maxSkew: 1` and `DoNotSchedule`.

Five pods can be placed, for example `n1`: 2, `n2`: 1, `n3`: 2. The zones have 3 and 2 pods. For the sixth pod:

- Zone rule: A has 3 + 1 - 2 = 2, refused. B has 2 + 1 - 2 = 1. Only `n3` is possible.
- Host rule: `n3` has 2 + 1 - 1 = 2, refused.

No node passes. The cluster may be almost empty. The host rule assumes equal nodes, the zone rule equal zones, and the zones have different numbers of nodes. Make the host rule `ScheduleAnyway`.

### Example 8: all controls on seven nodes

The new pod requires `disktype=ssd`, has no extra tolerations, spreads over zones with `maxSkew: 1` and `DoNotSchedule`, and refuses nodes that already have a `web` pod.

| Node | Zone | Disk | Special | `web` pods |
|---|---|---|---|---|
| `n1` | A | ssd | | 1 |
| `n2` | A | ssd | taint `dedicated=db:NoSchedule` | 0 |
| `n3` | B | ssd | cordoned | 1 |
| `n4` | B | hdd | | 1 |
| `n5` | B | ssd | | 1 |
| `n6` | C | ssd | | 0 |
| `n7` | no label | ssd | | 0 |

First the counts. `n4` does not match the node selector (policy `Honor`), and `n7` has no zone label, so neither counts. `n2` and `n3` have taints, but the taint policy is `Ignore`, so both count. A = 1, B = 2, C = 0, minimum 0.

| Node | First failing filter | Why |
|---|---|---|
| `n1` | `PodTopologySpread` | 1 + 1 - 0 = 2 |
| `n2` | `TaintToleration` | `dedicated` is not tolerated |
| `n3` | `NodeUnschedulable` | Cordoned |
| `n4` | `NodeAffinity` | Not an SSD node |
| `n5` | `PodTopologySpread` | 2 + 1 - 0 = 3 |
| `n6` | none | 0 + 1 - 0 = 1, and no `web` pod |
| `n7` | `PodTopologySpread` | No zone label |

The pod goes to `n6`. If `n6` had too little CPU, the event would begin like this (built from the format strings in the source, without the part about preemption):

```text
0/7 nodes are available: 1 Insufficient cpu, 1 node(s) didn't match Pod's node affinity/selector, 1 node(s) didn't match pod topology spread constraints (missing required label), 1 node(s) had untolerated taint(s), 1 node(s) were unschedulable, 2 node(s) didn't match pod topology spread constraints.
```

The event does not mention anti-affinity, although `n1` and `n5` also violate it. Each node shows only its first failure. If you only relaxed the spread rule, the next event would name the anti-affinity.

## Good practice

- **Start with nothing, then add the weakest rule that does the job.** Rule of thumb: every hard rule is one more reason for `Pending`. Test: cordon one zone in a test cluster and see which pods can still start.
- **Match the pod's own labels in its spread selector.** Documented. Otherwise the pod does not count itself, and many can gather in one domain.
- **Use the same constraints on all pods of a group.** Documented. A pod template does this for you.
- **Add `matchLabelKeys: [pod-template-hash]` to spread rules of Deployments.** Rule of thumb, based on KEP-3243. Compare the pods per zone after a rollout. Do not use label keys that are changed on running Pods (documented).
- **Set `nodeTaintsPolicy` deliberately.** Rule of thumb: use `Honor` with `DoNotSchedule`, unless you want pods to wait while a zone is down.
- **Zone hard, host soft.** Rule of thumb for services with three or more replicas. Losing a zone is what you must survive, while a hard host rule fails when zones differ in size (example 7).
- **Prefer spread constraints to anti-affinity in large clusters.** Documented: pod affinity is not recommended above several hundred nodes.
- **For dedicated nodes, use a taint and a label together.** Documented.
- **Do not give applications a toleration for everything.** Rule of thumb: it also removes the 300-second limit on dead nodes.
- **Label all nodes with every topology key you use.** Documented. Check it when a node joins, before pods can land there.
- **Do not use `nodeName` in manifests.** Documented: it is for custom schedulers and advanced cases.
- **Drain a node before you change labels that its pods require.** Rule of thumb, because of the kubelet restart behaviour above.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `Pending`, `didn't match Pod's node affinity/selector` on all nodes | Misspelled label, or no node has the combination | Compare with `kubectl get nodes --show-labels` |
| Pods run on nodes that you wanted to exclude | Two expressions written as two terms (OR), or `NotIn` on unlabelled nodes | Put them in one term. Add `Exists` |
| `Pending` with room in other zones, `didn't match pod topology spread constraints` | An empty domain cannot take the pod: full, tainted or cordoned | Add capacity there, or use `nodeTaintsPolicy: Honor`, a larger `maxSkew` or `ScheduleAnyway` |
| Same message with `(missing required label)` | Nodes lack the `topologyKey` label | Label the nodes |
| Each zone accepts only `maxSkew` pods | `minDomains` is higher than the number of zones | Lower it, or add a zone |
| The constraint has no effect | `labelSelector` is missing or does not match the pods, or the rule is soft | Correct the selector |
| Uneven after every rollout | Old pods were counted | `matchLabelKeys` |
| Uneven after scale-down or an outage | Spread is not maintained | Restart the rollout, or use a descheduler |
| Rollout stuck, `didn't match pod anti-affinity rules` | Replicas equal nodes, and `maxUnavailable` is 0 | Example 6 |
| `didn't satisfy existing pods anti-affinity rules`, but the pod has no such rule | Another application repels it | Find that pod. Search all namespaces |
| `didn't match pod affinity rules` | The partner is not running, is in another namespace, or no single pod matches all terms | Deploy the partner. Set `namespaces`. Use one term |
| A tolerating pod runs on ordinary nodes | A toleration does not attract | Add a node selector |
| Pods stay on a dead node for ever | A toleration for all taints, or no `tolerationSeconds` | Limit the toleration |
| All pods on a node deleted at once | Somebody added a `NoExecute` taint | Check the taints. Prefer `kubectl drain`, which respects disruption budgets |
| Pod `Failed`, reason `NodeAffinity` | `nodeName` against the pod's own rules, or a label removed before a kubelet restart | Remove `nodeName`, restore the label |
| Pods cannot be created, `exists in both matchLabelKeys and labelSelector` | The key is in both. Also happens if you create a Pod from an exported one, which has the merged selector | Remove the key from one place |

## Debugging

Start with the event. It has the counts per reason:

```text
kubectl -n shop describe pod <pod>
kubectl -n shop events --for pod/<pod>
```

| Message (from the source) | Control | Can preemption help? |
|---|---|---|
| `node(s) were unschedulable` | Cordon | No |
| `node(s) had untolerated taint(s)` | Taint | No |
| `node(s) didn't match Pod's node affinity/selector` | `nodeSelector` or node affinity | No |
| `node(s) didn't match scheduler-enforced node affinity` | `addedAffinity` of the profile | No |
| `pod affinity terms conflict` | `matchFields` with node names that contradict each other | No |
| `node(s) didn't match pod topology spread constraints` | Spread | Yes |
| `node(s) didn't match pod topology spread constraints (missing required label)` | Spread | No |
| `node(s) didn't match pod affinity rules` | The pod's affinity | No |
| `node(s) didn't match pod anti-affinity rules` | The pod's anti-affinity | Yes |
| `node(s) didn't satisfy existing pods anti-affinity rules` | Another pod's anti-affinity | Yes |

The taint message does not name the taint. List all taints yourself:

```text
kubectl get nodes -L topology.kubernetes.io/zone,kubernetes.io/hostname
kubectl get nodes -o custom-columns='NAME:.metadata.name,TAINTS:.spec.taints[*].key,EFFECTS:.spec.taints[*].effect'
```

Then count the pods per zone:

```text
kubectl -n shop get pods -l app=web -L topology.kubernetes.io/zone,pod-template-hash -o wide
```

The zone column works because Pods receive the zone and region labels of their node when they are bound (feature `PodTopologyLabelsAdmission`, beta, on since v1.35). On older Pods, use the NODE column.

To check a spread constraint by hand:

1. Read the constraint from the **Pod**, not from the Deployment. It contains the merged selector.
2. List the nodes that count: topology labels, node affinity policy, taint policy.
3. Count the matching pods per domain. Leave out those that are `Terminating`.
4. Take the minimum, or 0 if there are too few domains. **Look for the domain with 0.** It is usually the answer.
5. Calculate count + 1 - minimum for each domain.

If the pod has no constraints but is spread anyway, those are the defaults. If the event shows no reason you recognise, read [[04 - Troubleshooting Workloads]].

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Memory-pressure toleration | Added to all pods that are not `BestEffort` (Taints and Tolerations) | Only `PodTolerationRestriction` adds it, and it is off by default (`plugin/pkg/admission/podtolerationrestriction/admission.go`) | A node with memory pressure gets no new ordinary pods |
| Label removed from a node | The pod continues to run (Assigning Pods to Nodes) | True until the kubelet restarts. Then the pod is rejected and becomes `Failed` (`pkg/kubelet/lifecycle/predicate.go`, `test/e2e_node/restart_test.go`) | Drain first |
| `nodeName` and node affinity | `nodeName` overrules `nodeSelector` and affinity (Assigning Pods to Nodes) | The scheduler is bypassed, but the kubelet still checks `nodeSelector` and required node affinity (`pkg/kubelet/lifecycle/predicate.go`) | A contradiction gives a `Failed` Pod |
| Several required pod affinity terms | The node lists of the terms are intersected (API reference) | One existing pod must match all terms (`interpodaffinity/filtering.go`, `podMatchesAllAffinityTerms`) | Affinity to two different applications in two terms does not work as expected |
| Preferred terms of running pods | Ignored for new pods (Assigning Pods to Nodes). The scheduler configuration reference describes an option to ignore them | They count by default (`interpodaffinity/scoring.go`, `processExistingPod`) | Pods without rules can still be attracted or repelled |
| `namespaces` with `namespaceSelector` | "Selected by both" (Assigning Pods to Nodes). The API reference says union | Union (`staging/src/k8s.io/kube-scheduler/framework/types.go`) | Setting both widens the rule |
| Topology key for required anti-affinity | A plugin limits it to `kubernetes.io/hostname` (Assigning Pods to Nodes). The admission controller page says it is disabled by default | Disabled by default (`pkg/kubeapiserver/options/plugins.go`) | Zone keys work in a default cluster |
| `matchLabelKeys` in pod affinity | Beta, can be switched off (note in Assigning Pods to Nodes). The feature gate page says stable since v1.33 | Always on. The gate no longer exists | Do not set the gate. The component would not start |
| Node lacks a topology key | Nodes must have the keys of all constraints (Pod Topology Spread Constraints) | The filter looks only at `DoNotSchedule` constraints. A missing key of a soft constraint only gives the lowest spread score (`podtopologyspread/filtering.go`, `scoring.go`) | A missing label for a soft rule does not block a node |
| Default constraints and unlabelled nodes | Nodes without both labels are not scored (Pod Topology Spread Constraints) | With the built-in defaults, a node is scored on the labels it has (`podtopologyspread/scoring.go`, `requireAllTopologies`) | Spread over hosts works without zone labels |
| `whenUnsatisfiable` | `DoNotSchedule` is the default (Pod Topology Spread Constraints) | The field is required. There is no defaulting, and an empty value is rejected (`pkg/apis/core/validation/validation.go`) | Always write it |

## Checklist

- [ ] Each hard rule has a reason. The others are soft.
- [ ] Expressions that belong together are in one `nodeSelectorTerms` entry.
- [ ] All nodes have every label that is used as a `topologyKey`.
- [ ] Each spread selector matches the pod's own labels.
- [ ] Deployments use `matchLabelKeys: [pod-template-hash]` in spread rules.
- [ ] `nodeTaintsPolicy` was chosen with a zone failure in mind.
- [ ] `minDomains` is not higher than the number of zones.
- [ ] Anti-affinity and the rollout strategy work together when replicas equal nodes.
- [ ] Dedicated nodes have a taint and a label. The pods have a toleration and a selector.
- [ ] No application tolerates everything.
- [ ] No manifest sets `nodeName`.
- [ ] You have seen what happens to the workload when one zone is cordoned.

## Try it yourself

These exercises need a throwaway cluster with at least three worker nodes that you can afford to break. You can invent zones by labelling the nodes.

1. **Find the empty domain.** Goal: make a pod `Pending` through a hard zone constraint while most of the cluster is empty. Then make it run by changing only `nodeTaintsPolicy`. Observe the counts per zone and the event text.
2. **Lose the spread in a rollout.** Goal: get an uneven result from a rolling update with a hard constraint and `maxSkew: 1`. Repeat several times with and without `matchLabelKeys`. Observe the selector in the Pods and the pods per zone at the end.
3. **Watch the eviction timer.** Goal: compare three pods with no toleration, a limited one and an unlimited one for your own `NoExecute` taint. Remove the taint before the limited time ends. Observe the events and the condition `DisruptionTarget`.
4. **Be repelled by a stranger.** Goal: make a pod without any affinity `Pending` through the anti-affinity of a pod in another namespace. Observe which of the three pod affinity messages appears.

## Sources

Documentation on kubernetes.io:

- Assigning Pods to Nodes: `/docs/concepts/scheduling-eviction/assign-pod-node/`
- Taints and Tolerations: `/docs/concepts/scheduling-eviction/taint-and-toleration/`
- Pod Topology Spread Constraints: `/docs/concepts/scheduling-eviction/topology-spread-constraints/`
- Well-Known Labels, Annotations and Taints: `/docs/reference/labels-annotations-taints/`
- Admission Control in Kubernetes: `/docs/reference/access-authn-authz/admission-controllers/`
- Nodes: `/docs/concepts/architecture/nodes/`
- Multi-tenancy: `/docs/concepts/security/multi-tenancy/`
- kube-scheduler Configuration (v1): `/docs/reference/config-api/kube-scheduler-config.v1/`

Enhancement proposals (the GitHub repository `kubernetes/enhancements`, `keps/sig-scheduling`):

- KEP-895: Pod Topology Spread
- KEP-3022: Tuning the number of domains in PodTopologySpread
- KEP-3094: Take taints/tolerations into consideration when calculating PodTopologySpread skew
- KEP-3243: Respect PodTopologySpread after rolling upgrades
- KEP-3633: Introduce MatchLabelKeys and MismatchLabelKeys to PodAffinity and PodAntiAffinity
- KEP-5471: Extended Toleration Operators for Threshold-Based Placement

Source code (the GitHub repository `kubernetes/kubernetes` at tag v1.38.0):

- `staging/src/k8s.io/api/core/v1/types.go` and `toleration.go` (fields, toleration matching)
- `pkg/apis/core/validation/validation.go` (validation, permitted updates)
- `pkg/registry/core/pod/strategy.go` (merging of `matchLabelKeys` and `mismatchLabelKeys`)
- `staging/src/k8s.io/component-helpers/scheduling/corev1/nodeaffinity/nodeaffinity.go` (node selector semantics)
- `pkg/scheduler/framework/plugins/` (`nodeaffinity`, `tainttoleration`, `nodeunschedulable`, `interpodaffinity`, `podtopologyspread`, `helper/spread.go`)
- `pkg/scheduler/apis/config/v1/default_plugins.go` and `defaults.go`, `pkg/scheduler/scheduler.go`
- `pkg/controller/tainteviction/taint_eviction.go`, `pkg/controller/nodelifecycle/node_lifecycle_controller.go`, `pkg/controller/util/node/controller_utils.go`
- `pkg/controller/daemon/util/daemonset_util.go` (DaemonSet tolerations)
- `plugin/pkg/admission/` (`defaulttolerationseconds`, `podtolerationrestriction`, `extendedresourcetoleration`, `antiaffinity`, `nodetaint`, `runtimeclass`), `pkg/kubeapiserver/options/plugins.go`
- `pkg/kubelet/lifecycle/predicate.go`, `pkg/kubelet/kubelet.go`, `test/e2e_node/restart_test.go`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)

## Self-check questions

1. A pod has `nodeSelector: {disktype: ssd}` and two `nodeSelectorTerms`, one for zone A and one for zone B. On which nodes may it run?
2. A pod tolerates the taint of your GPU nodes. It runs on an ordinary node. Is something broken?
3. Zones A, B and C have 3, 3 and 1 matching pods. `maxSkew` is 1 and the rule is hard. Where may the next pod go, and why is it allowed although the cluster is already uneven?
4. Two zones exist, `minDomains` is 3 and `maxSkew` is 2. How many of ten replicas run?
5. Why can a spread that was even before a rolling update be uneven after it, although every new pod passed the check?
6. A pod has no affinity rules at all. How can another pod's anti-affinity keep it `Pending`?
7. All nodes of one zone fail. With the default `nodeTaintsPolicy`, why can the replacement pods stay `Pending`?
8. A node becomes `not-ready`, and 100 seconds later `unreachable`. When is a pod with the default tolerations deleted?

> [!success]- Answers
> 1. On nodes that have `disktype=ssd` and are in zone A or zone B. The terms are joined with OR, and `nodeSelector` is joined to them with AND.
> 2. No. A toleration is permission, not attraction. Add a node selector or node affinity for the GPU nodes.
> 3. Only to C: 1 + 1 - 1 = 1. In A and B the result is 3 + 1 - 1 = 3. The rule checks the target domain only and must not make things worse. It does not demand that the whole cluster is even.
> 4. Four. There are fewer domains than `minDomains`, so the minimum is treated as 0, and each zone accepts at most `maxSkew` = 2 pods. Six stay `Pending`.
> 5. The old pods were part of the count and then disappeared. What remains was never checked by itself. `matchLabelKeys: [pod-template-hash]` counts each revision separately.
> 6. Required anti-affinity is symmetric. The scheduler also checks the rules of running pods against the new pod, and refuses their domains.
> 7. The failed nodes still exist as objects, so their zone is a domain with 0 counted pods once the old pods are being deleted. The minimum is 0, and the healthy zones exceed `maxSkew`.
> 8. About 300 seconds after the taint eviction controller first saw the `NoExecute` taint. The change to `unreachable` does not restart the timer, because the new taint is added before the old one is removed.

**Next:** [[04 - Priority and Preemption]]
