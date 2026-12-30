#kubernetes #operations

# Upgrades, Version Skew and API Deprecations

> [!abstract] What you will learn
> - How long a Kubernetes version is supported, and what that means for your upgrade rhythm.
> - Which component may be older or newer than which, as one table, and why the upgrade order follows from it.
> - What `kubeadm upgrade` does on three control plane nodes and the workers: every phase, what restarts, what is checked, and what is not.
> - What can be rolled back at each step, and where the way back ends.
> - How versioned feature gates, `--emulated-version` and `--min-compatibility-version` separate a new binary from new behaviour.
> - How to find deprecated API use before an upgrade does, and when stored objects must be rewritten.
> - What to check for the move from v1.37 to v1.38, item by item.

## Summary

A Kubernetes upgrade is not one action. It is a series of small replacements, and between any two of them the cluster runs **mixed versions**. Everything in this file follows from keeping each mixed state legal.

Six facts carry most of it:

1. **A minor version lives about 14 months.** Three minor versions appear per year. One upgrade session per year is possible, but it then covers three minor versions.
2. **The API server goes first, and nothing that talks to it may be newer.** The control plane moves one minor version at a time. Nodes may lag up to three.
3. **kubeadm upgrades one machine per command.** `kubeadm upgrade apply` handles the first control plane node, `kubeadm upgrade node` the others and the workers. It never upgrades the kubelet binary, never drains, and never touches your network plugin.
4. **kubeadm's success message proves less than it seems to.** After replacing a control plane component, it waits until the pod's phase is `Running`. A container that crashes in a loop also has the phase `Running`.
5. **The most common way to break an upgrade is old configuration**: a feature gate that no longer exists, an API version that is no longer served, a patch that was not passed again.
6. **Going back is easy for a manifest, hard for a cluster, and impossible for data written in the meantime** unless you give up those writes. Find problems early, on the first node.

This file describes the upgrade from v1.37 to v1.38.0. A *minor version* is the middle number (1.**38**.0), a *patch version* the last (1.38.**0**). *Skew* is the difference between the versions of two components.

## Releases and support

### The cycle

Kubernetes releases about three minor versions per year. The plan used to be four. KEP-2572 (a KEP is a Kubernetes Enhancement Proposal, the design document for a change) formalised three, starting with v1.22, because most organisations could not keep up with a new version every three months. The v1.38 cycle ran for 15 weeks.

Each minor version gets its own release branch. Patch releases come from that branch, typically once a month, and more often shortly after a new minor version. They contain fixes, including security fixes.

Support lasts about 14 months (KEP-1498):

- **12 months of standard support**, with regular fixes.
- **2 months of maintenance mode**, only for vulnerabilities with a CVE number, dependency problems and critical core issues.
- Then **end of life** (EOL). No more fixes, not even for security.

The state on 2026-12-28, from the project's schedule:

| Version | Released | Latest patch | Maintenance mode from | End of life |
|---|---|---|---|---|
| 1.38 | 2026-12-16 | 1.38.0 | 2027-12-28 | 2028-02-28 |
| 1.37 | 2026-08-26 | 1.37.4 | 2027-08-28 | 2027-10-28 |
| 1.36 | 2026-04-22 | 1.36.8 | 2027-04-28 | 2027-06-28 |
| 1.35 | 2025-12-17 | 1.35.12 | 2026-12-28 | 2027-02-28 |

Four versions are listed, although the policy speaks of three supported branches. That is the two-month overlap. It exists so that a user of the oldest version can test and move after a new one appears.

> [!tip] Patch upgrades are a different, smaller thing
> **Documented:** go to the latest patch of your current minor version first, and then to the latest patch of the target. Many upgrade bugs are fixed in patches. A patch upgrade brings no new API and needs no drain by policy. Do these often, and the minor upgrade becomes a routine that you already know.

### How a change reaches your cluster

An enhancement has a KEP with metadata that you can read: `status` (such as `implementable` or `implemented`), `stage` (`alpha`, `beta`, `stable`) and a target release for each stage. The KEP template asks the authors for an "Upgrade / Downgrade Strategy", a "Version Skew Strategy" and a section "Rollout, Upgrade and Rollback Planning". When a feature worries you, those three sections are the best place to look.

What each stage means for an upgrade:

| Stage | In your cluster after the upgrade | Your task |
|---|---|---|
| Alpha | Off. Nothing changes | None, unless you enabled it. Alpha APIs and fields can change or vanish between any two versions |
| Beta | Usually **on**. New behaviour arrives without your action | Read about every gate that turned on |
| Stable | On, usually locked | Remove the gate from your configuration |
| Gate removed | The feature is unconditional | The gate name must be gone **before** the upgrade |

Since KEP-5241, a gate should be complete before it is on by default, and the step from beta to stable should bring no significant change. So the risky moment is "beta, now on", not "now stable". The lifecycle itself is in [[04 - The Kubernetes API - Objects, Groups and Versions]], and the project's process in [[01 - The Kubernetes Project - SIGs, KEPs and Releases]].

## Version skew

### The rules

This is the official Version Skew Policy, applied to v1.38. "Newest" and "oldest" refer to the API servers of one cluster.

| Component | Compared with | May be newer? | May be older by | With all API servers at 1.38 | With API servers at 1.38 **and** 1.37 |
|---|---|---|---|---|---|
| kube-apiserver | The other API servers | | 1 minor | 1.38, 1.37 | 1.38, 1.37 |
| kube-controller-manager, kube-scheduler, cloud-controller-manager | The API servers they talk to | No | 1 minor | 1.38, 1.37 | 1.37 only, if they can reach any of them |
| kubelet | kube-apiserver | No | 3 minors | 1.38, 1.37, 1.36, 1.35 | 1.37, 1.36, 1.35 |
| kube-proxy | kube-apiserver | No | 3 minors | 1.38, 1.37, 1.36, 1.35 | 1.37, 1.36, 1.35 |
| kube-proxy | The kubelet on its node | Yes, by 3 | 3 minors | | |
| kubectl | kube-apiserver | Yes, by 1 | 1 minor | 1.39, 1.38, 1.37 | 1.38, 1.37 |

kubeadm adds rules of its own:

| kubeadm v1.38 | Allowed |
|---|---|
| Cluster version it can manage | 1.38 or 1.37 |
| kubelet on the machine | 1.38 down to 1.35 |
| Upgrading a node | A node last managed by kubeadm 1.37 or 1.38 |
| `kubeadm join` | The same minor version that last created or upgraded the cluster |

The last column of the first table is the important one. **During an upgrade, the oldest API server sets the upper limit and the newest sets the lower limit.** A kubelet that can reach a 1.37 API server through a load balancer must not be 1.38 yet.

### Why these rules

**Why must nobody be newer than the API server?** A component is written against the API of its own version. A newer kubelet may read a field, or call an endpoint, that an older API server does not know. The server drops unknown fields, so the failure would be silent. The other direction is safe, because the API promises to keep serving what older clients use.

**Why only one minor version between API servers?** They share one etcd. The new server must not write data that the old one cannot read. The project guarantees that for one version, by moving storage versions late (rule 4b of the deprecation policy). For the same reason **the API server must not skip a minor version**, even if it is the only one.

**Why three versions for nodes?** Until v1.28 it was two. KEP-3935 extended it, because draining every node is the expensive part of an upgrade. With three, a cluster can move its control plane 1.35 → 1.36 → 1.37 → 1.38 and drain its nodes once.

### The order

The rules leave one order:

```mermaid
flowchart LR
  E["etcd<br/>all members"] --> A["kube-apiserver<br/>all instances"]
  A --> C["controller-manager, scheduler,<br/>cloud-controller-manager"]
  C --> P["kube-proxy and CoreDNS"]
  C --> K["kubelets<br/>node by node"]
  A --> CL["kubectl and other clients"]
```

- **etcd first** is the order of the documentation for manual upgrades. The new API server was tested with the new etcd ([[02 - etcd for Kubernetes - Data, Sizing and Operations]]).
- **All API servers before the controllers**, if the controllers reach the API through a load balancer. On a kubeadm cluster they do not: `controller-manager.conf` and `scheduler.conf` point to the API server of their own node. So kubeadm may upgrade all of them on one node together, while other nodes are still old.
- **Kubelets last.** On kubeadm control plane nodes the kubelet also uses the local API server, so it can follow at once. Workers use the shared endpoint, so they have to wait until the last API server is new.

