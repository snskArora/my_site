#kubernetes #workloads

# DaemonSets

> [!abstract] What you will learn
> - What a DaemonSet promises, and why it is counted in nodes and not in replicas.
> - How a DaemonSet pod reaches its node: the controller picks the node, the scheduler makes the binding.
> - Which tolerations are added for you, which are not, and why network plugins still add their own.
> - How rolling updates work with `maxUnavailable` and `maxSurge`, with the arithmetic, and how one dead node can stop a rollout.
> - How to choose nodes and priority for a system agent.
> - What `hostNetwork`, `hostPath` and `privileged` give a pod, and what they cost in security.
> - How to find out why a DaemonSet works on most nodes but not on all of them.

## Summary

Some software belongs to a node and not to an application: the network agent, the storage driver, the log collector, the metrics exporter. Every node needs exactly one copy, a new node needs it at once, and a removed node needs nothing. A Deployment cannot promise this. It keeps a number of Pods running, wherever they fit ([[04 - ReplicaSets and Deployments]]).

A **DaemonSet** is the workload object for this case. It has a Pod template but no `replicas` field. The DaemonSet controller looks at every Node object, decides whether the node is *eligible*, and keeps one Pod on each eligible node.

Four facts carry most of this file:

1. **The controller chooses the node, the scheduler confirms it.** Each Pod is created with a node affinity that names one node. The default scheduler then checks resources and ports, and binds the Pod.
2. **DaemonSet Pods tolerate most built-in node problems.** They run on cordoned nodes and are not evicted from failed ones. Taints that you or your platform add are not tolerated automatically.
3. **An update replaces Pods node by node.** By default one node at a time, old Pod first, so each node has a short gap without its agent. `maxSurge` closes the gap if the agent can run twice on one node.
4. **DaemonSet Pods are often the most powerful Pods in the cluster**, because they reach into the host. A break-in there is a break-in on every node.

This file describes Kubernetes v1.38.0. DaemonSet is a stable API, `apps/v1`.

## The object

```yaml
apiVersion: apps/v1
kind: DaemonSet
metadata:
  name: node-agent
  namespace: monitoring
spec:
  selector:
    matchLabels:
      app: node-agent
  template:
    metadata:
      labels:
        app: node-agent
    spec:
      containers:
        - name: agent
          image: registry.example.com/node-agent:2.3.0
          resources:
            requests:
              cpu: 100m
              memory: 200Mi
            limits:
              memory: 200Mi
          readinessProbe:
            httpGet:
              path: /ready
              port: 9100
```

| Field | Meaning | Default |
|---|---|---|
| `spec.selector` | Finds the Pods that belong to this DaemonSet. Must match the template's labels, must not be empty, and cannot be changed later. | Required |
| `spec.template` | The Pod template. `restartPolicy` must be `Always`, and `activeDeadlineSeconds` is not allowed. | Required |
| `spec.updateStrategy.type` | `RollingUpdate` or `OnDelete` | `RollingUpdate` |
| `spec.updateStrategy.rollingUpdate.maxUnavailable` | How many nodes may be without an available Pod during an update | `1` |
| `spec.updateStrategy.rollingUpdate.maxSurge` | How many nodes may run an old and a new Pod together during an update | `0` |
| `spec.minReadySeconds` | How long a Pod must be ready before it counts as *available* | `0` |
| `spec.revisionHistoryLimit` | How many old revisions are kept for rollback | `10` |

There is no `replicas` field and no `scale` operation. A HorizontalPodAutoscaler, which changes replica counts, therefore cannot target a DaemonSet ([[05 - Autoscaling Pods - HPA, VPA and KEDA]]). You "scale" a DaemonSet by adding nodes or by changing which nodes are eligible.

### Compared with the alternatives

| Option | Use it when | What you give up |
|---|---|---|
| DaemonSet | Each node needs a local helper | - |
| Deployment | You need a number of copies, and the node does not matter | One copy per node. Even with anti-affinity you must keep `replicas` equal to the node count yourself |
| Static pod: a manifest file read by the kubelet ([[01 - Pods]]) | The pod must start before the API server exists, as the control plane itself does | Rollout, rollback and management through the API |
| systemd unit on the node | The software must run without Kubernetes, like the kubelet and the container runtime | One set of tools for everything, and resource isolation as pods have it |
| Sidecar ([[03 - Init Containers, Sidecars and Multi-Container Patterns]]) | The helper belongs to one pod, not to the node | One copy per node becomes one copy per pod |

## Which nodes are eligible

The controller answers two questions for each node: *should a Pod run here?* and *may an existing Pod stay here?*

| State of the node | Create a missing Pod? | Keep an existing Pod? |
|---|---|---|
| Matches `nodeSelector` and required node affinity, all taints tolerated | Yes | Yes |
| Matches, but has an untolerated `NoSchedule` taint | No | Yes |
| Matches, but has an untolerated `NoExecute` taint | No | No |
| Does not match `nodeSelector` or required node affinity | No | No, it is deleted |

A **taint** is a mark on a node that repels Pods, and a **toleration** is a Pod's permission to ignore a taint. `NoSchedule` keeps new Pods away. `NoExecute` also removes running ones. See [[03 - Placement - Affinity, Taints and Topology Spread]].

The controller watches nodes, and reacts when a node appears or when its labels or taints change. This makes a label a remote control: set it, and the Pod arrives. Remove it, and the Pod is deleted.

Two consequences are easy to miss:

- **Free resources are not part of the test.** A full node is still eligible. The controller creates the Pod, and it stays `Pending`.
- **Only *required* rules count.** A *preferred* node affinity does not exclude a node. Pod anti-affinity and topology spread are not considered by the controller, but the scheduler still enforces them, so they can only produce Pods that stay `Pending`. My advice is to leave them out of a DaemonSet.

### Selecting nodes

```yaml
apiVersion: apps/v1
kind: DaemonSet
metadata:
  name: gpu-exporter
  namespace: monitoring
spec:
  selector:
    matchLabels:
      app: gpu-exporter
  template:
    metadata:
      labels:
        app: gpu-exporter
    spec:
      nodeSelector:
        kubernetes.io/os: linux
        example.com/gpu: "true"
      tolerations:
        - key: example.com/gpu
          operator: Exists
          effect: NoSchedule
      containers:
        - name: exporter
          image: registry.example.com/gpu-exporter:1.2.0
```

The two parts do different jobs. `nodeSelector` says "only on GPU nodes". The toleration says "allowed, although these nodes repel ordinary Pods". Without the first, the exporter runs everywhere. Without the second, it runs nowhere useful.

If groups of nodes need different settings, for example more memory on large machines, the documentation suggests several DaemonSets for the same daemon. Give each its own name, its own selector labels, and node rules that do not overlap.

## How a Pod reaches its node

```mermaid
sequenceDiagram
  participant N as "Node object"
  participant D as "DaemonSet controller"
  participant A as "API server"
  participant S as "Scheduler"
  participant K as "kubelet"
  N->>D: "watch: node added, or labels or taints changed"
  D->>D: "eligible, and no Pod for this node?"
  D->>A: "POST Pod (affinity names the node, tolerations added)"
  A-->>S: "watch: Pod without a node"
  S->>S: "only this node: do resources and ports fit?"
  S->>A: "POST binding"
  A-->>K: "watch: Pod for this node"
  K->>A: "status: Running, Ready"
```

The Pod that the controller creates carries this affinity:

```yaml
affinity:
  nodeAffinity:
    requiredDuringSchedulingIgnoredDuringExecution:
      nodeSelectorTerms:
        - matchFields:
            - key: metadata.name
              operator: In
              values:
                - node-7
```

If your template has its own required node affinity, the controller uses it to decide eligibility, and then **replaces** it with the one above. So the affinity in a running Pod is not the one you wrote.

### Why it works this way

Before Kubernetes 1.12 the DaemonSet controller placed its Pods itself by default, with scheduling code of its own. That meant two components that both judged whether a Pod fits. The default scheduler took over in 1.12, and this became stable in 1.17 (KEP-548). Now one component decides about resources, and a DaemonSet Pod uses the same priority and preemption as any other Pod. The price is a dependency: if the scheduler is down, new nodes get no agents.

You can name another scheduler in `spec.template.spec.schedulerName`.

### Pacing and repair

- The controller creates or deletes at most 250 Pods per DaemonSet in one pass. Creation begins with one Pod and doubles the batch after each success, so a rejected template does not cause hundreds of failed requests.
- A crashed container is restarted by the kubelet in the same Pod. The controller is not involved ([[02 - Pod Lifecycle, Probes and Termination]]).
- A Pod in phase `Failed`, for example after an eviction by the kubelet, is deleted by the controller and replaced on the same node. The controller waits between such deletions on one node: 1 second at first, doubling up to 15 minutes. The delay prevents an endless fast fight with a kubelet that keeps rejecting the Pod.
- When a Node object is deleted, its bound Pods are removed by the Pod garbage collector ([[05 - Node Lifecycle, Heartbeats and Failure Handling]]).

## Taints and automatic tolerations

The controller adds these tolerations to every Pod it creates. They are visible in the Pod, not in the DaemonSet.

| Taint key | Effect | What the toleration achieves |
|---|---|---|
| `node.kubernetes.io/not-ready` | `NoExecute` | The Pod is not evicted when the node becomes not ready |
| `node.kubernetes.io/unreachable` | `NoExecute` | The Pod is not evicted when the node stops reporting |
| `node.kubernetes.io/disk-pressure` | `NoSchedule` | Can be placed on a node that is short of disk |
| `node.kubernetes.io/memory-pressure` | `NoSchedule` | Can be placed on a node that is short of memory |
| `node.kubernetes.io/pid-pressure` | `NoSchedule` | Can be placed on a node that is short of process IDs |
| `node.kubernetes.io/unschedulable` | `NoSchedule` | Can be placed on a cordoned node |
| `node.kubernetes.io/network-unavailable` | `NoSchedule` | Only added if the Pod uses `hostNetwork: true` |

The first two have no time limit. An ordinary Pod gets 300 seconds. The reasoning: moving an application Pod to a healthy node helps, but a node agent has nowhere else to go.

Everything else is your job. Common examples are `node-role.kubernetes.io/control-plane:NoSchedule` on control plane nodes, and the taints of GPU or dedicated node pools. A missing toleration here is the usual reason why a DaemonSet has fewer Pods than the cluster has nodes.

> [!warning] An agent that must start before the node is ready needs its own toleration
> The documentation says that DaemonSet Pods can be scheduled onto nodes that are not ready. But the automatic toleration covers only the effect `NoExecute`. The control plane also puts `not-ready` and `unreachable` on such a node with the effect `NoSchedule`, and a new node starts with `not-ready:NoSchedule`. In v1.38.0 a DaemonSet without a further toleration waits until the node is ready. For most agents that is fine. For a network plugin it is a deadlock: the node is not ready because the plugin is missing, and the plugin is not placed because the node is not ready. Add the toleration yourself.

```yaml
tolerations:
  - key: node.kubernetes.io/not-ready
    operator: Exists
    effect: NoSchedule
```

Many node components go further and tolerate everything, with a single entry `- operator: Exists`. The kube-proxy DaemonSet that kubeadm installs does this. It is right for the few components without which a node cannot work. For a log collector it is usually wrong, because it also ignores the taints that administrators set to keep Pods away on purpose.

### Cordon and drain

`kubectl cordon` marks a node unschedulable. DaemonSet Pods stay, and new ones can still arrive.