Before the API servers move, admission webhooks must be ready too. **Documented:** they must accept the new API versions and fields that the new server will send. `matchPolicy: Equivalent`, the default, lets a webhook written for one version also see requests in others ([[05 - Admission Control, Webhooks and CEL Policies]]).

### Two API servers of different versions

While versions are mixed, a client can get a different answer depending on the server it reaches. A new API type exists on one and gives a 404 on the other. That is more than an annoyance: a controller that builds a list of all types could conclude that a type is gone.

The **mixed version proxy** (gate `UnknownVersionInteroperabilityProxy`, beta, on since v1.36) solves this. An API server that does not know a requested type forwards the request to a peer that does. If the peer does not answer, the client gets a 503 and not a false 404. Discovery at `/apis` is merged over all servers.

The gate alone is not enough. The server also needs `--peer-ca-file` and the front-proxy client certificate flags. kubeadm v1.38.0 does not set `--peer-ca-file` (derived from its manifest code), so the proxying is not active on a default kubeadm cluster. Until you configure it, avoid creating objects of brand-new API types before all API servers are upgraded.

## A kubeadm upgrade, step by step

The example cluster has three control plane nodes, `cp-1` to `cp-3`, with stacked etcd (one etcd member on each) behind the name `api.cluster.example.com`, and several workers. It runs v1.37.4. The target is v1.38.0.

> [!info] How this trace was built
> It is derived from the documentation and from `cmd/kubeadm/app` in the v1.38.0 source. Nothing was run. Messages are quoted from the source.

### Before the first command

1. Read the release notes, and the section "Moving to v1.38: what to check" in this file.
2. Take an etcd snapshot and copy `/etc/kubernetes/pki` ([[07 - Backup, Restore and Disaster Recovery]]).
3. Make sure that `kubeadm-config` describes reality. The upgrade regenerates every manifest from it. A flag that you once edited directly into `/etc/kubernetes/manifests/kube-apiserver.yaml` disappears.
4. Have the **patches directory** on every node where you used one. kubeadm does not store patches in the cluster. Every `apply` and `node` needs `--patches` again ([[02 - Building a Cluster with kubeadm]]).
5. Change the package repository to the one of the new minor version. The community repositories are separate for each minor version.

### Step 1: a new kubeadm on `cp-1`

You install the kubeadm package at 1.38.0. Only a command line tool changes. Nothing restarts.

### Step 2: `kubeadm upgrade plan`

It compares versions and prints what would change. It also runs the health checks:

| Check | What it does |
|---|---|
| `CoreDNSUnsupportedPlugins`, `CoreDNSMigration` | Can the current Corefile be converted for the new CoreDNS? |
| `CreateJob` | Creates a real Job named `upgrade-health-check-<number>` in `kube-system` with the pause image, and waits up to 60 seconds for it to finish. Skipped if no node is schedulable |
| `ControlPlaneNodesReady` | All **control plane** nodes are `Ready` |
| `StaticPodManifest` | The three manifests exist on this machine |

So `plan` is not purely read-only: it runs one tiny pod. A policy that rejects this Job stops the upgrade before it starts. That is useful, because it shows that the cluster can admit, schedule and run a pod.

The last table of the output shows the *component configs*, the kubelet and kube-proxy configurations that kubeadm keeps in ConfigMaps. "Manual upgrade required" would mean that you supplied one in a version that this kubeadm cannot read.

`kubeadm upgrade diff v1.38.0` shows the changes in the static pod manifests. Since v1.38 this includes etcd. It does not take patches into account: there is no `--patches` flag for `diff`, and it renders the manifests without them. Lines that your patches add therefore appear as removed.

### Step 3: `kubeadm upgrade apply v1.38.0`

The command runs eight phases.

**Phase `preflight`.** After a root check, a system check and a check of the container runtime, it repeats the health checks above. Then it applies the version rules (`phases/upgrade/policy.go`):

| Situation | Result |
|---|---|
| Target more than 1 minor above the cluster | Fatal, `--force` does not help |
| Target more than 1 minor below the cluster | Fatal |
| Target a newer minor version than kubeadm | Fatal |
| Target a newer patch than kubeadm | Error, `--force` skips it |
| kubeadm a newer minor version than the target | Error, `--force` skips it |
| A kubelet more than 3 minors older than the target | Error, `--force` skips it |
| Target is a pre-release | Error without the matching `--allow-…` flag |

It asks for confirmation and pulls the images. A failure up to here has changed nothing. You can pull in advance with `kubeadm config images pull`.

**Phase `control-plane`.** This is the heart of the upgrade.

```mermaid
sequenceDiagram
  participant K as kubeadm
  participant D as "/etc/kubernetes"
  participant L as "kubelet on cp-1"
  participant A as "API (load balancer)"
  K->>D: "render new manifests in tmp/kubeadm-upgraded-manifests…"
  K->>K: "etcd: check majority, copy data directory"
  loop "etcd, kube-apiserver, kube-controller-manager, kube-scheduler"
    K->>D: "renew the certificates of this component"
    K->>D: "move old manifest to backup, new one to manifests/"
    L->>L: "stop the old static pod, start the new one"
    L->>A: "replace the mirror pod (new config.hash)"
    K->>A: "poll: hash changed? then: all pods of this component Running?"
  end
  K->>D: "renew admin.conf (and super-admin.conf if present)"
```

Details that matter:

- **etcd goes first, on this node only.** kubeadm asks all members for their status and continues if a **majority** is healthy. Then it copies this member's data directory to `/etc/kubernetes/tmp/kubeadm-backup-etcd-<date>-<time>`. The disk needs space for that copy.
- From kubeadm v1.37.4 to v1.38.0, etcd moves from 3.7.0 to 3.7.3, a patch upgrade. If the etcd manifest were unchanged, kubeadm would still restart etcd when the API server changes, so that etcd picks up its renewed certificates.
- **While etcd restarts, the API server of this node stalls**, because it talks only to its local member. **Documented** workaround: send SIGTERM to `kube-apiserver` about 20 seconds earlier, so that it finishes its requests and closes connections. Behind a load balancer, clients then use the other two.
- **Each component is replaced by moving a file.** A component whose manifest did not change is skipped. The kubelet notices the new file and replaces the static pod.
- **The wait** has two parts, each with a limit of 5 minutes (`timeouts.upgradeManifests`). First, the annotation `kubernetes.io/config.hash` on the mirror pod must change. Second, all pods with the label `component=<name>` in `kube-system`, on **all** control plane nodes, must have the phase `Running`.
- **Certificates are renewed** together with the component that uses them, for another year. `--certificate-renewal=false` turns this off ([[03 - Cluster PKI and Certificates]]).

> [!warning] "Upgraded successfully" does not mean healthy
> `kubeadm init` and `join` query the health endpoints of the three components. The upgrade path does not (derived from `cmd/kubeadm/app/util/apiclient/wait.go` and its callers). It looks at the pod phase. A container that starts, fails and restarts keeps its pod in the phase `Running`. A scheduler or controller manager with a removed feature gate can therefore pass. The old instances on `cp-2` and `cp-3` keep the leader lease and hide the fault until the last one is replaced. **Check readiness and restart counts yourself after every node.**

**Phase `upload-config`.** The new version goes into the ConfigMap `kubeadm-config`, and the kubelet configuration into `kubelet-config`. From now on, `kubeadm upgrade node` on another machine has v1.38.0 as its target. This is why `apply` runs first and only once.

**Phase `kubeconfig`** (hidden). If `kubelet.conf` on this control plane node still points to the shared endpoint, it is changed to the local API server and the kubelet is restarted.

**Phase `kubelet-config`.** `/var/lib/kubelet/config.yaml` is backed up and rewritten from the cluster's version, plus `instance-config.yaml`, plus your patches. The running kubelet, still 1.37, does not read it until it restarts.

**Phase `bootstrap-token`.** RBAC rules for joining nodes are created or updated.

**Phase `addon`.** kubeadm compares the API server image on all control plane nodes. As long as one is different, it prints `Skipping upgrade of addons because control plane instances [...] have not been upgraded`. So CoreDNS and kube-proxy wait for `cp-3`. **Documented:** do not start the last control plane node before the others are finished.