`kubectl drain` evicts Pods, but it refuses to continue if it finds DaemonSet Pods, with the message `DaemonSet-managed Pods (use --ignore-daemonsets to ignore)`. With `--ignore-daemonsets` it leaves them running and evicts the others. Evicting them would be pointless, since the controller would recreate them on the same node. It is also useful that they stay: the leaving Pods still need network, storage and logging while they shut down. See [[10 - Disruptions, Eviction and Graceful Shutdown]].

## Updating a DaemonSet

A change to `spec.template` starts an update. Changes to other fields, such as `updateStrategy`, do not replace Pods.

For each version of the template the controller stores a **ControllerRevision**, an object that holds a copy of the template. Its hash is put on the Pods as the label `controller-revision-hash`. A Pod whose label differs from the newest hash is *old*. (A Deployment uses ReplicaSets for the same purpose. A DaemonSet has no such middle layer and owns its Pods directly.)

### OnDelete

With `type: OnDelete` the controller does not touch old Pods. You delete a Pod, and the replacement uses the new template. This hands the timing to you or to your tooling, for example to update the agent only when the node is rebooted anyway.

> [!warning] OnDelete leaves the cluster mixed
> A new node, or a Pod that was replaced for any other reason, gets the **new** template immediately. After a change under `OnDelete` you run two versions until every old Pod is gone, and nothing reminds you. `kubectl rollout status` does not work with this strategy.

### RollingUpdate with maxUnavailable

This is the default: remove the old Pod, wait until it has stopped, create the new one, wait until it is available, continue with the next node.

- The value is a number or a percentage of the nodes that should run the Pod (`status.desiredNumberScheduled`). Percentages are rounded **up**. A Deployment rounds its `maxUnavailable` down.
- A Pod is available when it has been ready for `minReadySeconds`.
- An old Pod that is already unavailable is replaced at once, without waiting for its turn. This is why a corrected template repairs a broken rollout: the broken Pods go first. It also means that the limit does not hold back the replacement of Pods that are not working.

The gap on each node is the old Pod's shutdown time, plus scheduling, image pull and startup time.

### RollingUpdate with maxSurge

Here the order on each node is reversed: the new Pod starts beside the old one, and the old one is deleted when the new one is available. `maxSurge` limits the number of nodes that do this at the same time. It is stable since v1.25 and always on (KEP-1591).

```yaml
updateStrategy:
  type: RollingUpdate
  rollingUpdate:
    maxSurge: 10%
    maxUnavailable: 0
minReadySeconds: 10
```

**You must write `maxUnavailable: 0`.** The default of 1 would apply otherwise, and the API server rejects a DaemonSet in which both values are non-zero: `may not be set when maxUnavailable is non-zero`. Both zero is rejected too.

If the old Pod stops being ready during the update, the new Pod is created on that node immediately, without regard to the surge limit.

| Question | `maxUnavailable` | `maxSurge` |
|---|---|---|
| Order on a node | Old stops, then new starts | New starts, then old stops |
| Gap on the node | Yes | No, if the new Pod's readiness is honest |
| Extra resources | None | The agent's requests twice, on each surging node |
| Two copies at once | No | Yes. The software must allow it |
| `hostPort`, or a fixed port with `hostNetwork` | Works | The two Pods want the same port |
| Exclusive lock, socket or state file on a `hostPath` | Works | Conflict, unless the software can hand over |

> [!warning] Ports and surge
> Two Pods on one node cannot hold the same host port. KEP-1591 planned to reject `hostPort` together with `maxSurge`, but the v1.38.0 validation code contains no such check. The object is accepted, the surge Pod stays `Pending` with `node(s) didn't have free ports for the requested pod ports`, and the rollout stops. With `hostNetwork: true`, ports that are listed under `ports` count as host ports as well. If they are not listed, the new process starts, fails to bind its port and crashes.

### What an update does not have

A DaemonSet is simpler than a Deployment. There is no pause, no `progressDeadlineSeconds` and no `Progressing` condition: the `conditions` field exists in the API, but the controller does not write it. **A stuck rollout does not report a failure. It just stops moving.** Use `kubectl rollout status` with `--timeout`, and an alert on nodes that lack an available Pod.

The controller deletes old Pods directly and does not use the Eviction API. A PodDisruptionBudget, which limits evictions, therefore does not slow a rollout. `maxUnavailable` is the control you have.

### Rollback

```bash
kubectl -n monitoring rollout history daemonset/node-agent
kubectl -n monitoring rollout undo daemonset/node-agent --to-revision=3
```

A rollback copies the template from a ControllerRevision into the DaemonSet. It is a normal update in every other way, with the same strategy and the same speed. Revision numbers only go up: when you roll back from 4 to 3, revision 3 is renumbered to 5. If your manifests live in Git, revert there instead, or the next apply brings the bad version back.

## Priority

A DaemonSet Pod has exactly one possible node. If that node is full, an ordinary Pod would go elsewhere, but this one waits forever. **Priority** solves it: the scheduler may *preempt*, that is remove, Pods of lower priority to make room.

| `priorityClassName` | Value | For |
|---|---|---|
| `system-node-critical` | 2000001000 | Components without which the node does not work: network, storage driver, `kube-proxy` |
| `system-cluster-critical` | 2000000000 | Components without which the cluster does not work, such as DNS |
| Your own class, for example 1000000 | At most 1000000000 | Agents that you want on every node, such as logs and metrics |
| None | 0, unless the cluster has a default class | Agents that you can live without on a full node |

Priority matters a second time when a node runs out of memory or disk. The kubelet then chooses Pods to evict. For memory it looks first at whether a Pod uses more than it requested, then at priority, then at the size of the excess. A DaemonSet Pod with no requests and no priority is an early victim, and it is lost at the moment when you most need its data. Containers of `system-node-critical` Pods also get an `oom_score_adj` of -997, which makes the kernel's out-of-memory killer choose almost anything else first ([[08 - Resource Requests, Limits and Quality of Service]]).

> [!warning] Critical means that others pay
> A critical DaemonSet with a memory leak pushes out your applications and not itself. Give such Pods a memory limit. Administrators can use a ResourceQuota to restrict who may use high priority classes.

A PriorityClass for ordinary agents:

```yaml
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: node-agents
value: 1000000
description: Logging and monitoring agents that should run on every node.
```

## Access to the host

An agent that observes or changes the node has to leave the isolation of a normal pod ([[02 - Containers from First Principles]]). Each of these settings opens one wall.

| Setting | What the pod gets | Typical reason | Risk |
|---|---|---|---|
| `hostNetwork: true` | The node's network interfaces, address and ports | Network agents, `kube-proxy`, anything that must work before the pod network does | Reaches services that listen only on the node's localhost. NetworkPolicy behaviour is undefined for such pods, and most plugins treat their traffic as node traffic |
| `hostPort` | One port on the node, forwarded to the pod | A local endpoint for other pods | Port conflicts, and exposure on the node's address |
| `hostPath` volume | A file or directory of the node | Reading `/var/log`, talking to the kubelet's plugin sockets | Depends on the path. Credentials of the kubelet or the container runtime's socket give control of the node |
| `hostPID: true` | Sight of all processes on the node | Process and security monitoring | Can read information about other pods' processes, and send signals to them if its user is allowed to |
| `privileged: true` | All capabilities, no seccomp or AppArmor confinement, SELinux type `unconfined_t` | Mounting filesystems, loading kernel modules | Practically root on the node |
| Mount propagation `Bidirectional` | Mounts made in the container appear on the host | Storage drivers | Can damage the host. Only allowed in privileged containers |

> [!danger] One compromised agent is a compromised cluster
> A DaemonSet multiplies its privileges by the number of nodes. If its image or its update channel is taken over, the attacker reaches every node. If one of its pods is broken into, the attacker has that node, the pod's ServiceAccount token, and often the tokens and Secrets of the other pods there. The RBAC good practices page asks you to run only necessary DaemonSets, with the least privilege. RBAC is role-based access control, the permission system of the API ([[03 - Authorization and RBAC]]).

How to keep the opening small:

- **Mount the narrowest path, read-only.** `/var/log`, not `/`. The documentation warns that a restriction to certain paths is only effective if the mounts are read-only, and that a read-only mount does not cover filesystems mounted below it, unless you ask for a recursive one ([[01 - Volumes and Ephemeral Storage]]).
- **Set the `type` of a `hostPath`.** `Directory`, `File` or `Socket` make the pod fail visibly if the path is missing. Without a type, no check is made.
- **Prefer single capabilities to `privileged`.** For example `NET_ADMIN` for an agent that only configures the network ([[06 - Pod Security - Security Contexts and Pod Security Standards]]).
- **Limit the ServiceAccount.** An agent rarely needs to read Secrets or to change workloads.
- **Give host-level agents their own namespace.** `hostNetwork`, `hostPID`, `hostPath`, `hostPort` and `privileged` are all forbidden by the Baseline Pod Security Standard, so the namespace needs the `privileged` level. Do not lower the level of a namespace that also holds applications.
- **Watch the disk.** Data written to a `hostPath` is not counted as the pod's ephemeral storage. A runaway buffer fills the node and not a quota.

A pod with `hostNetwork: true` uses the node's DNS settings, even though `dnsPolicy` says `ClusterFirst`. If it must resolve Service names, set `dnsPolicy: ClusterFirstWithHostNet` ([[07 - Cluster DNS and Service Discovery]]).

## Typical uses

| Use | Host access | What to watch |
|---|---|---|
| Network plugin agent. CNI is the Container Network Interface, the specification for such plugins ([[01 - The Network Model and CNI]]) | `hostNetwork`, usually privileged or `NET_ADMIN`, `hostPath` for its configuration and binary | Must tolerate not-ready nodes. An update can disturb pod creation on the node |
| `kube-proxy` ([[05 - kube-proxy and the Service Data Plane]]) | In kubeadm's manifest: `hostNetwork`, privileged, `/lib/modules`, `/run/xtables.lock` | `system-node-critical`, tolerates everything |
| Storage driver, node part. CSI is the Container Storage Interface ([[03 - CSI and How Storage Drivers Work]]) | Privileged, `/var/lib/kubelet` with `Bidirectional` propagation, `/dev` | Volumes cannot be mounted on a node where it is missing |
| Log agent ([[01 - Logging]]) | `/var/log` read-only, and a small writable directory for its read position | Cost grows with the log volume of the node |
| Node metrics exporter ([[02 - Metrics and Monitoring]]) | Read-only views of the host, often `hostNetwork` or `hostPID` | A blind spot on every tainted node that you forgot |
| Device plugin, for example for GPUs ([[07 - Node Resource Managers - CPU, Memory and Topology]]) | `/var/lib/kubelet/device-plugins`, privileged | Pods that need the device wait until it has registered |

### Talking to the local agent

| Pattern | How | Note |
|---|---|---|
| Push | The agent sends data out and has no clients | The simplest |
| Node address and known port | `hostPort` or `hostNetwork`. The client learns its node's address through the downward API, field `status.hostIP` | Works without DNS or a Service |
| Service with `internalTrafficPolicy: Local` | One Service name, traffic goes only to the Pod on the same node | If the node has no ready agent, the connection fails. It does not fall back to another node |
| Headless Service | DNS returns all agent addresses | For clients that need every agent |

```yaml
apiVersion: v1
kind: Service
metadata:
  name: node-agent
  namespace: monitoring
spec:
  selector:
    app: node-agent
  internalTrafficPolicy: Local
  ports:
    - port: 9100
      targetPort: 9100
```

### The agent is not a gate