**Phase `post-upgrade`.** Reserved for tasks of one release. In v1.38.0 it does nothing.

At the end: `[upgrade] SUCCESS! A control plane node of your cluster was upgraded to "v1.38.0".` Read it literally. It says *a* node.

### Step 4: the network plugin

**Documented** as a manual step at this point, once per cluster. Check first whether your plugin's version supports v1.38 at all.

### Step 5: the kubelet on `cp-1`

1. `kubectl drain cp-1 --ignore-daemonsets`. Static pods stay, so the control plane of this node keeps running.
2. Install the kubelet and kubectl packages at 1.38.0.
3. `systemctl daemon-reload` and `systemctl restart kubelet`.
4. `kubectl uncordon cp-1`.

This kubelet may be 1.38 although `cp-2` and `cp-3` still run 1.37 API servers, because it talks only to its own.

### Step 6: `cp-2`, then `cp-3`

Install kubeadm, run `kubeadm upgrade node`, then repeat step 5. The command has the phases `preflight`, `control-plane`, `kubeconfig`, `kubelet-config`, `addon` and `post-upgrade`. Differences from `apply`:

- It takes the target from `kubeadm-config`. There is no version argument.
- **It does not run the cluster health checks or the version rules** (`cmd/phases/upgrade/node/preflight.go`). Nobody checks that `cp-1` is healthy before you continue. You have to.
- The etcd check still runs. With three members, a majority is two. If the new etcd on `cp-1` is broken, the majority still exists now, but restarting etcd on `cp-2` takes it away.

On `cp-3`, all API servers have the new image at last, so the `addon` phase runs:

| Add-on | What kubeadm writes | What survives |
|---|---|---|
| kube-proxy | ConfigMap and DaemonSet. The DaemonSet rolls over all nodes, workers included | Your configuration values. An empty `mode` becomes `iptables` |
| CoreDNS | Deployment with the new image, v1.14.6 to v1.15.0 | The replica count. A changed Corefile is migrated or kept, a default one is replaced |

Other manual edits of the two workload objects are overwritten. Put them into patches (`corednsdeployment`, `kubeproxydaemonset`).

> [!tip] Set the kube-proxy mode yourself
> kube-proxy v1.38 warns if no mode is set, because the default will change from `iptables` to `nftables` in Kubernetes 1.40. The kubeadm upgrade hides this by writing `iptables`. If you run kube-proxy another way, write the mode down now, so that a later upgrade does not change your data plane. If it says `ipvs`, plan the migration ([[05 - kube-proxy and the Service Data Plane]]).

### Step 7: the workers

All API servers are 1.38 now, so the workers may follow. They may also stay at 1.37 for a while. On each worker:

1. Install kubeadm and kubectl, and run `kubeadm upgrade node`. On a worker this only rewrites the kubelet configuration.
2. Drain the node.
3. Install the kubelet package and restart the service.
4. Uncordon it.

### The versions in between

| After | API servers | etcd | Controllers | kube-proxy, CoreDNS | Kubelets |
|---|---|---|---|---|---|
| Start | 37, 37, 37 | 3.7.0 × 3 | 37 | 1.37, v1.14.6 | all 37 |
| `apply` on `cp-1` | **38**, 37, 37 | **3.7.3**, 3.7.0, 3.7.0 | 38 on `cp-1` | unchanged | all 37 |
| Kubelet on `cp-1` | 38, 37, 37 | same | same | unchanged | `cp-1` 38 |
| `node` on `cp-2` | 38, **38**, 37 | 3.7.3, **3.7.3**, 3.7.0 | 38 on two | unchanged | `cp-1` 38 |
| `node` on `cp-3` | 38, 38, **38** | 3.7.3 × 3 | 38 | **1.38, v1.15.0** | two at 38 |
| Workers done | 38 × 3 | 3.7.3 × 3 | 38 | 1.38 | all **38** |

Every line obeys the skew table. Try to find a different order that does, and you will see how little freedom there is.

### If something fails

kubeadm keeps the old manifests until a component has passed its wait. On failure it moves the backups into place again and reports `couldn't upgrade control plane. kubeadm has tried to recover everything into the earlier state`.

| Failure | What kubeadm restores | What stays new |
|---|---|---|
| etcd does not come up | The etcd manifest. If the etcd cluster is then still unavailable, also this member's data directory | Renewed certificates (still valid) |
| kube-apiserver fails | The API server manifest | etcd on this node |
| Controller manager or scheduler fails its wait | The manifests of every component replaced so far, except etcd | etcd on this node |
| The kubeadm process is killed | Nothing | Whatever was done |

In the last case, run the same command again. **Documented:** it is idempotent. `kubeadm upgrade apply --force` with the running version also repairs a half-finished state. The backups stay in `/etc/kubernetes/tmp` after a success too, and you have to delete them. Each etcd backup is a full copy of the database.

> [!warning] The kubeadm etcd backup is not a cluster backup
> It is a file copy of **one member's** directory, taken while etcd was running. kubeadm uses it to repair that member. For the way back to an earlier state of the cluster, you need a real snapshot from `etcdctl snapshot save`. Do not copy the directory back by hand while the other members are healthy: the member would have forgotten writes that it had already confirmed. Remove it and join it again instead (rule of thumb, derived from how Raft counts confirmations, see [[01 - etcd Internals - Raft, MVCC and bbolt]]).

## Upgrading nodes

### Why a minor upgrade needs a drain

**Documented:** in-place minor upgrades of a kubelet with running pods are not supported. Draining ensures that pods are admitted again and containers created again by the new version. A new minor version may also treat pods differently that the old one had already set up. KEP-3935 states that patch updates of the kubelet *can* be done in place. Then the containers keep running while the service restarts ([[01 - The Kubelet - Architecture and the Sync Loop]]).

Drain mechanics are in [[10 - Disruptions, Eviction and Graceful Shutdown]]. Four points decide how an upgrade goes:

- A PodDisruptionBudget (PDB) that allows zero disruptions blocks the drain forever. Find these the week before: look for `ALLOWED DISRUPTIONS` 0.
- Each evicted pod needs room elsewhere. Without spare capacity, the replacement is `Pending`, the budget stays used up, and the next drain waits.
- `kubectl drain` does not remove the node from external load balancers ([[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]]).
- When the last pod is gone, a volume may still be unmounting. Before you reboot or delete the machine, wait until no `VolumeAttachment` names the node ([[03 - CSI and How Storage Drivers Work]]).

### In place or replace

| | Upgrade in place | Replace the node |
|---|---|---|
| How | Drain, new packages, restart, uncordon | Add a machine with the new image, drain the old one, delete it |
| Fits | Bare metal, few machines, local data | Cloud, virtual machines, immutable operating systems |
| Capacity during the work | One node less | Same or more, if you add first |
| Operating system, runtime | Separate work | Arrive together with the kubelet |
| Old configuration | Accumulates | Gone |
| Way back | Reinstall packages, after another drain | Use the old image again |
| Local volumes | Survive | Lost |
| Needs | A plan per machine | Automation for joining, and a kubeadm of the right version in the image |

**Documented:** both are valid. *Rule of thumb*: replace where a machine is cheap to create, because every new node is then built the same way. To test whether you can, delete one worker on purpose and measure how long it takes to get an equal one. Managed node groups and Cluster API automate this ([[10 - Cluster Lifecycle Tools and Distributions]]), and node autoscalers can too ([[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]]).

In both cases, start with one node, a **canary**. Leave it for a day with real workloads. Then continue in groups that your capacity and budgets allow.

The container runtime has its own versions and its own support table. Upgrade it in the same drain, but know which of the two caused a problem: do the runtime first on the canary ([[04 - Container Runtimes - CRI, containerd and runc]]). **Documented** for device plugins: they must support the new kubelet's device plugin API before the node is upgraded.

## Binary version, emulation version, compatibility version

An upgrade normally changes two things at the same moment: the program, with its bug fixes and new bugs, and the behaviour, with its new defaults and APIs. If something breaks, you do not know which of them did it. Since v1.32, control plane components can separate the two.

Each has three versions:

| Version | Flag | Meaning | Default in v1.38 | Range in v1.38 |
|---|---|---|---|---|
| Binary | none | What is installed | 1.38 | |
| Emulation | `--emulated-version` | Whose features, gates and APIs it shows | 1.38 | 1.35 to 1.38 |
| Minimum compatibility | `--min-compatibility-version` | The oldest control plane version that must be able to live with this one | Emulation minus 1, so 1.37 | 1.35 up to the emulation version |