A DaemonSet does not guarantee *order*. As soon as a node is ready, application Pods can start there, perhaps before the log agent or the storage driver runs. If that matters, use a startup taint: register nodes with a taint that only the agent tolerates, and remove the taint when the agent reports success. The Node Readiness Controller, a separate Kubernetes SIG project that was introduced on the Kubernetes blog in 2026, manages such taints from node conditions. Its API was `v1alpha1` in that article.

## Reading the status

| Column in `kubectl get daemonset` | `status` field | Counts |
|---|---|---|
| DESIRED | `desiredNumberScheduled` | Eligible nodes |
| CURRENT | `currentNumberScheduled` | Eligible nodes that have at least one Pod, even a pending one |
| READY | `numberReady` | Eligible nodes with a ready Pod |
| UP-TO-DATE | `updatedNumberScheduled` | Eligible nodes whose Pod has the newest template |
| AVAILABLE | `numberAvailable` | Eligible nodes with a Pod that has been ready for `minReadySeconds` |
| (not shown) | `numberMisscheduled` | Nodes that have a Pod but are not eligible |
| (not shown) | `numberUnavailable` | `desiredNumberScheduled` minus `numberAvailable` |

**DESIRED is not the number of nodes in the cluster.** A node with an untolerated taint is not in DESIRED, so a DaemonSet that shows 8 everywhere can be missing from four other nodes. Compare DESIRED with the number of nodes you expect.

`numberMisscheduled` above zero is often harmless. It happens when a taint with the effect `NoSchedule` arrives after the Pod did. The Pod stays, but would not be created again.

## Worked examples

> [!info] These examples are illustrative
> They are derived from the documentation and from reading the v1.38.0 controller source. Examples 2 to 4 were also checked with a small model that I wrote of the controller's rollout rules. Nothing was run on a cluster. Node names, durations and resource figures are invented.

### Example 1: a new node joins

The cluster has the `node-agent` DaemonSet from above and a network plugin DaemonSet with a blanket toleration. `node-7` joins.

| Step | Component | What happens |
|---|---|---|
| 1 | kubelet | Creates the Node object `node-7` |
| 2 | API server | An admission plugin adds the taint `node.kubernetes.io/not-ready:NoSchedule` |
| 3 | DaemonSet controller | Network plugin: all taints tolerated, so it creates a Pod with affinity to `node-7`. `node-agent`: taint not tolerated, so it does nothing |
| 4 | Scheduler | Binds the network Pod |
| 5 | kubelet | Starts it. It uses `hostNetwork`, so it needs no pod network. It installs the network configuration |
| 6 | kubelet | Reports the node as `Ready` |
| 7 | Node lifecycle controller | Removes the taint |
| 8 | DaemonSet controller | Sees the taint change. `node-7` is now eligible for `node-agent`, and it creates the Pod |
| 9 | Scheduler | From now on it also places application Pods on `node-7`, possibly before `node-agent` is ready |

### Example 2: rollout arithmetic

First the rounding, for a DaemonSet with 25 eligible nodes:

| Setting | Calculation | Nodes at the same time |
|---|---|---|
| `maxUnavailable: 1` | - | 1 |
| `maxUnavailable: 10%` | 2.5, rounded up | 3 |
| `maxUnavailable: 1%` | 0.25, rounded up | 1 |
| `maxSurge: 20%` | 5 | 5 |

Now the time. Assume that one node takes 45 seconds: 10 to stop, 20 to pull the image and start, 5 until ready, and `minReadySeconds: 10`. With *k* nodes at a time, *n* nodes need about ceil(*n* / *k*) × 45 seconds.

| Nodes | Setting | Rounds | Duration |
|---|---|---|---|
| 25 | `1` | 25 | 1125 s, about 19 minutes |
| 25 | `10%` | ceil(25 / 3) = 9 | 405 s, about 7 minutes |
| 500 | `1` | 500 | 22 500 s, more than 6 hours |
| 500 | `10%` | 500 / 50 = 10 | 450 s, 7.5 minutes |

The default of 1 is safe on a small cluster and very slow on a large one. The other side of 10% on 500 nodes is that a bad version stops 50 agents before anything halts it.

### Example 3: one node with maxSurge

`maxSurge: 1`, `maxUnavailable: 0`, `minReadySeconds: 10`.

| Time | Old Pod | New Pod | Agent available on the node |
|---|---|---|---|
| 0 s | Ready | Created | Yes, old |
| 20 s | Ready | Ready, but not yet available | Yes, old |
| 30 s | Deleted by the controller, shutting down | Available | Yes, new |
| 40 s | Gone | Available | Yes, new |

At 30 seconds the node no longer counts against the surge limit, so the next node can begin. Between 0 and 40 seconds the node carries the requests of both Pods: 2 × 200 Mi = 400 Mi of memory in our manifest. If a full node cannot reserve the second 200 Mi, the new Pod stays `Pending`, and the old one keeps running.

If the new version never becomes ready, exactly one node has a broken extra Pod, and all nodes keep a working old one. With `maxUnavailable: 1` the same mistake costs one node its agent.

### Example 4: one dead node stops the rollout

Ten nodes, `maxUnavailable: 1`. `node-3` lost power an hour ago, and its Node object still exists. Its agent Pod is still in the API, marked not ready. You change the image.

1. The controller looks at `node-3`: an old Pod, not available. It deletes the Pod and counts the node as unavailable. That makes 1.
2. The limit is 1, so no healthy node may be touched.
3. The Pod on `node-3` is now terminating, but no kubelet is there to confirm that the containers have stopped. The Pod does not disappear. The node keeps counting as unavailable.
4. Nothing more happens. Nine healthy nodes stay on the old version for as long as `node-3` stays dead.

| Setting | Result with one dead node |
|---|---|
| `maxUnavailable: 1` | 0 of 9 healthy nodes updated |
| `maxUnavailable: 2` | All 9 updated, one at a time |
| `maxSurge: 1`, `maxUnavailable: 0` | All 9 updated |