The flags exist on kube-apiserver, kube-controller-manager and kube-scheduler. The kubelet and kube-proxy do not have them.

### What the emulation version changes

**Feature gates.** In the source, every gate has a list of entries, each with a version. The component takes the newest entry that is not newer than the emulation version. If an entry also has a minimum compatibility version, it counts only if yours is at least as high. Three gates from the v1.38.0 list:

| Gate | Entries | Emulating 1.37 | Default 1.38 | 1.38 with minimum compatibility 1.38 |
|---|---|---|---|---|
| `ContainerStopSignals` | alpha 1.33; beta on 1.38 | alpha, off | beta, on | beta, on |
| `PodLevelResources` | alpha 1.32; beta on 1.34; stable, locked 1.38 | beta, on, can be turned off | locked on | locked on |
| `DRANodeAllocatableResources` | alpha 1.36; beta off 1.38; beta on 1.38 if compatibility ≥ 1.38 | alpha, off | beta, **off** | beta, **on** |

**Served APIs.** Every built-in type records the release in which it was introduced and, for some, the one in which it is removed. The API server compares both with the emulation version. A type introduced later is not served. A type removed later is served again, if it is enabled and its code still exists.

### What the minimum compatibility version changes

It protects the way back. It decides:

- the **storage version** of built-in types: normally the most preferred version that already existed in that release and is not alpha;
- which CEL libraries (CEL is the Common Expression Language used in policies and CRD rules) are accepted in new expressions;
- gates such as the third one above, whose effect an older peer could not handle.

With the default, an upgraded API server writes only what a 1.37 server can read. That is what makes a mixed cluster safe. In v1.38, raising it to 1.38 turns on four more gates: `DRANodeAllocatableResources`, `CertificateSigningRequestMLDSA`, `PodCertificateMLDSA` and `ServiceAccountTokenMLDSA`. It also allows storage compression. The comment in the source is plain about the price: after that, "rollbacks are no longer supported". If you never raise it, these features normally arrive one release later, when the default moves on.

### An upgrade in three moves

This procedure is my own, built from the documented flags. Test it before you rely on it.

1. On 1.37, set `--emulated-version=1.37` for the three components. It equals the default, so nothing changes. It must also be in `kubeadm-config`:

```yaml
apiVersion: kubeadm.k8s.io/v1beta4
kind: ClusterConfiguration
apiServer:
  extraArgs:
    - name: emulated-version
      value: "1.37"
controllerManager:
  extraArgs:
    - name: emulated-version
      value: "1.37"
scheduler:
  extraArgs:
    - name: emulated-version
      value: "1.37"
```

2. Upgrade the control plane to 1.38 as usual. The binaries are new, the behaviour is the old one. Watch for some days. A problem now comes from the binary.
3. Remove the flag, node by node. Now the new gates and APIs appear. A problem now comes from a feature, and you can put the flag back without changing a binary.

> [!warning] Keep the kubelets at 1.37 until step 3 is finished
> KEP-4330 defines skew against the *emulation* version: a kubelet must not be newer than what the API server emulates. The official skew policy page does not mention emulation at all. The careful reading is to follow both.

Limits of the mechanism:

- It is not an exact copy of the old version. KEP-4330 says that it controls APIs, gates, configuration and flags, and is "not a bug-for-bug compatibility model".
- Alpha features under emulation are not supported. The component logs a warning.
- **It does not bring back a removed gate.** A gate whose code is gone is unknown at every emulation version.
- If `--runtime-config` names an API version that was introduced after the emulation version, the API server does not start.
- The documentation names no stage for the flags. The KEP's metadata still says alpha.

`GET /version` shows all three values (`emulationMajor`, `emulationMinor`, `minCompatibilityMajor`, `minCompatibilityMinor`), and so does the alpha metric `version_info`.

## Deprecated and removed APIs

The rules are in [[04 - The Kubernetes API - Objects, Groups and Versions]]. In one line: a stable version stays for the whole major version, a beta version is served for at least 9 months or 3 releases after its deprecation, and alpha promises nothing.

**What breaks when a version is removed?** Not the data. The API server can still decode it and offers the object in the remaining versions. What breaks is every *client* that asks for the old one: manifests in a repository, a controller with an old client library, a CI job, a Helm release.

New beta APIs have been off by default since v1.24, and in v1.38 no beta version of a built-in type is served by default. So a built-in removal can only hit you if somebody enabled a beta version with `--runtime-config`. Add-ons have their own API versions with their own removals. That makes the list short and easy to forget.

### What disappears next

From the lifecycle data in `staging/src/k8s.io/api` at v1.38.0. Later releases can still change these plans.

| API version | Types | Not served from | Use instead |
|---|---|---|---|
| `resource.k8s.io/v1beta1` | DeviceClass, ResourceClaim, ResourceClaimTemplate, ResourceSlice | **1.38** | `resource.k8s.io/v1` |
| `resource.k8s.io/v1beta2` | The same four | 1.39 | `resource.k8s.io/v1` |
| `resource.k8s.io/v1beta2` | DeviceTaintRule, a fifth kind in this version since 1.36 | 1.42 | `resource.k8s.io/v1` |
| `coordination.k8s.io/v1beta1` | LeaseCandidate | 1.39 | No stable version yet |
| `admissionregistration.k8s.io/v1beta1` | MutatingAdmissionPolicy, MutatingAdmissionPolicyBinding | 1.40 | `v1` |
| `certificates.k8s.io/v1beta1` | ClusterTrustBundle, PodCertificateRequest | 1.40 | `v1` |
| `storagemigration.k8s.io/v1beta1` | StorageVersionMigration | 1.40 | `v1` |

> [!warning] The first line is missing from the migration guide
> The Deprecated API Migration Guide ends with v1.32. The source and the published discovery data of v1.38.0 agree that `resource.k8s.io/v1beta1` is gone. If `--runtime-config` still enables it, the API server starts anyway and simply does not serve it (derived from `deleted_kinds.go`). The first sign is then a device driver that gets 404 answers. The same file reads an environment variable, `KUBE_APISERVER_SERVE_REMOVED_APIS_FOR_ONE_RELEASE`. Set to `true` on the API server, it keeps a version served whose removal release equals the running (emulated) minor version, so in v1.38 it covers `resource.k8s.io/v1beta1`, which must still be enabled in `--runtime-config`. It does nothing for versions removed in earlier releases, and the source calls it a short-term escape hatch. This is derived from the source; the documentation does not describe it, so test it before you rely on it.

### Find the use before the upgrade

No single source sees everything. Use all of them.

| Source | Shows | Does not show |
|---|---|---|
| `Warning` header, printed by `kubectl` | Your own calls, at once | Anybody else's |
| Metric `apiserver_requested_deprecated_apis` (stable) | Which deprecated resource was called, and `removed_release` | Who called. Calls before the last restart of that API server |
| Audit events with `k8s.io/deprecated: "true"` | **Who**: user, user agent, source address, object | Anything, if audit logging is off or the policy skips the request |
| `metadata.managedFields[].apiVersion` | Which manager last wrote an object with which version | Readers |
| Searching manifests, charts, `helm get manifest` | What will be sent in future | Compiled controllers |

The metric is a gauge that is set to 1 and lives in the memory of one API server. So query **every** instance, and do it after some weeks of uptime. This query from the deprecation policy adds verbs and codes:

```promql
apiserver_requested_deprecated_apis{removed_release="1.39"} * on(group,version,resource,subresource) group_right() apiserver_request_total
```

An API server does not warn about what only a *later* version deprecates. For that, run your manifests against a test cluster of the target version, for example with `kubectl apply --dry-run=server`.

**Documented:** you can rehearse a removal. Start an API server of a test cluster with `--runtime-config=resource.k8s.io/v1beta2=false` and see who complains.

### Migrate

1. Change manifests and charts. The plugin `kubectl convert` rewrites a file. It has to be installed separately, and **documented**: it may choose defaults that are not ideal, so read the result.
2. Update controllers and drivers to a release that uses the new version.
3. Compare behaviour, not only fields. A new version may have other defaults. The migration guide lists them for past removals.
4. Update Helm releases **before** the upgrade. Helm keeps the last rendered manifest in the cluster. If that names a version which no longer exists, the next `helm upgrade` cannot work with it, and the stored release has to be edited (Helm documentation, "Deprecated Kubernetes APIs"). Do not roll such a release back afterwards ([[02 - Helm]]).

## Storage versions and migration

Every resource is written in one version, its storage version. When a release changes it, old objects are not touched. They stay in the old form until somebody writes them, which can take years.

For **built-in types** this is mostly harmless. The deprecation policy says that the API server must remain able to decode every version that was ever stored. The page "Upgrade A Cluster" still lists rewriting as a task after the upgrade, because it warns that old forms may "eventually" become unreadable. Following it costs little.

There are cases in which you **must** migrate:

| Case | Why |
|---|---|
| You want to remove an old version from a CRD (CustomResourceDefinition) | Objects stored in it would become unreadable. The API server refuses while the version is in `status.storedVersions` |
| You rotate an encryption key, or start encrypting | Old objects keep the old key ([[08 - Secrets Management and Encryption at Rest]]) |
| You used storage compression (alpha in v1.38) and want to go back to v1.37 | v1.37 cannot read compressed values. One is enough to break every list of that resource |

The tool is a `StorageVersionMigration`. API and controller are stable and on by default since v1.37:

```yaml
apiVersion: storagemigration.k8s.io/v1
kind: StorageVersionMigration
metadata:
  name: widgets-to-v2
spec:
  resource:
    group: example.com
    resource: widgets
```

The controller rewrites each object without changing it. Wait for the condition `Succeeded`. A finished object is not run again, so the next migration needs a new name. How it works is in [[03 - Storage, Resource Versions and the Watch Cache]].

Two rules for upgrades:

- **Never migrate while API servers have different versions.** Rule of thumb: they may have different storage versions, and then the result depends on which server handled each write. Wait until the last one is upgraded and healthy.
- **Migrate after you have decided to stay.** A rewrite moves every object to the new form at once, including those that nobody would have touched.

A fix worth knowing: before v1.38.0, a *failed* migration of a custom resource could still remove the old version from `status.storedVersions`. If you ran migrations on an older version, look at their conditions, and do not trust `storedVersions` alone before you delete a CRD version.

## Add-ons and CRDs

kubeadm upgrades two add-ons. The rest is yours: network plugin, storage drivers, ingress or gateway controller, metrics-server, cert-manager, policy engine, autoscaler, monitoring, GitOps tool, operators.

**Upgrade them first, on the old Kubernetes version**, if a release supports both the old and the new one. Then only one thing changes at a time. An add-on that supports only the new version has to wait. Make a table with one line each: installed version, supported Kubernetes range, target version, CRD changes.

> [!warning] Many projects did not list v1.38 yet on 2026-12-28
> Among the projects described elsewhere in this series, these had no release that names Kubernetes 1.38: Calico, Cilium, Istio, Linkerd, Karpenter, KEDA, Kyverno, Rook, Longhorn, Velero, Kueue and containerd's support table. The versions are in their own files. This does not mean that they fail. It means that nobody promises that they work. The usual answer is to wait for the first patches of a minor version. The support window of the previous version leaves room for that.

**CRDs** need their own step:

1. Helm installs files from a chart's `crds/` directory once, and `helm upgrade` never upgrades them (**documented** by Helm). One exception is derived from the source of Helm v4.3.3 and not documented: `helm install` of another release can change an existing CRD, because it uses server-side apply by default ([[02 - Helm]]). Check how your chart handles it.
2. Update the CRD before the controller that needs the new fields. Unknown fields are otherwise pruned silently.
3. A new CRD version starts as served but not stored. Change the storage version in a later release, then migrate, then drop the old one. This is the same slow pattern that Kubernetes uses for itself, for the same reason: you can go back at every step.
4. If the CRD has a conversion webhook, it is needed for reads of all versions other than the stored one. If its pods are down during your upgrade, those requests fail, and so may garbage collection and namespace deletion.

Details are in [[01 - Custom Resources and CRDs]] and [[08 - Operators - Patterns, Pitfalls and Lifecycle]].

**Webhooks deserve a special look before each control plane upgrade.** A webhook with `failurePolicy: Fail`, whose pods are being drained, can reject the very pods that should replace them. Run several replicas, spread them, and exclude its own namespace and `kube-system`.

## Moving to v1.38: what to check

Collected from the changelog, the release blog and a comparison of the feature lists of v1.37.0 and v1.38.0. Each entry was checked in the source or the changelog.

### Things that stop a component

| Check | Why | Where to look |
|---|---|---|
| **Removed feature gates.** Any mention, even `=true`, stops the component with `unrecognized feature gate: NAME` | 30 gates left the code | `extraArgs` in `kubeadm-config`, `featureGates` in the kubelet and kube-proxy ConfigMaps, `/var/lib/kubelet`, unit files, node images |
| **Newly locked gates set to `false`** give `cannot set feature gate …, feature is locked to true` | 16 gates | The same places |
| **Subordinate ID range of the `kubelet` user.** The kubelet refuses to start if the range in `/etc/subuid` or `/etc/subgid` ends at or beyond 4294967295 | Fix in user namespaces | Nodes that run pods with `hostUsers: false` and a custom range |
| A pod that an older kubelet gave the last ID range. The new kubelet fails with `… is out of range` | The same fix | Drain before the kubelet upgrade |
| cgroup v1 nodes. The kubelet does not start unless `failCgroupV1: false` | Default since v1.35. Matters if your nodes come from 1.34 or have the override | Nodes with old operating systems |

**The 30 removed gates:** `AggregatedDiscoveryRemoveBetaType`, `AllowOverwriteTerminationGracePeriodSeconds`, `CRDValidationRatcheting`, `CustomResourceFieldSelectors`, `DisableAllocatorDualWrite`, `DynamicResourceAllocation`, `ExecProbeTimeout`, `InPlacePodVerticalScaling`, `JobManagedBy`, `KubeletTracing`, `MatchLabelKeysInPodAffinity`, `MultiCIDRServiceAllocator`, `NFTablesProxyMode`, `NodeSwap`, `PodGroupPreemptionPolicy`, `PodSchedulingReadiness`, `PreferSameTrafficDistribution`, `RecoverVolumeExpansionFailure`, `RecursiveReadOnlyMounts`, `RelaxedEnvironmentVariableValidation`, `SeparateTaintEvictionController`, `ServiceAccountTokenJTI`, `ServiceAccountTokenNodeBinding`, `ServiceAccountTokenNodeBindingValidation`, `ServiceAccountTokenPodNodeInfo`, `SupplementalGroupsPolicy`, `SystemdWatchdog`, `WinDSR`, `WinOverlay`, `WindowsHostNetwork`.

**The 16 newly locked gates:** `AuthorizePodWebsocketUpgradeCreatePermission`, `DRADeviceBindingConditions`, `DRADeviceTaintRules`, `DRADeviceTaints`, `DRAPartitionableDevices`, `ExtendWebSocketsToKubelet`, `HPAGeneration`, `InPlacePodLevelResourcesVerticalScaling`, `PodCertificateRequest`, `PodLevelResources`, `PodLevelResourcesFixDefaulting`, `PodLevelResourcesFixKubeletQOSClass`, `PortForwardWebsockets`, `StrictIPCIDRValidation`, `TranslateStreamCloseWebsocketRequests`, `WatchList`.

### Things that change or break for users