The way out is to bring the node back, or to delete its Node object if the machine is really gone. On clusters where some node is always broken, use a percentage that is larger than the usual number of dead nodes.

### Example 5: what the agents cost

A node has 1930m CPU and 7 Gi of memory allocatable. Six DaemonSets request 100m and 200 Mi each. That is 600m and 1200 Mi, or 31% of the CPU and about 17% of the memory (1200 / 7168), before the first application Pod. On 120 nodes the sum is 72 CPUs and about 141 Gi. On a node four times as large, the share falls to about 8% of the CPU. This fixed cost per node is an argument against many small nodes ([[08 - Scale Limits and Performance]]).

## Good practice

- **Set requests on every agent, and a memory limit.** Rule of thumb: the scheduler reserves space only for what is requested, and a leak should kill the agent and not the node. To test it, measure the agent on your busiest node, not on an average one, because one template serves them all.
- **Choose the priority on purpose.** Documented: use a `priorityClassName` with a higher priority if it is important that the Pod runs on each node. Rule of thumb: reserve the `system-` classes for components without which the node cannot work.
- **Decide about each taint.** Rule of thumb: list the taints in your cluster and state for each DaemonSet whether it tolerates them. Use a blanket toleration only for network, storage and proxy components.
- **Set `maxUnavailable` for your cluster size.** Rule of thumb: a percentage from about 20 nodes upwards. To test it, calculate the duration as in example 2, and ask how many broken agents you could accept.
- **Use `maxSurge` when a gap hurts and two copies are possible.** Rule of thumb: check ports, locks and state files first.
- **Write a readiness probe and set `minReadySeconds`.** Rule of thumb: they are the only brake that a rollout has. Without a probe, a broken agent counts as available as soon as its process has started, and the rollout passes over every node.
- **Try a new version on a few nodes first.** Rule of thumb: a second DaemonSet with a `nodeSelector` for canary nodes works, if the main one excludes these nodes with node affinity.
- **Do not autoscale DaemonSet requests together with node autoscaling.** Documented: vertical autoscaling makes the size of a future node's agents hard to predict, and the node autoscaler can decide wrongly ([[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]]).
- **Review host access at each upgrade of an agent.** Rule of thumb: compare the `hostPath` list, the capabilities and the RBAC rules of the new version with the old one.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| DESIRED is lower than the number of nodes | Untolerated taint, or the node labels do not match | Compare taints and labels of a missing node with the template |
| DESIRED is 0 | The `nodeSelector` matches no node, often a typing error in the label | Correct the label or the selector |
| CURRENT is lower than DESIRED, Pods are not created | Creation is rejected: Pod Security, quota, a webhook | Read the `FailedCreate` event on the DaemonSet |
| One Pod is `Pending`, with `Insufficient cpu` or `Insufficient memory` | That node is full | Raise the priority, lower the requests, or free the node |
| Pod is `Pending`, with `didn't have free ports` | Another Pod or a surge Pod holds the host port | Change the port, or use `maxUnavailable` instead of `maxSurge` |
| `ContainerCreating` on some nodes, with `hostPath type check failed` | The path does not exist there, or is of another type | Different node image or distribution. Correct the path, or use a separate DaemonSet |
| The Pod crashes only on some nodes | Different kernel, CPU architecture, GPU driver or files | Compare the nodes with `kubectl get nodes -o wide`. Use a multi-architecture image or node rules |
| `FailedDaemonPod` events again and again | Pods on that node end in phase `Failed`: eviction or rejection by the kubelet | Read the Pod's `status.reason` and the node's conditions |
| New nodes never become ready | The network plugin does not tolerate `not-ready:NoSchedule`, or cannot start | Add the toleration, then read the plugin's logs |
| The rollout does not move | A dead node uses up `maxUnavailable`, or the new Pod is not ready or not placed | Example 4, or correct the template |
| The agent disappears from busy nodes | Node-pressure eviction of a low-priority Pod | Set requests that match real use, and a priority |
| Two agents on one node | Two DaemonSets with overlapping node rules, or a surge in progress | Make the rules exclusive |
| Applications start before the agent is ready | No ordering guarantee | A startup taint |

## Debugging

### From the count to the node

```mermaid
flowchart TD
  A{"Is DESIRED the number you expect?"} -- "no" --> A1["Node not eligible: taints, nodeSelector, affinity"]
  A -- "yes" --> B{"CURRENT = DESIRED?"}
  B -- "no" --> B1["Events on the DaemonSet: FailedCreate"]
  B -- "yes" --> C{"UP-TO-DATE = DESIRED?"}
  C -- "no" --> C1["Rollout running or stuck: dead node? new Pod not ready?"]
  C -- "yes" --> D{"AVAILABLE = DESIRED?"}
  D -- "no" --> D1["Find the Pod that is not ready, look at that node"]
  D -- "yes" --> E["The DaemonSet is healthy. Look at the agent itself"]
```

```bash
kubectl -n monitoring get daemonset node-agent -o wide
kubectl -n monitoring describe daemonset node-agent
kubectl -n monitoring get pods -l app=node-agent -o wide --sort-by=.spec.nodeName
kubectl -n monitoring get pods -l app=node-agent -L controller-revision-hash
kubectl get nodes -o custom-columns='NAME:.metadata.name,TAINTS:.spec.taints[*].key'
kubectl get pods -A -o wide --field-selector spec.nodeName=node-7
kubectl -n monitoring rollout status daemonset/node-agent --timeout=10m
```

The question that solves most cases is: **what do the failing nodes have in common?** Node pool, operating system image, architecture, zone, age, a taint, a full disk.

### Reading a scheduling event

For a DaemonSet Pod on a cluster of five nodes, the event begins like this. I composed it from the message formats in the scheduler source:

```text
0/5 nodes are available: 1 Insufficient memory, 4 node(s) didn't satisfy plugin(s) [NodeAffinity].
```