| Change | Who is affected | What to do |
|---|---|---|
| `resource.k8s.io/v1beta1` is no longer served | Early users of Dynamic Resource Allocation (DRA) | Move drivers and manifests to `v1` |
| `metrics.k8s.io/v1alpha1` and `apidiscovery.k8s.io/v2beta1` are removed | Old clients and Go code | Use `metrics.k8s.io/v1` or `v1beta1`, and `apidiscovery.k8s.io/v2` |
| Strict checking of IP addresses and CIDRs can no longer be turned off. Leading zeros and `::ffff:` addresses are rejected in new or changed values | Clusters that turned the gate off; templates with such values | Search manifests, look for the API warning "will be considered invalid in a future Kubernetes release" |
| The kubelet applies declarative validation to static pod manifests | Your own static pods that the API server rejected as mirror pods | Look for static pods without a mirror pod |
| Env files (`fileKeyRef`): a `#` directly after a closing single quote is rejected | Containers with such files may not start | Add a space, or move the text into the quotes |
| Swap on nodes with `LimitedSwap`: for pods with pod-level resources, the limit follows the pod-level memory values. Request equal to limit means no swap | Workloads that use both | Review the requests |
| `kubectl` ignores `KUBECTL_REMOTE_COMMAND_WEBSOCKETS` and `KUBECTL_PORT_FORWARD_WEBSOCKETS` | Scripts | Delete the variables |
| kuberc API `v1` has no `name` in the credential plugin allowlist | Users with a kuberc file | Use `command` |
| Metrics: `apiserver_admission_webhook_rejection_count` and `…_fail_open_count` are deprecated in favour of `…_total`; the scheduler's alpha metrics `scheduler_queued_entities` and `scheduler_queue_incoming_entities_total` renamed the label `type` to `entity` | Dashboards and alerts | Change the queries |
| Windows: memory working set metrics now report committed memory | Alerts and memory-based autoscaling on Windows | Expect higher values |

**23 gates that were off in v1.37 are now on by default.** Most add an optional field or an internal optimisation. These change something without your action: `ConsistentGetFromCache`, `WatchCacheStallResume` and `WatchFromStorageWithoutPrevKV` (how the API server reads and watches), `OpenAPIV2LazyBuild`, `CRIListStreaming` (kubelet and runtime), `SchedulerPreQueueingHints`, and `InPlacePodVerticalScalingSchedulerPreemption` (the scheduler may preempt pods to make room for a resize). If you see a regression in one of these areas, the gate is your first experiment.

### Things to schedule

| Topic | State in v1.38 | Next step of the project |
|---|---|---|
| kube-proxy `ipvs` mode | Deprecated, still works | Off by default in 1.40, removed in 1.43 (Virtual IPs page) |
| Empty kube-proxy `mode` | `iptables` | `nftables` in 1.40 |
| Runtimes without the CRI call `RuntimeConfig` (containerd 1.x) | The kubelet falls back to `cgroupDriver`, kubeadm warns | The fallback is planned to go. The kubelet's metric names 1.39.0 |
| `Service.spec.externalIPs` | Deprecated since 1.36 | See [[04 - Services and EndpointSlices]] |

> [!info] An announced breaking change that did not happen
> The "v1.38 Sneak Peek" blog post (2026-11-23) said that the v1.38 kubelet would reject `cgroupDriver` in its configuration unless the gate `LegacyCgroupDriverFallback` is on. The v1.38.0 source has no such gate, and the fallback is still there. The post itself warned that plans may change. Read the release notes of the version that you install, not the preview.

## Testing before and after

**Before**, on a test cluster with the same add-ons, configuration and API server flags:

1. Run the full upgrade, with the same commands and patches.
2. Restart everything once. Some faults only show when a component reads its files again.
3. Apply all your manifests with `--dry-run=server`.
4. Let your applications run through a drain.
5. Try the way back at least once.

**After each control plane node:**

| Question | How to see it |
|---|---|
| Is the API server of *this* node ready? | `/readyz?verbose` on its own address, not through the load balancer |
| Do the new containers stay up? | Restart counts and the `Ready` condition of the four static pods |
| Is every etcd member healthy, with the same version? | `etcdctl endpoint status` and `endpoint health` with all endpoints |
| Can the new controllers work? | Their logs, and later which instance holds the Leases `kube-controller-manager` and `kube-scheduler` |
| Do webhooks answer? | The latency and rejection metrics of admission webhooks |

**After the cluster:** all nodes `Ready` with the new version; a new Deployment starts, gets DNS answers, reaches a Service and mounts a new volume; an autoscaler reacts; logs and metrics arrive; error rate and latency of the API server are like before. Then watch for a full day. Garbage collection, certificate rotation and nightly jobs need time to show a fault.

The metric `kubernetes_feature_enabled` (beta) shows the state of every gate in a component. Save it before and after the upgrade, and compare. That is the real list of what changed for you.

## Rollback limits

| You want to undo | Possible? | How |
|---|---|---|
| A failed component on one node | Yes | kubeadm does it, or move the backup manifest back |
| The control plane of one node, while others are old | Yes | This is still a legal mixed state |
| A kubelet | Yes, with a drain | Install the old package. The kubelet must not be newer than the API server, so kubelets go back **first** |
| The behaviour of v1.38 but not its binary | Yes, for the control plane | `--emulated-version=1.37` |
| The whole control plane to v1.37 | Not a documented kubeadm procedure | See below |
| etcd by one minor version | Emergency path | [[02 - etcd for Kubernetes - Data, Sizing and Operations]] |
| Everything, including data | Yes, and you lose all writes since the snapshot | Restore etcd, with the old binaries ([[07 - Backup, Restore and Disaster Recovery]]) |

**A control plane downgrade.** kubeadm's version rules accept a target one minor version below the cluster, when you use the kubeadm of that version. The upgrade documentation describes no such procedure. If you consider it, these conditions must hold:

1. No kubelet and no kube-proxy is newer than v1.37 any more.
2. The minimum compatibility version was never raised to 1.38.
3. Nothing uses what only v1.38 knows: new fields, new gates, new flags, configuration fields such as `staticOrder` for manifest-based webhooks, compressed storage.
4. etcd can stay. kubeadm skips an etcd that is newer than its own default. From v1.38 to v1.37 both are etcd 3.7.

The third point is the hard one. An older server does not know newer fields, so they are lost when it rewrites an object, and a workload may silently change its behaviour. *Rule of thumb*: within the first hour, going back can be sensible. After a week of normal use, repair forward.

## Worked examples

> [!info] These examples are illustrative
> They are derived from the policy pages and the v1.38.0 source. Nothing was run. Times are assumptions for the arithmetic.

### Example 1: one upgrade per year

A cluster runs v1.35 everywhere on 2026-12-28. Support ends on 2027-02-28, so 62 days are left. The goal is v1.38.

| Step | API server | Oldest kubelet | Skew | Allowed (≤ 3) |
|---|---|---|---|---|
| Start | 1.35 | 1.35 | 0 | yes |
| Control plane to 1.36 | 1.36 | 1.35 | 1 | yes |
| Control plane to 1.37 | 1.37 | 1.35 | 2 | yes |
| Control plane to 1.38 | 1.38 | 1.35 | 3 | yes, at the limit |
| Workers to 1.38 | 1.38 | 1.38 | 0 | yes |

Three control plane upgrades, one round of drains. Two warnings:

- After the third step, v1.39 is impossible until the workers have moved. A cluster that stays at the limit has lost its freedom.
- The removed gates of three releases come together. Check the notes of 1.36, 1.37 and 1.38.

A third point concerns etcd. kubeadm v1.36.8 installs etcd 3.6.8, and v1.37 moves to 3.7.0. etcd's own guide asks for 3.6.11 or later before the step to 3.7, and kubeadm does not check this.

> [!question] Verify against current documentation
> Whether the step from 3.6.8 to 3.7.0 is safe in a multi-member kubeadm cluster is not stated by the Kubernetes documentation. Before you go from v1.36 to v1.37, look for a newer v1.36 patch, or for guidance in the release notes, and rehearse it with a snapshot at hand.

### Example 2: a removed gate in the scheduler

`kubeadm-config` contains `feature-gates: PodSchedulingReadiness=true` for the scheduler, a leftover from v1.27. You run `apply` on `cp-1`.

1. kubeadm renders the new manifest with the old argument. It does not check control plane gates.
2. The etcd, API server and controller manager steps succeed.
3. The scheduler container starts, prints `unrecognized feature gate: PodSchedulingReadiness`, and exits.
4. The kubelet replaces the mirror pod, so the hash is different. The first wait ends.
5. The container is in backoff after a failure. The kubelet computes the pod phase: nothing runs, one container has stopped, and it will be restarted. That is `Running`. The second wait ends.
6. kubeadm prints `Component "kube-scheduler" upgraded successfully!`

Pods are still scheduled, by the old schedulers on `cp-2` and `cp-3`. After `cp-3`, no scheduler works, and every new pod stays `Pending`. The cause is two nodes in the past.

If the same mistake is in the **API server** arguments, the result is different. The kubelet of `cp-1` reports through the local API server, which is down. The mirror pod cannot be replaced, kubeadm never sees a new hash, and after 5 minutes it restores the old manifest.