It looks as if there were five problems. There is one. The four nodes were excluded because this Pod belongs to one named node. The remaining entry is the real reason. To see which node it is, read the Pod's affinity:

```bash
kubectl -n monitoring get pod node-agent-x7k2p -o jsonpath='{.spec.affinity.nodeAffinity}'
```

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Pods on nodes that are not ready | "DaemonSet" says that the automatic tolerations let Pods be scheduled onto nodes that are not ready or unreachable. | The tolerations cover only `NoExecute` (`pkg/controller/daemon/util/daemonset_util.go`). The node lifecycle controller also sets both taints with `NoSchedule` (`pkg/controller/nodelifecycle/node_lifecycle_controller.go`), new nodes get `not-ready:NoSchedule` (`plugin/pkg/admission/nodetaint/admission.go`), and the eligibility check respects it (`staging/src/k8s.io/component-helpers/apps/daemonset/helpers.go`). "Taints and Tolerations" does describe the `NoSchedule` taints. | Agents that must start early need their own toleration. While a node is not ready, it is missing from DESIRED, and its Pod counts in `numberMisscheduled`. |
| Pods per node during an update | "Perform a Rolling Update on a DaemonSet" says that at most one Pod runs on each node during the whole update. | True for `maxSurge: 0`. With `maxSurge`, an old and a new Pod run together (`pkg/controller/daemon/update.go`). The same page mentions `maxSurge`, and the API reference describes the overlap. | Do not enable surge for an agent that relies on being alone. |
| Eviction of critical Pods | "Guaranteed Scheduling For Critical Add-On Pods" says that marking a Pod as critical does not prevent evictions entirely, and that only critical *static* Pods cannot be evicted. | The kubelet's eviction manager skips every Pod with a priority of 2000000000 or more (`pkg/kubelet/eviction/eviction_manager.go`, `pkg/kubelet/types/pod_update.go`). | Do not rely on either. A critical agent that leaks memory may not be removed by node-pressure eviction, so set a limit. |
| Output of `kubectl rollout status` | `daemonset "<name>" successfully rolled out` | `daemon set "<name>" successfully rolled out` (`staging/src/k8s.io/kubectl/pkg/polymorphichelpers/rollout_status.go`) | Scripts should check the exit code, not the text. |

### Controller settings

| Setting | Default | Note |
|---|---|---|
| kube-controller-manager `--concurrent-daemonset-syncs` | 2 | How many DaemonSets are processed at the same time |
| Feature gate `StaleControllerConsistencyDaemonSet` | Beta, on since 1.36 | The controller waits until its cache shows its own earlier writes, which avoids wrong decisions based on old data |
| Metric `daemonset_controller_stale_sync_skips_total` | Alpha | Counts how often it waited for that reason |

## Checklist

- [ ] DESIRED equals the number of nodes that I expect, and I have checked this against the node list.
- [ ] For each taint in the cluster, I know whether this agent should tolerate it.
- [ ] A network plugin tolerates `node.kubernetes.io/not-ready` with the effect `NoSchedule`.
- [ ] The Pod has requests, a memory limit and a deliberate priority.
- [ ] There is an honest readiness probe, and `minReadySeconds` is not 0.
- [ ] `maxUnavailable` fits the size of the cluster and the usual number of dead nodes.
- [ ] If `maxSurge` is used, `maxUnavailable` is 0, and ports, locks and files allow two copies.
- [ ] Each `hostPath` is as narrow as possible, read-only where possible, and has a `type`.
- [ ] `privileged`, `hostNetwork` and `hostPID` are there for a reason that I can name.
- [ ] The ServiceAccount has only the permissions that the agent needs.
- [ ] An alert fires when a node has no available agent.

## Try it yourself

These need a throwaway cluster with at least two nodes that you can afford to break.

1. **Steer with labels and taints.** Goal: see the difference between the two. Create a DaemonSet with a `nodeSelector`, and add and remove the label on a node. Then add a `NoSchedule` taint, and later a `NoExecute` taint. Observe which change removes a running Pod, and how DESIRED and `numberMisscheduled` move.
2. **Read what the controller added.** Goal: separate your template from the result. Give the template a required node affinity of your own, and compare the DaemonSet with one of its Pods. Observe the affinity and the tolerations.
3. **Break a rollout.** Goal: learn what "stuck" looks like. Update to an image that does not exist, once with `maxUnavailable: 1` and once with `maxSurge: 1`. Observe how many nodes lose their agent, what the status reports, and what happens when you correct the image.
4. **Compete for a full node.** Goal: see priority at work. Fill a node with Pods that request nearly all its memory, then create a DaemonSet that does not fit. Observe the event, then give the DaemonSet a higher priority and observe which Pods disappear.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- DaemonSet: `/docs/concepts/workloads/controllers/daemonset/`
- Building a Basic DaemonSet: `/docs/tasks/manage-daemon/create-daemon-set/`
- Perform a Rolling Update on a DaemonSet: `/docs/tasks/manage-daemon/update-daemon-set/`
- Perform a Rollback on a DaemonSet: `/docs/tasks/manage-daemon/rollback-daemon-set/`
- Running Pods on Only Some Nodes: `/docs/tasks/manage-daemon/pods-some-nodes/`
- DaemonSet API reference: `/docs/reference/kubernetes-api/apps/daemon-set-v1/`
- Taints and Tolerations: `/docs/concepts/scheduling-eviction/taint-and-toleration/`
- Pod Priority and Preemption: `/docs/concepts/scheduling-eviction/pod-priority-preemption/`
- Node-pressure Eviction: `/docs/concepts/scheduling-eviction/node-pressure-eviction/`
- Guaranteed Scheduling For Critical Add-On Pods: `/docs/tasks/administer-cluster/guaranteed-scheduling-critical-addon-pods/`
- Safely Drain a Node: `/docs/tasks/administer-cluster/safely-drain-node/`
- Resource Quotas: `/docs/concepts/policy/resource-quotas/`
- Node Autoscaling: `/docs/concepts/cluster-administration/node-autoscaling/`
- Horizontal Pod Autoscaling: `/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale/`
- Static Pods: `/docs/concepts/workloads/pods/static-pods/`
- Volumes: `/docs/concepts/storage/volumes/`, and the volume types reference: `/docs/reference/storage/volume-types/`
- Linux kernel security constraints for Pods and containers: `/docs/concepts/security/linux-kernel-security-constraints/`
- Pod Security Standards: `/docs/concepts/security/pod-security-standards/`
- Role Based Access Control Good Practices: `/docs/concepts/security/rbac-good-practices/`
- Network Policies: `/docs/concepts/services-networking/network-policies/`
- DNS for Services and Pods: `/docs/concepts/services-networking/dns-pod-service/`
- Service Internal Traffic Policy: `/docs/concepts/services-networking/service-traffic-policy/`
- Logging Architecture: `/docs/concepts/cluster-administration/logging/`
- Device Plugins: `/docs/concepts/extend-kubernetes/compute-storage-net/device-plugins/`
- Introducing Node Readiness Controller (blog, 2026-02-03): `/blog/2026/02/03/introducing-node-readiness-controller/`