### Example 3: a removed gate in the kubelet configuration

The ConfigMap `kubelet-config` contains `featureGates: {NodeSwap: true}`. The control plane upgrade succeeds, because the running kubelets are 1.37 and know the gate. On the first worker, `kubeadm upgrade node` writes the same gate into `config.yaml`. The new kubelet reads it and exits. The node becomes `NotReady`.

One node is lost, and the drain has already emptied it, so no user notices. This is the value of a canary. The repair: remove the gate from the ConfigMap, run `kubeadm upgrade node phase kubelet-config` on the node, restart the kubelet.

### Example 4: how long do the workers take?

40 workers. For one node: drain 4 minutes, packages and restart 1 minute, ready and settled 1 minute. That is 6 minutes.

| Nodes at a time | Rounds | Time | Capacity missing |
|---|---|---|---|
| 1 | 40 | 240 min | 2.5% |
| 2 | 20 | 120 min | 5% |
| 4 | 10 | 60 min | 10% |

An application with 3 replicas and `maxUnavailable: 1` allows one eviction at a time. If its three pods are on three of the four nodes in the same round, the drains wait for each other. With a replacement that needs 5 minutes until it is ready, this round takes at least 10 minutes longer than planned. The slowest application sets the pace, not the number of nodes. Keep parallel drains within one zone if your replicas are spread over zones.

## Good practice

- **Upgrade regularly in small steps.** **Documented:** the project recommends the latest patch and a supported minor version. *Rule of thumb*: one minor version behind the newest, after its first two or three patches, is a good balance for most clusters. To test it, count how many of your add-ons support the newest version on that day.
- **Change one thing at a time.** Add-ons, control plane, runtime, kubelet, operating system, feature gates. *Rule of thumb*, because every fault then has one suspect.
- **Do the control plane nodes strictly one after another**, and look at the health endpoints in between. **Documented** for the order. The look is necessary because kubeadm does not do it.
- **Own a list of every gate, flag and `--runtime-config` entry** with a reason. Compare it with the removed gates before each upgrade.
- **Take the snapshot immediately before the start**, and stop deployments during the control plane part. The fewer writes happen, the less a restore would lose.
- **Keep one canary node** and let it run for a day.
- **Alert on `apiserver_requested_deprecated_apis`** all year, not only before the upgrade.
- **Do not use `--force` to get rid of a message.** It also turns off the confirmation. Each of the skippable errors is a violation of a documented rule.
- **Clean `/etc/kubernetes/tmp`** once you are sure. The etcd copies contain all your Secrets.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `unrecognized feature gate: NAME`, the component restarts in a loop | A removed gate in its configuration | Remove it from the manifest **and** from `kubeadm-config`, or from `kubelet-config` |
| `Specified version to upgrade to "…" is too high; kubeadm can upgrade only 1 minor version at a time` | A skipped minor version | Go through the version in between |
| `There are kubelets in this cluster that are too old …` | Nodes at the skew limit | Upgrade the workers first |
| `Job "upgrade-health-check-…" … did not complete in 1m0s` | The cluster cannot run a pod: policy, capacity, image, network | Repair that first. It is a real fault |
| `CoreDNS cannot migrate the following plugins` | A plugin in the Corefile that the migration does not know | Check it by hand against the new CoreDNS, then ignore this one check |
| `etcd cluster is not healthy` | No majority, or an active alarm such as NOSPACE. etcd reports an alarm on every member, so all of them count as unhealthy | Repair etcd before anything else |
| `static Pod hash for component … did not change after 5m0s` | The kubelet did not replace the pod, or cannot reach its API server | Kubelet journal, then the container's log |
| Add-ons are still old after `cp-3` | One API server has another image, or the phase was skipped | Compare the images, run `kubeadm upgrade node phase addon all` on a control plane node |
| Settings are gone after the upgrade | Only the manifest was edited, or `--patches` was missing | Put them into the right place and render again |
| Pods stay `Pending` although nodes have room | No working scheduler | Example 2 |
| `no matches for kind … in version …` | The API version is not served any more | Migrate the manifest |
| A drain does not end | A budget without room, or a replacement that does not become ready | [[10 - Disruptions, Eviction and Graceful Shutdown]] |
| After the upgrade, a node is `NotReady` | The kubelet does not start, or the network plugin does not support the version | Kubelet journal first, then the plugin's pods |

## Debugging

Useful read-only commands:

```bash
kubectl version
kubectl get nodes -o wide
kubectl -n kube-system get pods -l tier=control-plane -o wide
kubectl get --raw /version
kubectl get --raw /metrics | grep apiserver_requested_deprecated_apis
kubectl -n kube-system get configmap kubeadm-config -o yaml
kubectl -n kube-system get configmap kubelet-config -o yaml
kubectl get poddisruptionbudgets -A
kubectl get volumeattachments
kubectl get storageversionmigrations
```

Two traps: through a load balancer, `/version` and `/metrics` show **one** API server, chosen by chance. And `kubectl version` prints a warning if client and server are more than one minor version apart, which is a quick test of the client side.

If the API is down, work on the machine: `crictl ps -a`, `crictl logs`, `journalctl -u kubelet`, and the files in `/etc/kubernetes/manifests` and `/etc/kubernetes/tmp`. The method is in [[06 - Troubleshooting Clusters and Nodes]].

**Is it the binary or the behaviour?** Put one gate back (if it is not locked), or set the emulation version. If the fault disappears, it is a feature. If it stays, it is the binary, the configuration, or a coincidence.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Which kubelets are allowed before the API server moves | Version Skew Policy: the skew rule allows three minor versions. Its section on the upgrade order lists only 1.37 and 1.36 as prerequisites, "within 2 minor versions" | kubeadm accepts 1.35 (`MaximumAllowedMinorVersionKubeletSkew = 3`) | The page contradicts itself. The rule and KEP-3935 say three |
| Node health before `apply` | "All nodes are in the `Ready` state" (Upgrading kubeadm clusters) | Only control plane nodes are checked (`phases/upgrade/health.go`) | Look at the workers yourself |
| Container restarts | "All containers are restarted after upgrade, because the container spec hash value is changed" (same page) | The kubelet's hash covers only name and image (`pkg/kubelet/container/helpers.go`) | A kubelet restart alone does not give you new containers. The drain does |
| Swap | "Swap must be disabled" (same page) | The upgrade checks do not look at swap, and swap support is stable | Follow your swap design, not this line |
| Success message | `SUCCESS! Your cluster was upgraded to …` (same page) | `SUCCESS! A control plane node of your cluster was upgraded to …` | Scripts that search for the old text fail |
| Removed APIs | The Deprecated API Migration Guide ends at v1.32 | `resource.k8s.io/v1beta1` is not served in v1.38 (`api/discovery`, lifecycle data) | Use the table in this file or the source |
| Removed gates | The Feature Gates page still lists most of the 30, for example `NodeSwap` and `InPlacePodVerticalScaling`, as existing | They are unknown and stop the component | Trust the feature list of your version |
| Locked gates set to `false` | The v1.38 changelog says for `DRADeviceTaints` and `DRADeviceTaintRules` that such entries "will be ignored" | `cannot set feature gate … feature is locked to true` (`featuregate/feature_gate.go`) | Remove the entries before the upgrade |
| Skew and emulation | The skew policy does not mention emulation. KEP-4330 defines skew by the emulation version | No component checks it | Obey the stricter of the two |

> [!warning] Two of these lines can cost you an outage
> A removed gate, or a locked one set to `false`, stops the API server, the scheduler, the controller manager or every kubelet. Do not rely on the Feature Gates page or on the word "ignored".

## Checklist

Before:

- [ ] I have read the changelog of every minor version that I pass through.
- [ ] No removed gate and no `false` for a locked gate is left in any configuration, node image or unit file.
- [ ] No deprecated API with a removal in the target version was called in the last weeks, on any API server.
- [ ] Every add-on supports the target version, or I have accepted the risk in writing.
- [ ] `kubeadm-config` matches the running flags, and patches are on every node.
- [ ] No kubelet is more than 3 minor versions behind the **target**.
- [ ] All etcd members are healthy, a snapshot is stored elsewhere, and a restore has been tested.
- [ ] No PDB blocks a drain, and there is capacity for one node less.

During:

- [ ] After each control plane node, I checked readiness, restart counts and etcd before I continued.
- [ ] kubeadm's own add-ons, CoreDNS and kube-proxy, were upgraded by the `addon` phase on the last control plane node. Every other add-on was upgraded separately, before the cluster upgrade where its release supports both versions.
- [ ] The first worker ran for a day before the others followed.

After:

- [ ] All versions are equal, and kubectl has been upgraded too.
- [ ] A test workload covers scheduling, DNS, Services and storage.
- [ ] Storage migrations ran where they are needed, and only after the decision to stay.
- [ ] Old backups on the nodes are deleted, and the list of gates is up to date.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Watch the mixed state.** Goal: see the skew table in reality. Upgrade a cluster with three control plane nodes, and after every command write down the version of each component. Observe when CoreDNS and kube-proxy change.
2. **Hide a fault.** Goal: understand what kubeadm checks. Put a removed gate into the scheduler's arguments and upgrade one node. Observe the message of kubeadm, the phase and the readiness of the pod, and who holds the scheduler's Lease.
3. **Separate binary and behaviour.** Goal: use emulation. Choose a gate that turned on in v1.38. Observe its value in `kubernetes_feature_enabled` with and without `--emulated-version=1.37`.
4. **Catch an old client.** Goal: find the caller of a deprecated API. Read Endpoints with some tool, and find it again in the metric and in the audit log. Observe what each source tells you and what it does not.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Version Skew Policy: `/releases/version-skew-policy/`
- Patch Releases: `/releases/patch-releases/`, with `data/releases/schedule.yaml` of the GitHub repository `kubernetes/website`
- Kubernetes Release Cycle: `/releases/release/`
- Upgrade A Cluster: `/docs/tasks/administer-cluster/cluster-upgrade/`
- Upgrading kubeadm clusters: `/docs/tasks/administer-cluster/kubeadm/kubeadm-upgrade/`
- Upgrading Linux nodes: `/docs/tasks/administer-cluster/kubeadm/upgrading-linux-nodes/`
- Reconfiguring a kubeadm cluster: `/docs/tasks/administer-cluster/kubeadm/kubeadm-reconfigure/`
- Creating a cluster with kubeadm (version skew policy): `/docs/setup/production-environment/tools/kubeadm/create-cluster-kubeadm/`
- Kubernetes Deprecation Policy: `/docs/reference/deprecation-policy/`
- Deprecated API Migration Guide: `/docs/reference/using-api/deprecation-guide/`
- Feature Gates: `/docs/reference/command-line-tools-reference/feature-gates/`
- Compatibility Version For Kubernetes Control Plane Components: `/docs/concepts/cluster-administration/compatibility-version/`
- kube-apiserver reference: `/docs/reference/command-line-tools-reference/kube-apiserver/`
- Mixed Version Proxy: `/docs/concepts/architecture/mixed-version-proxy/`
- Storage Versions: `/docs/concepts/overview/working-with-objects/storage-version/`
- Migrate Kubernetes Objects Using Storage Version Migration: `/docs/tasks/manage-kubernetes-objects/storage-version-migration/`
- Compress stored data (rollback section): `/docs/tasks/administer-cluster/compress-data/`
- Virtual IPs and Service Proxies: `/docs/reference/networking/virtual-ips/`
- About cgroup v2: `/docs/concepts/architecture/cgroups/`
- Device Plugins: `/docs/concepts/extend-kubernetes/compute-storage-net/device-plugins/`
- Kubernetes v1.38 release announcement (blog) and Kubernetes v1.38 Sneak Peek (blog, 2026-11-23): `/blog/2026/11/23/kubernetes-v1-38-sneak-peek/`

KEPs, the GitHub repository `kubernetes/enhancements`:

- KEP-1498 Kubernetes Yearly Support Period, KEP-2572 Release Cadence, KEP-3935 (oldest supported node with newest control plane), KEP-4020 Unknown Version Interoperability Proxy, KEP-4330 Compatibility Versions, KEP-5241 (requirements for beta feature gates), KEP-4033 Discover cgroup driver from CRI, the KEP process and the KEP template

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `CHANGELOG/CHANGELOG-1.38.md`
- `cmd/kubeadm/app/cmd/upgrade/` (`apply.go`, `node.go`, `plan.go`, `diff.go`) and `cmd/kubeadm/app/cmd/phases/upgrade/`
- `cmd/kubeadm/app/phases/upgrade/` (`policy.go`, `health.go`, `staticpods.go`, `postupgrade.go`), `cmd/kubeadm/app/util/apiclient/wait.go`, `cmd/kubeadm/app/util/etcd/etcd.go`, `cmd/kubeadm/app/constants/constants.go` (also at tags v1.37.4 and v1.36.8)
- `cmd/kubeadm/app/phases/addons/dns/dns.go`, `cmd/kubeadm/app/phases/addons/proxy/proxy.go`, `cmd/kubeadm/app/componentconfigs/`
- `staging/src/k8s.io/component-base/compatibility/`, `staging/src/k8s.io/component-base/featuregate/feature_gate.go`, `staging/src/k8s.io/apiserver/pkg/util/compatibility/version.go`
- `staging/src/k8s.io/apiserver/pkg/server/deleted_kinds.go`, `staging/src/k8s.io/apiserver/pkg/server/storage/resource_encoding_config.go`, `staging/src/k8s.io/apiserver/pkg/endpoints/deprecation/deprecation.go`, `staging/src/k8s.io/apiserver/pkg/endpoints/metrics/metrics.go`
- `staging/src/k8s.io/api/*/*/zz_generated.prerelease-lifecycle.go`, `api/discovery/`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (compared with the same file at tag v1.37.0)
- `pkg/kubelet/kubelet_pods.go` (pod phase), `pkg/kubelet/container/helpers.go`, `cmd/kubelet/app/server.go`, `cmd/kube-proxy/app/server_linux.go`

Other projects:

- etcd documentation v3.7, "Upgrade etcd from v3.6 to v3.7": `/docs/v3.7/upgrades/upgrade_3_7/`
- Helm documentation (read 2026-12-28), "Deprecated Kubernetes APIs" and "Custom Resource Definitions": the GitHub repository `helm/helm-www`, `docs/topics/kubernetes_apis.md` and `docs/chart_best_practices/custom_resource_definitions.md`

## Self-check questions

1. Your API servers run 1.38, 1.38 and 1.37. A colleague wants to use the waiting time and upgrade a worker's kubelet to 1.38. Is that allowed? Why may the kubelet on an upgraded control plane node go ahead?
2. `kubeadm upgrade apply` reports that the scheduler was upgraded successfully. Which two facts did it verify, and which did it not?
3. Why does kubeadm upgrade CoreDNS and kube-proxy only on the last control plane node?
4. A gate was removed in v1.38. Does `--emulated-version=1.37` help?
5. What does the default minimum compatibility version protect, and what do you give up when you raise it?
6. An API version is removed. What happens to the objects stored in it, and what breaks?
7. The metric for deprecated APIs is empty on Monday morning. Name two reasons why that may prove nothing.
8. Why must kubelets be downgraded before the API servers, although they were upgraded after them?

> [!success]- Answers
> 1. No. The worker uses the shared endpoint and can reach the 1.37 API server, and a kubelet must not be newer than any API server that it talks to. On a kubeadm control plane node, the kubelet uses only the local API server, which is already 1.38.
> 2. That the mirror pod has a new configuration hash, and that all scheduler pods have the phase `Running`. It did not check that the container is ready or stays up. A crash loop also has the phase `Running`.
> 3. kube-proxy must not be newer than any API server that it can reach, and it reaches all of them through the shared endpoint. kubeadm therefore waits until all API servers have the same new image.
> 4. No. Emulation chooses between entries that are still in the code. A removed gate is unknown at every emulation version, and the component stops.
> 5. It keeps stored data and enabled features readable for control plane components of the previous version. Raising it turns on features with compatibility effects, and a rollback is no longer supported.
> 6. The objects stay, and they can be read through the remaining versions. Clients and manifests that name the old version fail.
> 7. The gauge is in memory, so a restart at the weekend cleared it. And you may have asked only one of several API servers. A client that runs monthly is a third reason.
> 8. The rule is that no kubelet may be newer than the API server. On the way up, the API server therefore goes first. On the way down, it has to go last.

**Next:** [[07 - Backup, Restore and Disaster Recovery]]