Kubernetes Enhancement Proposals, the GitHub repository `kubernetes/enhancements`:

- KEP-548: Graduate ScheduleDaemonSetPods to GA, `keps/sig-scheduling/548-schedule-daemonset-pods`
- KEP-1591: Allow DaemonSets to surge during update like Deployments, `keps/sig-apps/1591-daemonset-surge`

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `staging/src/k8s.io/api/apps/v1/types.go`, `pkg/apis/apps/v1/defaults.go`, `pkg/apis/apps/validation/validation.go`
- `pkg/controller/daemon/daemon_controller.go`, `pkg/controller/daemon/update.go`, `pkg/controller/daemon/util/daemonset_util.go`, `staging/src/k8s.io/component-helpers/apps/daemonset/helpers.go`
- `cmd/kube-controller-manager/app/apps.go` (backoff for failed Pods), `pkg/controller/daemon/config/v1alpha1/defaults.go`
- `pkg/controller/nodelifecycle/node_lifecycle_controller.go`, `plugin/pkg/admission/nodetaint/admission.go`
- `pkg/scheduler/framework/plugins/nodeaffinity/node_affinity.go`, `pkg/scheduler/framework/plugins/nodeports/node_ports.go`, `pkg/scheduler/algorithm.go`, `pkg/scheduler/framework/types.go`
- `pkg/apis/core/v1/defaults.go` (host ports with `hostNetwork`), `pkg/apis/scheduling/types.go`, `pkg/volume/hostpath/host_path.go`
- `pkg/kubelet/eviction/eviction_manager.go`, `pkg/kubelet/types/pod_update.go`
- `staging/src/k8s.io/kubectl/pkg/drain/filters.go`, `staging/src/k8s.io/kubectl/pkg/polymorphichelpers/rollout_status.go`, `pkg/printers/internalversion/printers.go`
- `cmd/kubeadm/app/phases/addons/proxy/manifests.go` (kube-proxy DaemonSet), `test/e2e/testing-manifests/storage-csi/gce-pd/node_ds.yaml` (example of a CSI node DaemonSet)
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)

## Self-check questions

1. Which component decides that a DaemonSet Pod belongs on `node-7`, and which one sets `spec.nodeName`? Why are these two different components?
2. A cluster has 12 nodes and the DaemonSet shows DESIRED 9, READY 9. Is everything in order? What do you check?
3. You remove a label that the `nodeSelector` needs, and on another node you add an untolerated `NoSchedule` taint. What happens to the Pod on each node?
4. Why does a network plugin need a toleration of its own, although the controller adds one for `not-ready`?
5. You add `maxSurge: 1` to a DaemonSet and change nothing else. What does the API server say, and why?
6. A DaemonSet has 40 eligible nodes and `maxUnavailable: 5%`. How many nodes are updated at the same time? What if two nodes are dead?
7. An agent has no requests and no priority class. The scheduler places it even on a node whose CPU and memory are fully reserved. Why is that not good news?
8. Why is a log agent that mounts `/` read-write a larger risk as a DaemonSet than as a single Pod?

> [!success]- Answers
> 1. The DaemonSet controller decides, and writes the node's name into the Pod's node affinity. The default scheduler checks that the Pod fits and creates the binding, which sets `spec.nodeName`. In this way only one component judges resources, and the Pod can use priority and preemption.
> 2. Not necessarily. DESIRED counts eligible nodes only. Find the three nodes without a Pod, and compare their taints and labels with the template. They may be excluded on purpose, for example control plane nodes.
> 3. On the first node the Pod is deleted, because the node no longer matches. On the second it keeps running, but would not be created again. That node leaves DESIRED and counts in `numberMisscheduled`.
> 4. The automatic toleration covers the effect `NoExecute`, which prevents eviction. A node that is not ready also has the taint with the effect `NoSchedule`, and the node becomes ready only after the plugin has started.
> 5. It rejects the change: `maxSurge` may not be set when `maxUnavailable` is non-zero. The unset `maxUnavailable` has its default value of 1. Set it to 0.
> 6. 5% of 40 is 2. If two nodes are dead, they use up both places, and no healthy node is updated until they return or their Node objects are deleted.
> 7. Nothing is reserved for it, so the node is overcommitted by whatever the agent really uses. When memory runs short, any use at all exceeds its request of zero, and its priority is the lowest, so it is among the first Pods to be evicted.
> 8. Write access to the root filesystem amounts to control of the node. A DaemonSet has this on every node, so a compromised image reaches the whole cluster at once, and there are as many places to break in as there are nodes.

**Next:** [[07 - Jobs and CronJobs]]
