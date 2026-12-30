#kubernetes #workloads #storage

# StatefulSets

> [!abstract] What you will learn
> - What "stable identity" means: a fixed name, a fixed DNS name and a fixed volume for each replica.
> - How the headless Service, the pod name and the claim name fit together.
> - In which order pods are created, removed and updated, and what makes that order stop.
> - The three update strategies (`RollingUpdate`, `OnDelete` and the new `Recreate`), with `partition` and `maxUnavailable` worked through.
> - What happens to the volumes when you scale down or delete, and how the retention policy changes it.
> - Why a StatefulSet pod stays `Terminating` when its node dies, and why force deletion can destroy data.
> - Which fields you can never change, and what to do instead.
> - What a StatefulSet does not do: replication, failover, backup.

## Summary

A **StatefulSet** runs a fixed number of pods in which each pod is somebody. Replica 1 is always called `db-1`, always has the DNS name of `db-1`, and always gets the volume of `db-1`, on whichever node it runs. In a Deployment the replicas are interchangeable and get random names ([[04 - ReplicaSets and Deployments]]).

You need this when the replicas hold different data or play different roles: database members, message brokers, consensus systems. Their peers have to find a particular member again after it restarts, and it has to come back with its own disk.

Four facts explain most of the behaviour in this file:

- **The name is the identity.** The controller finds pods and claims by names built from the StatefulSet's name and a number. An existing claim with the right name is reused, whatever is on it.
- **By default, order is strict.** Pods are created from the lowest number up, each waiting for all earlier ones to be ready. They are removed and updated from the highest number down. One unhealthy pod stops everything.
- **Data is kept by default.** Neither scaling down nor deleting the StatefulSet deletes the claims.
- **Safety wins over availability.** The controller never creates a second `db-1` while a Pod object `db-1` exists. When a node dies, that object can stay for as long as nobody acts, and so can the outage of that replica.

A StatefulSet manages identity, not data. It does not copy data between replicas, elect a leader, or take backups. The application or an operator does that. See [[06 - Running Stateful Workloads]].

This file describes Kubernetes v1.38.0.

## When you need one

| Question | If yes |
|---|---|
| Does each replica need its own persistent volume? | StatefulSet |
| Must peers or clients address one particular replica? | StatefulSet |
| Must replicas start or stop in order? | StatefulSet |
| None of these? | Deployment, which rolls out faster and replaces lost pods without waiting for the old ones |

A single replica with one volume is a frequent case in between. A Deployment with a claim can run it, but its default rolling update starts the new pod before the old one has stopped, so two processes can touch the same data. A StatefulSet with `replicas: 1` stops the old pod first.

## A first StatefulSet

The example is a three-member database `db` in the namespace `shop`. It needs two objects.

```yaml
apiVersion: v1
kind: Service
metadata:
  name: db
  namespace: shop
spec:
  clusterIP: None
  publishNotReadyAddresses: true
  selector:
    app: db
  ports:
    - name: sql
      port: 5432
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: db
  namespace: shop
spec:
  serviceName: db
  replicas: 3
  selector:
    matchLabels:
      app: db
  template:
    metadata:
      labels:
        app: db
    spec:
      terminationGracePeriodSeconds: 60
      containers:
        - name: db
          image: registry.example.com/db:3.2.1
          ports:
            - name: sql
              containerPort: 5432
          readinessProbe:
            tcpSocket:
              port: sql
          volumeMounts:
            - name: data
              mountPath: /var/lib/db
  volumeClaimTemplates:
    - metadata:
        name: data
      spec:
        accessModes: ["ReadWriteOncePod"]
        resources:
          requests:
            storage: 20Gi
```

The parts that differ from a Deployment:

| Field | Meaning | Default | Can be changed later? |
|---|---|---|---|
| `serviceName` | The headless Service that gives the pods their DNS names | none | No |
| `volumeClaimTemplates` | One PersistentVolumeClaim (PVC, a request for storage) per entry and per pod | none | No |
| `podManagementPolicy` | `OrderedReady` or `Parallel` | `OrderedReady` | No |
| `selector` | Which pods belong to the set. Must match the template's labels. | required | No |
| `updateStrategy` | How a changed template reaches the pods | `RollingUpdate`, `partition: 0`, `maxUnavailable: 1` | Yes |
| `ordinals.start` | The first number | `0` | Yes |
| `minReadySeconds` | How long a pod must be ready before it counts as available | `0` | Yes |
| `persistentVolumeClaimRetentionPolicy` | What happens to the claims on scale-down and deletion | `Retain` for both | Yes |
| `revisionHistoryLimit` | How many old revisions are kept | `10` | Yes |
| `replicas`, `template` | As in a Deployment | `1`, required | Yes |

A change to one of the four fixed fields is rejected with `field is immutable`. The section on changing fixed fields below shows the way around it.

`ReadWriteOncePod` allows the volume to be used by one pod in the whole cluster. The documentation recommends it for production over `ReadWriteOnce`, which allows several pods on the same node. It works only with volumes of a CSI driver (Container Storage Interface, the plugin standard for storage). See [[02 - Persistent Volumes, Claims and Storage Classes]].

## Stable identity

### The ordinal and the name

Each pod gets an integer, its **ordinal**. With 3 replicas the ordinals are 0, 1 and 2. The pod's name is `<StatefulSet name>-<ordinal>`: `db-0`, `db-1`, `db-2`.

The controller also writes three labels on each pod:

| Label | Example value | Use |
|---|---|---|
| `statefulset.kubernetes.io/pod-name` | `db-1` | Point a Service at exactly one pod |
| `apps.kubernetes.io/pod-index` | `1` | Filter logs and metrics by ordinal, or read the ordinal in the pod through the downward API ([[09 - ConfigMaps, Secrets and the Downward API]]) |
| `controller-revision-hash` | `db-6c9f8b7d54` | Which version of the template the pod was made from |

What is stable is the name. **The pod is not.** A replacement `db-1` is a new Pod object with a new UID, usually a new IP address, and possibly another node. Software that caches the IP address of a peer breaks here.

### The headless Service and DNS

A **headless Service** is one with `clusterIP: None`. It has no virtual address and no load balancing. DNS answers with the addresses of the pods themselves ([[04 - Services and EndpointSlices]]).

The controller sets two fields on every pod it creates: `hostname` to the pod's name, and `subdomain` to `serviceName`. A pod whose `subdomain` matches a headless Service in its namespace gets its own DNS record:

```text
db-1 . db . shop . svc . cluster.local
 |     |     |            |
 pod   |     namespace    cluster domain
       Service (serviceName)
```

- `db-1.db.shop.svc.cluster.local` returns the address of that one pod.
- `db.shop.svc.cluster.local` returns the addresses of all pods behind the Service.

You must create the Service yourself. The controller does not create it and does not complain if it is missing. The pods then run, but their names do not resolve.

**Readiness and peer discovery.** A pod normally has a DNS record only while it is ready. That can lock a cluster: `db-0` waits for its peers before it reports ready, and the peers cannot find `db-0` because it is not ready. `publishNotReadyAddresses: true` on the Service publishes the records regardless of readiness. The API reference names this use, peer discovery for a StatefulSet, as the main purpose of the field.

**New names can take a while.** If somebody asked for `db-2` before it existed, DNS servers and clients remember the negative answer. The documentation mentions 30 seconds of caching in CoreDNS. kubeadm's default Corefile switches CoreDNS's own cache off for the cluster domain, but its answers still carry a TTL (time to live) of 30 seconds, which clients and other resolvers may honour. An application that must find new peers at once should watch the Kubernetes API or retry. See [[07 - Cluster DNS and Service Discovery]].

**Clients need another Service.** With `publishNotReadyAddresses`, the headless Service also hands out pods that cannot serve yet. Give clients their own normal Service with the same selector. To expose one replica, select it by name:

```yaml
apiVersion: v1
kind: Service
metadata:
  name: db-0-direct
  namespace: shop
spec:
  selector:
    statefulset.kubernetes.io/pod-name: db-0
  ports:
    - name: sql
      port: 5432
      targetPort: sql
```

### Stable storage

For each entry in `volumeClaimTemplates`, each pod gets one claim. The name is `<template name>-<StatefulSet name>-<ordinal>`: `data-db-0`, `data-db-1`, `data-db-2`.

The claim is created just before the pod. When the pod is replaced, the new pod refers to the same claim name and so gets the same volume. This link by name has consequences:

- **An existing claim is adopted without inspection.** The controller only checks that a claim with the name exists and is not being deleted. It does not compare size, StorageClass or access mode with the template. You can use this on purpose, to start a member from a restored volume. It can also surprise you: a new StatefulSet with an old name starts on old data.
- **The volume can tie the pod to a zone or a node.** A replacement pod can only run where its volume can be attached. A local volume pins the pod to one node ([[02 - Persistent Volumes, Claims and Storage Classes]]).
- **A template volume with the same name is replaced.** If the pod template also defines a volume `data`, the claim wins.

### Start ordinal

`spec.ordinals.start` moves the first number (stable since v1.31). With `start: 5` and `replicas: 3`, the pods are `db-5`, `db-6` and `db-7`.

The feature was designed for moving a StatefulSet to another namespace or cluster in slices (KEP-3335). The source has ordinals 0 to 4. You scale it down to 3, and a second StatefulSet with `start: 3` and `replicas: 2` takes over 3 and 4. No ordinal exists twice. Moving the volumes and connecting the two halves is your job. The other use is simply counting from 1.

> [!warning] Changing the start moves the window
> Pods with an ordinal outside `start` to `start + replicas - 1` are scaled away. Changing `start` from 0 to 3 with 3 replicas removes `db-0`, `db-1` and `db-2` and creates `db-3`, `db-4` and `db-5` with new, empty volumes (unless those claims exist).

## Creation and scaling order

### OrderedReady, the default

The guarantees, as documented:

- Pods are created one after the other, from the lowest ordinal to the highest.
- Before a pod is created, all pods with lower ordinals must be Running and Ready. With `minReadySeconds`, they must be available, which means ready for that long.
- Pods are terminated from the highest ordinal to the lowest.
- Before a pod is terminated, all pods with higher ordinals must be completely gone.

This suits systems in which `db-0` creates the cluster and the others join it, and in which members must leave one at a time.

On each pass the controller walks the pods and stops at the first problem. This is my simplified view of the code:

```mermaid
flowchart TD
  S["Something changed: sync the StatefulSet"] --> A["Take the next ordinal, lowest first"]
  A --> B{"Pod exists?"}
  B -->|no| C["Create claims, create pod, stop"]
  B -->|"yes, but Failed or Succeeded"| D["Delete it, stop"]
  B -->|"yes, but terminating"| W["Stop and wait"]
  B -->|"yes, but not available"| W
  B -->|"yes, available"| E{"More ordinals?"}
  E -->|yes| A
  E -->|no| F{"Pods outside the range?"}
  F -->|yes| G["Delete the highest one, stop"]
  F -->|no| H["Rolling update step"]
```

Three things follow from this order:

1. **Repair comes first, then scaling down, then updating.** A rolling update makes no progress while any pod is unhealthy.
2. **A broken low ordinal blocks the replacement of higher ones.** If `db-0` cannot become ready and `db-2` is lost, `db-2` is not recreated.
3. **A pod that ended is replaced whatever its exit code.** An evicted pod in the phase `Failed` is deleted and created again under the same name.

### Parallel

With `podManagementPolicy: Parallel`, the controller creates and deletes without waiting for other pods. Identity is unchanged: names, DNS and volumes work the same way. Use it when members can join in any order, or when a cold start with all members down needs several of them at once.

Parallel does not mean that a replacement overlaps with its predecessor. A new `db-1` is still created only when the old Pod object is gone.

The policy also influences rolling updates, but only together with `maxUnavailable` (below). It cannot be changed after creation.

### Scaling

```bash
kubectl -n shop scale statefulset db --replicas=5
```

Scaling up creates `db-3`, then `db-4`. Scaling down removes the highest ordinals. You cannot choose which replica goes.

> [!warning] The application must know about the scale-down
> The controller sends a normal pod deletion. It does not tell the database that a member leaves for good. In many clustered systems you must remove the member in the application first, or the remaining members keep counting it for quorum. Do this by hand or with an operator.

The documentation advises scaling only when the application is completely healthy. With `OrderedReady`, an unhealthy pod among those that stay blocks the scale-down.

If a HorizontalPodAutoscaler manages the number, leave `replicas` out of your manifest, or each apply resets it ([[05 - Autoscaling Pods - HPA, VPA and KEDA]]). Automatic scaling of a stateful system makes sense only if the application handles joining and leaving by itself.

## Updating the pods

When you change `spec.template`, the controller stores it as a new **ControllerRevision**, an object that holds a snapshot of the pod template. The status then names two revisions:

- `status.currentRevision`: the version the set comes from.
- `status.updateRevision`: the version it goes to.

When every replica runs the new version and is ready, `currentRevision` is set to `updateRevision`. A StatefulSet creates no ReplicaSets. It replaces its pods itself: delete the pod, wait until it is gone, create it again under the same name. There is no surge, because two pods cannot share one identity.

Only the template is part of a revision. Changing `replicas`, `updateStrategy` or the retention policy does not restart pods.

| Strategy | What happens on a template change | Stage in v1.38 |
|---|---|---|
| `RollingUpdate` (default) | Pods are replaced from the highest ordinal down, each step waiting for the last | Stable |
| `OnDelete` | Nothing, until you delete a pod. It comes back with the new template. | Stable |
| `Recreate` | All pods are deleted, then all are created with the new template | Beta, on by default (`StatefulSetRecreateStrategy`) |

### RollingUpdate

The highest ordinal goes first because in many systems the first member has a special role, such as the initial leader. This is a convention only. Kubernetes does not know who the leader is.

The controller deletes `db-2`, waits until its replacement is Running and Ready (and available, with `minReadySeconds`), and then continues with `db-1`.

> [!warning] Ready must mean "the cluster is healthy again"
> The readiness probe is the only signal the controller has. If a database reports ready while it is still copying missed data, the update moves on and takes down the next member. A quorum can be lost although only one pod was down at a time. Let the probe, or `minReadySeconds` as a rough margin, cover the time to catch up. Take care that the probe does not also remove a healthy member from Services for no reason ([[02 - Pod Lifecycle, Probes and Termination]]).

A rolling update does not go through the Eviction API, so a PodDisruptionBudget does not limit it. Pods it takes down do count against the budget, which can block a node drain at the same time ([[10 - Disruptions, Eviction and Graceful Shutdown]]).

### partition: canaries and staged updates

With `updateStrategy.rollingUpdate.partition: 2`, only pods with ordinal 2 or higher get the new template. Lower pods stay on the old version, and if one of them is deleted, it is recreated in the old version.

This gives you:

- **A canary.** Set `partition` to the highest ordinal, change the image and watch one pod.
- **A staged rollout.** Lower the partition step by step.
- **A pause.** `kubectl rollout pause` does not support StatefulSets. A partition equal to or above the number of replicas holds back every update.

While the partition is above 0, the update never completes: `currentRevision` keeps pointing at the old version. That is what lets the controller recreate low ordinals from it.

> [!warning] partition together with ordinals.start
> The documentation and KEP-3335 describe `partition` as an ordinal. The v1.38.0 controller counts it as a position from the start of the set. The two are the same only while `start` is 0. With `start: 5`, `replicas: 3` and `partition: 6`, you would expect `db-6` and `db-7` to be updated, but the code updates nothing. Test in your version before you combine the two fields.

### maxUnavailable

`updateStrategy.rollingUpdate.maxUnavailable` lets the update take down more than one pod at a time. It is a number or a percentage, and it cannot be 0. The default is 1. The feature gate `MaxUnavailableStatefulSet` is beta and on by default since v1.37. It was briefly on in early v1.35 patch releases and turned off again in v1.35.4, because it caused a regression with `Parallel`.

The API reference defines the budget as follows:

- A percentage is taken from the pods in the update range (`replicas - partition`) and rounded **down**. The controller uses at least 1.
- Only unavailable pods in the update range count. Since v1.38, a broken pod below the partition no longer uses up the budget.

The StatefulSets concept page still describes older rules (rounding up, all pods count). The API reference and the code agree with each other, so this file follows them. The details are in the table under Debugging.

The effect depends on the pod management policy:

| | `OrderedReady` | `Parallel` |
|---|---|---|
| Deletion | Up to `maxUnavailable` pods together | Up to `maxUnavailable` pods together |
| Creation | One at a time, lowest first, each waiting for readiness | All at once |
| Next step | Only when *all* pods of the set are available | As soon as the budget allows |
| Gain | Small: only the termination time overlaps | Large |
| Order | Kept between groups | Not guaranteed |

The API reference warns that the field "might not be effective" with `OrderedReady`. Example 2 below shows the numbers.

For a quorum system, `maxUnavailable` must not exceed what the application tolerates. With 5 members and a majority of 3, that is 2 at the very most, and then nothing else may fail during the update.

### Recreate

`Recreate` deletes all pods that are not on the new revision, waits until every one is gone, and then creates the new pods according to `podManagementPolicy`. Old and new versions never run together. The price is a full outage.

It fits workloads that cannot mix versions, such as an incompatible format on disk, and environments where downtime is cheap. It also solves the stuck update described next, because it deletes broken pods as well. The volumes are not touched.

Changing only the strategy does nothing to running pods. The next template change or `kubectl rollout restart` uses it.

The controller reports progress in a `Progressing` condition: `True` with reason `RecreateInProgress`, then `False` with reason `RecreateCompleted`. Note that `False` means success here. A Deployment uses the condition with the same name differently.

### OnDelete

With `OnDelete` you, or an operator, decide when each member is replaced. This is the usual choice of database operators, which want to update the followers first and move the leader away before they touch it. Deleting the pod is the trigger.

### The stuck update

> [!danger] Reverting the template is not enough
> With `RollingUpdate` and `OrderedReady`, a new version that never becomes ready stops the update. If you now restore the old template, the broken pod still stays. The controller waits for it to become ready before it does anything else. This is a documented known issue (kubernetes/kubernetes issue 67250).

Repair it in this order:

1. Restore a working template (`kubectl rollout undo` or an apply from Git).
2. Delete the pods that were created with the bad template. They come back from the restored template.

If you delete before you revert, the pod comes back broken. With `podManagementPolicy: Parallel` and the gate `MaxUnavailableStatefulSet` on (the default), the v1.38.0 code deletes unavailable pods of an outdated revision by itself, so step 2 is normally not needed.

### Revisions and rollback

```bash
kubectl -n shop rollout status statefulset/db
kubectl -n shop rollout history statefulset/db
kubectl -n shop rollout undo statefulset/db --to-revision=3
kubectl -n shop rollout restart statefulset/db
```

`undo` restores the pod template only. It does not restore data. If the new version has already migrated the files on the volume, the old version may not be able to read them. For databases, a backup is the rollback plan.

`rollout status` works only for the type `RollingUpdate`. For the others it returns the error `rollout status is only available for RollingUpdate strategy type`.

Revisions in use by a pod or named in the status are always kept. `revisionHistoryLimit` counts only the others. With 0, you cannot roll back with `undo`.

## What happens to the volumes

### The default keeps everything

By default, a claim outlives its pod and its StatefulSet. The documentation gives the reason: the safety of the data is generally worth more than automatic cleanup.

- After a scale-down from 3 to 2, `data-db-2` remains, and you continue to pay for it.
- After a later scale-up to 3, `db-2` gets that old volume back, with data from the time of the scale-down. Some systems catch up from there. Others are confused by a member with an old state. Know which kind yours is.

### The retention policy

`persistentVolumeClaimRetentionPolicy` changes this (stable since v1.32):

```yaml
spec:
  persistentVolumeClaimRetentionPolicy:
    whenDeleted: Retain
    whenScaled: Delete
```

- `whenDeleted` applies when the StatefulSet object is deleted.
- `whenScaled` applies when a pod is removed because the number of replicas went down.

Neither applies when a pod is replaced for another reason, such as an update, an eviction or a lost node. The volume is then always kept.

The mechanism is **owner references**: a claim that is owned by an object is deleted by the garbage collector after its owner is gone ([[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]]). The controller sets them like this:

| `whenDeleted` | `whenScaled` | Owner of a claim |
|---|---|---|
| `Retain` | `Retain` | None |
| `Delete` | `Retain` | The StatefulSet |
| `Retain` | `Delete` | None. While the pod is being scaled away: that pod. |
| `Delete` | `Delete` | The StatefulSet. While the pod is being scaled away: that pod. |

On a scale-down, the controller first makes the pod the owner and then deletes the pod. So the claim can only disappear after the pod is gone.

> [!danger] Delete means delete
> With `Delete`, one wrong `replicas` value or one deleted StatefulSet removes the claims. What then happens to the volume depends on the reclaim policy of the PersistentVolume (PV, the object that stands for the real disk). Dynamically created volumes usually have `Delete`, and then the disk is destroyed. Use `whenDeleted: Delete` only for data you can rebuild. A StorageClass with `reclaimPolicy: Retain` is a second safety net.

## Deleting a StatefulSet

`kubectl delete statefulset db` removes the StatefulSet. The garbage collector then deletes the pods. The claims stay, unless `whenDeleted` is `Delete`, and the headless Service stays too.

**The order is not guaranteed.** A StatefulSet that is being deleted no longer manages its pods, so all of them can stop at the same time. For an ordered shutdown, the documentation advises scaling to 0 first, waiting, and deleting then. With `whenScaled: Delete`, scaling to 0 also deletes the claims, so check the policy before.

**Leaving the pods running.** `kubectl delete statefulset db --cascade=orphan` deletes only the StatefulSet object. The pods continue without a controller. Nobody replaces them if they fail. A new StatefulSet with the same name and a matching selector adopts them.

### Changing a field that is fixed

This orphan-and-adopt behaviour is the common way to change `volumeClaimTemplates`, for example the requested size. The outline below is my derivation from the documented behaviour and the source. Practise it on a copy first.

1. Make sure that `whenDeleted` is `Retain`, and that you have a backup.
2. Resize the existing claims one by one, if their StorageClass allows expansion. The template only affects claims that do not exist yet.
3. Delete the StatefulSet with `--cascade=orphan`.
4. Create it again with the new claim template and an otherwise unchanged spec.

The pods are not restarted, because claim templates are not part of a revision. A GitOps tool may recreate or fight the StatefulSet between steps 3 and 4, so pause it first.

## Node failure and the at-most-one promise

### What is promised

A StatefulSet aims for **at most one** pod with a given identity in the cluster at any time. The documentation calls this *at most one semantics*. Two processes that both believe they are `db-1` and write to the same data can corrupt it, or split a cluster into two halves that both accept writes (split brain).

The controller has one tool for this: names are unique in the API. As long as the Pod object `db-1` exists, a second one cannot be created. The object is normally removed only after the kubelet, the agent on the node, has confirmed that the containers have stopped.

### Why the pod gets stuck

If the node loses power or its network, nobody can confirm. This is what happens with default settings:

1. When the control plane has seen no heartbeat for 50 seconds, which is 40 to 60 seconds after the node stopped, the node's `Ready` condition becomes `Unknown`, and the node gets the taint `node.kubernetes.io/unreachable`.
2. After another 300 seconds, the default toleration ends, and the control plane deletes the pod. This only sets `deletionTimestamp`. The pod shows `Terminating`.
3. The kubelet does not answer. The object remains, and the StatefulSet controller waits.

A Deployment would have started a replacement at step 2, because its new pod has a different name. The StatefulSet does not. From the control plane, a dead node and a node behind a broken cable look the same, and in the second case the old process may still be writing.

> [!info] This is a decision, not a defect
> Kubernetes cannot know whether the process has stopped. It prefers one replica being down over two writers. Your application should be built so that one missing replica is not an outage.

The full mechanics of heartbeats and taints are in [[05 - Node Lifecycle, Heartbeats and Failure Handling]].

### Ways out, from safe to dangerous

| Action | What it does | Safe when |
|---|---|---|
| Bring the node back | The kubelet returns, finishes the termination and removes the object | Always |
| Delete the Node object | The pod garbage collector force deletes the pods of a node that no longer exists | The node is confirmed dead: switched off, or permanently cut off |
| Add the taint `node.kubernetes.io/out-of-service` to the node | Pods without a matching toleration are force deleted, and their volumes are detached at once | You have verified that the node is shut down, and not merely restarting |
| Force delete the pod | Removes only the API object. The node is not asked. | You can guarantee that this pod will never contact its peers or its storage again |

The documentation recommends the first two for a stuck pod. The taint is the documented procedure for a node that was shut down without warning, and you must remove it yourself afterwards. A cloud provider's node controller usually deletes the Node object of a terminated machine, and then recovery is automatic.

> [!danger] kubectl delete pod --force
> `kubectl delete pod db-1 --grace-period=0 --force` frees the name at once. The controller creates a new `db-1` within moments. If the old one is still alive on an unreachable node, you now have two. With storage that several nodes can reach, both may write. In normal operation there is never a need for this command on a StatefulSet pod.

Fencing makes the decision safe. It means making sure that the old node cannot act: switch off its power, or cut its access to the network and to storage. Do that first and free the name second.

### The volume must follow

After the name is free, the new pod still needs its disk. A volume that can be attached to only one node must be detached from the dead one first. Until then, the pod waits in `ContainerCreating` with a `FailedAttachVolume` event. Its text is `Waiting for detach for volume "..." Volume is already exclusively attached to one node, waiting on detach before it can be attached to another node`.

The documentation says that the attach-detach controller forces the detach after 6 minutes if the node is unhealthy. In v1.38.0 this timer starts only when no pod wants the volume on that node any more: the Pod object is gone, or is terminal, or is terminating with no container reported as running. A pod that was running when its node died meets none of these while it sits in `Terminating`, so nothing is detached until you act (derived from `IsPodTerminated` in `pkg/volume/util/util.go` and the attach-detach reconciler). After a force deletion of the pod the 6 minutes begin. The out-of-service taint skips this wait. The documentation warns that a forced detach breaks the CSI specification if something is still running on the node, and that it can corrupt data. An administrator can turn it off. See [[03 - CSI and How Storage Drivers Work]] and [[05 - Node Lifecycle, Heartbeats and Failure Handling]].

### Do not weaken the promise

The documentation strongly discourages `terminationGracePeriodSeconds: 0` in a StatefulSet. A deletion then no longer waits for confirmation by the kubelet, so every deletion is a force deletion.

## minReadySeconds

`minReadySeconds` (stable since v1.25) says how long a new pod must be ready, without a container crash, before it counts as **available**. In a StatefulSet it slows down three things, not only updates: with `OrderedReady`, the creation of the next pod, the scale-down, and the next update step all wait for available pods.

It catches a version that starts well and crashes after ten seconds. It is not a substitute for a good readiness probe, because it waits a fixed time and measures nothing.

## Worked examples

> [!info] These examples are illustrative
> They are derived from the documentation and the v1.38.0 source of the StatefulSet controller. Nothing here was captured from a cluster. Names, hashes and durations are invented.

### Example 1: creating the db StatefulSet

```mermaid
sequenceDiagram
  participant U as You
  participant A as API server
  participant C as StatefulSet controller
  participant K as Scheduler and kubelet
  U->>A: "POST StatefulSet db"
  A-->>C: "watch event"
  C->>A: "POST ControllerRevision db-(hash)"
  C->>A: "POST PVC data-db-0"
  C->>A: "POST Pod db-0"
  Note over C: "db-0 not ready: stop and wait"
  K->>A: "bind db-0, volume attached, container started, Ready=True"
  A-->>C: "db-0 changed"
  C->>A: "POST PVC data-db-1, POST Pod db-1"
  Note over C: "and so on for db-2"
```

The events on the StatefulSet, built from the format strings in the source:

```text
SuccessfulCreate  Create Claim data-db-0 Pod db-0 in StatefulSet db success
SuccessfulCreate  Create Pod db-0 in StatefulSet db successful
```

If `db-0` never becomes ready, there is no `data-db-1` and no `db-1`. A missing `db-1` therefore usually means that you should look at `db-0`.

### Example 2: how long an update takes

Take 5 replicas. A pod needs 10 seconds to stop and 60 seconds until it is ready. `minReadySeconds` is 0, and controller delays are ignored.

| Settings | Steps | Total |
|---|---|---|
| `OrderedReady`, `maxUnavailable: 1` | 5 x (10 + 60) | 350 s |
| `OrderedReady`, `maxUnavailable: 2` | {4,3}: 10 + 60 + 60. {2,1}: 10 + 60 + 60. {0}: 10 + 60 | 330 s |
| `Parallel`, `maxUnavailable: 2` | {4,3}: 10 + 60. {2,1}: 10 + 60. {0}: 10 + 60 | 210 s |
| `Recreate`, `OrderedReady` | 10 + 5 x 60, and no pod is ready for the first 70 s | 310 s |
| `Recreate`, `Parallel` | 10 + 60, all of it an outage | 70 s |

With `OrderedReady`, `maxUnavailable: 2` saves 20 seconds and doubles the number of missing members. It is rarely worth it.

With `minReadySeconds: 30`, each step that waits for a pod takes 30 seconds longer. In the first row that is 5 x 100 = 500 s until the last pod is available.

### Example 3: percentages in maxUnavailable

`replicas: 10`, by the rules of the API reference:

| `partition` | `maxUnavailable` | Calculation | Pods at a time |
|---|---|---|---|
| 0 | `25%` | 10 x 0.25 = 2.5, rounded down | 2 |
| 0 | `5%` | 0.5, rounded down to 0, raised to 1 | 1 |
| 6 | `50%` | (10 - 6) x 0.5 = 2 | 2 |
| 6 | `3` | An absolute number is used as it is | 3 |

By the concept page, the first row would be 3. An absolute number avoids the question.

### Example 4: a canary with partition

`db` has 3 replicas, all on revision A.

| Step | `partition` | `db-0` | `db-1` | `db-2` | `updatedReplicas` |
|---|---|---|---|---|---|
| Set the partition | 3 | A | A | A | 3 |
| Change the image (revision B) | 3 | A | A | A | 0 |
| Start the canary | 2 | A | A | B | 1 |
| `db-0` is lost and recreated | 2 | A | A | B | 1 |
| Continue | 1 | A | B | B | 2 |
| Finish | 0 | B | B | B | 3 |

In the first row, both revisions in the status are A, so all pods count as updated. After the last step, `currentRevision` becomes B.

To abort at the third row, restore the old template. If the canary is not ready, delete `db-2` as well.

### Example 5: the node of db-1 loses power

| Time | What happens |
|---|---|
| 0 s | The node stops. `db-1` still shows `Running`. |
| 40 to 60 s | The node becomes `Unknown`, is tainted, and `db-1` is marked not ready |
| 340 to 360 s | 300 s later: `db-1` is deleted and shows `Terminating` |
| later | Nothing. The controller waits, for hours if necessary. |
| You act | You confirm that the machine is off and add the out-of-service taint |
| up to 20 s after that | The pod garbage collector, which runs every 20 seconds, force deletes `db-1` |
| right after | The controller creates a new `db-1`. The volume is detached from the old node and attached to the new one. |

If you delete the Node object instead, the garbage collector waits 40 seconds to make sure that the node is really gone. With its 20-second cycle, expect about a minute.

### Example 6: how long may the name be?

The API server accepts a StatefulSet name of up to 63 characters. The pods carry the label `controller-revision-hash` with the value `<name>-<hash>`. A label value may have at most 63 characters, and the hash has up to 10.

```text
63 - 1 (hyphen) - 10 (hash) = 52 characters
```

With a longer name, the StatefulSet is accepted, but its pods can be rejected, and `FailedCreate` events appear. The limit of 52 is my calculation from the source. In practice, stay far below it.

## Good practice

- **Use `ReadWriteOncePod` where the driver supports it.** *Documented*: recommended for production.
- **Never set `terminationGracePeriodSeconds` to 0.** *Documented*. Give a database enough time to flush and to hand over its role.
- **Create the headless Service first and set `publishNotReadyAddresses` if peers must find each other during startup.** *Documented* in the API reference.
- **Keep both retention policies at `Retain` for data you cannot rebuild.** *Rule of thumb*: a forgotten disk costs money, a deleted one costs data. To test it, list claims without a pod once a month.
- **Spread the replicas over nodes and zones.** *Rule of thumb*: three members on one node fail together. Kubernetes only tries to spread them by default. To test it, drain one node in a test cluster. See [[03 - Placement - Affinity, Taints and Topology Spread]].
- **Add a PodDisruptionBudget.** *Documented* (Specifying a Disruption Budget): for quorum systems, `maxUnavailable: 1` works at any size.
- **Update with a partition first.** *Rule of thumb*: one canary shows a bad version before it can reach a second member. To test it, roll out an image that does not exist and see that only one pod is hit.
- **Do not write peer IP addresses into configuration.** *Rule of thumb*: use the DNS names, and let the client resolve them again after a failure. To test it, delete a pod and see whether its peers reconnect.
- **Know the quorum before you touch a member.** *Rule of thumb*: check the application's own health command, not only `READY`. To test it, compare the two during a restart.
- **Write down the procedure for a dead node.** *Rule of thumb*: who confirms that it is off, and how. To test it, rehearse it before you need it.
- **Prefer a maintained operator for a real database.** *Rule of thumb*: failover, membership and backup are outside of what a StatefulSet does. To test it, check whether the operator covers your failure cases ([[06 - Running Stateful Workloads]]).

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Only `db-0` exists | It is not ready, and `OrderedReady` waits | Debug `db-0` |
| `db-0` waits for its peers, and the peers do not exist | Readiness needs a quorum, but the next pod is created only after readiness | Let a pod report ready before the quorum exists, or use `Parallel` |
| After a full outage, nothing gets past `db-0` | The same deadlock: `db-0` cannot be ready alone | As above. In an emergency, relax the readiness probe and delete `db-0` |
| Peer names do not resolve | The Service is missing, not headless, or has another name than `serviceName` | Correct the Service. `serviceName` itself is immutable. |
| Peer names resolve only after the pods are ready | Records need readiness | `publishNotReadyAddresses: true` |
| `db-0` is `Pending` | No default StorageClass, no capacity, or its volume is in a zone without a free node | Read the events of the pod and the claim |
| The update hangs, and reverting does not help | The broken pod is waited for | Revert, then delete the broken pod |
| The update does nothing | `partition` is too high, or the strategy is `OnDelete` | Lower it, or delete pods yourself |
| `spec.volumeClaimTemplates: ... field is immutable` | You changed the claim template | Orphan, recreate, resize the claims separately |
| A pod is `Terminating` for a long time | Its node is unreachable, or a finalizer is set | Check the node and follow the table above. Do not force first. |
| `FailedAttachVolume`, "waiting on detach" | The volume is still attached to the old node | Wait, or use the out-of-service taint if the node is really off |
| A new replica comes up with old data | A claim from an earlier scale-down was reused | Remove the member's data in the application, or delete the claim before you scale up |
| `FailedCreate` with `pvc data-db-2 is being deleted` | The claim was deleted, but is not gone yet | Wait until it is gone. The controller retries. |
| A quick scale-up after a scale-down creates no pod and no event | With `whenScaled: Delete`, the controller silently waits while the old claim still belongs to the previous pod (derived from `stateful_set_control.go` and `stateful_pod_control.go`, `PodClaimIsStale`) | Wait, and check that the claim disappears |
| Data is gone after a scale-down | `whenScaled: Delete` | Restore from backup. Set `Retain`. |
| Scaling down does not proceed | A remaining pod is unhealthy | Repair it first |
| The database loses quorum during an update | Ready was reported before the member had caught up | Better readiness probe, `minReadySeconds` |
| `kubectl apply` resets the scale | `replicas` is in the manifest and an autoscaler is active | Remove it from the manifest |

## Debugging

### Read the set in this order

```bash
kubectl -n shop get statefulset db
kubectl -n shop describe statefulset db
kubectl -n shop get pods -l app=db -L controller-revision-hash -o wide
kubectl -n shop get pvc -l app=db
kubectl -n shop get controllerrevisions -l app=db
```

1. **Find the lowest ordinal that is not ready.** With `OrderedReady`, everything else waits for it. Continue with that pod as in [[04 - Troubleshooting Workloads]].
2. **Look for `Terminating`.** If it lasts longer than the grace period, look at the node before the pod.
3. **Compare revisions.** The label `controller-revision-hash` shows which pods have the new template.
4. **Look at the claims.** The controller copies the selector's `matchLabels` to them, so the same label finds them.
5. **Check DNS** from another pod: resolve `db-1.db.shop.svc.cluster.local`, then `db.shop.svc.cluster.local`.

### Read the status

```bash
kubectl -n shop get statefulset db -o jsonpath='{.status}'
```

| Field | Question it answers |
|---|---|
| `observedGeneration` | Has the controller seen my last change? It must equal `metadata.generation`. |
| `replicas`, `readyReplicas`, `availableReplicas` | How many pods exist, are ready, are available? |
| `currentRevision`, `updateRevision` | Is an update in progress? They differ while it is. |
| `updatedReplicas` | How many pods run the new version? |
| `conditions` | Only `Progressing`, and only for the `Recreate` strategy |

A StatefulSet has no progress deadline and no condition for a failed update. A stuck update looks like a slow one. Alert on the time during which the revisions differ, or on missing ready replicas. With a partition above 0, the revisions differ on purpose.

### Controller metrics and settings

kube-controller-manager exposes, all at the alpha stability level:

- `statefulset_controller_statefulset_unavailable_replicas`
- `statefulset_controller_statefulset_max_unavailable`
- `statefulset_controller_stale_sync_skips_total`: passes that were skipped because the controller's cache had not yet caught up with its own writes. This protection (`StaleControllerConsistencyStatefulSet`) is beta and on since v1.36.

The flag `--concurrent-statefulset-syncs` (default 5) sets how many StatefulSets are processed at the same time.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Rounding of `maxUnavailable` percentages | StatefulSets page: rounded up. API reference: rounded down. | Down, but at least 1 (`pkg/controller/statefulset/stateful_set_utils.go`) | Fewer pods at a time than the StatefulSets page suggests. Use absolute numbers. |
| Which pods count for `maxUnavailable` | StatefulSets page: all pods from 0 to `replicas - 1`, and a percentage of the desired pods. API reference: only the update range. | Only the update range (`stateful_set_control.go`, changed in v1.38) | With `Parallel`, a broken pod below the partition does not hold back the update. More pods can be down in total than `maxUnavailable`. |
| `partition` with `ordinals.start` | An ordinal (StatefulSets page, KEP-3335) | A position counted from `start` (`stateful_set_control.go`, `stateful_set_utils.go`) | Pods you expected to be updated may stay on the old version. Test before you combine them. |
| Feature gates | StatefulSets page: `StatefulSetAutoDeletePVC` must be enabled. `PodIndexLabel` is locked. | `StatefulSetAutoDeletePVC`, `StatefulSetStartOrdinal` and `PodIndexLabel` no longer exist (`pkg/features/kube_features.go`). The features are always on. | Do not set these gates. A component that is given an unknown gate does not start. |
| Scaling down with an unhealthy pod | Scale a StatefulSet: not possible when any pod is unhealthy | Applies to `OrderedReady` only. Even there, an unhealthy pod can be removed if it is the lowest unhealthy one and all remaining pods are healthy. | A broken highest replica can be scaled away. |
| Deleting a StatefulSet | Delete a StatefulSet: it scales down to 0. StatefulSets page: no guarantee on termination. | No ordered scale-down. The controller stops managing the pods, and the garbage collector deletes them. | Scale to 0 yourself if the order matters. |
| Update order | StatefulSet Basics tutorial: `app-0` is updated first, and `Parallel` does not affect updates. StatefulSets page: highest first, and `Parallel` with `maxUnavailable` does. | As on the StatefulSets page | Ignore that passage of the tutorial. |
| Forced detach after 6 minutes | Node Shutdowns: if a pod deletion has not succeeded for 6 minutes, the volumes are force detached when the node is unhealthy | The timer starts only when no pod wants the volume on the node. A terminating pod whose last status shows running containers still wants it (`pkg/volume/util/util.go`, `IsPodTerminated`; `pkg/controller/volume/attachdetach/reconciler/reconciler.go`) | After a power loss the volume of a stuck pod is not detached by waiting. Use one of the ways out above. |
| Rollback | StatefulSets page: creates a new ControllerRevision. The example name is `webapp-3`. | An existing equal revision is reused, and its revision number is raised (`stateful_set_control.go`). Names end in a hash, not in the number. | Look at the `REVISION` column, not at the name. |

## Checklist

- [ ] The replicas really need an identity or their own volume. Otherwise this is a Deployment.
- [ ] The headless Service exists, and its name equals `serviceName`.
- [ ] Clients use a separate Service if `publishNotReadyAddresses` is set.
- [ ] A pod can become ready when it is the only one, or the policy is `Parallel`.
- [ ] The readiness probe means that the member has caught up.
- [ ] `terminationGracePeriodSeconds` is long enough, and never 0.
- [ ] The retention policy and the reclaim policy of the StorageClass are deliberate.
- [ ] The size and StorageClass of the claims are right, because the template cannot be changed later.
- [ ] Replicas are spread over nodes and zones, and a PodDisruptionBudget exists.
- [ ] `maxUnavailable` is within the quorum.
- [ ] Backups exist and a restore has been tested.
- [ ] There is a written procedure for a dead node that starts with confirming that it is off.
- [ ] Nobody uses `--force` on these pods as a habit.

## Try it yourself

These exercises need a throwaway cluster that you can afford to break, with a default StorageClass. No solutions are given.

1. **Identity.** Run a StatefulSet with 3 replicas in which each pod writes its hostname to its volume. Delete the middle pod. Observe which of these change and which stay: name, UID, IP address, DNS answer, claim, file content.
2. **The stuck update.** Change the image to one that does not exist. Observe which pods are affected. Restore the old image and watch what happens, and what does not. Find the smallest action that repairs the set.
3. **Two policies.** Compare how long it takes to scale from 1 to 5 with `OrderedReady` and with `Parallel`, when each pod needs 20 seconds to become ready. Predict both numbers before you measure.
4. **Volumes after scaling.** Scale down and up again with `whenScaled: Retain`, then with `Delete`. Watch the `ownerReferences` of the claim during the scale-down, and check the data after the scale-up.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- StatefulSets: `/docs/concepts/workloads/controllers/statefulset/`
- StatefulSet API reference: `/docs/reference/kubernetes-api/apps/stateful-set-v1/`
- StatefulSet Basics: `/docs/tutorials/stateful-application/basic-stateful-set/`
- Scale a StatefulSet: `/docs/tasks/run-application/scale-stateful-set/`
- Delete a StatefulSet: `/docs/tasks/run-application/delete-stateful-set/`
- Force Delete StatefulSet Pods: `/docs/tasks/run-application/force-delete-stateful-set-pod/`
- Debug a StatefulSet: `/docs/tasks/debug/debug-application/debug-statefulset/`
- Node Shutdowns: `/docs/concepts/cluster-administration/node-shutdown/`
- Node Status: `/docs/reference/node/node-status/`
- Pod Termination: `/docs/concepts/workloads/pods/pod-termination/`
- Disruptions: `/docs/concepts/workloads/pods/disruptions/`
- Specifying a Disruption Budget for your Application: `/docs/tasks/run-application/configure-pdb/`
- DNS for Services and Pods: `/docs/concepts/services-networking/dns-pod-service/`
- Persistent Volumes: `/docs/concepts/storage/persistent-volumes/`
- Well-Known Labels, Annotations and Taints: `/docs/reference/labels-annotations-taints/`
- Feature Gates: `/docs/reference/command-line-tools-reference/feature-gates/`

Kubernetes Enhancement Proposals (KEPs), the GitHub repository `kubernetes/enhancements`:

- KEP-961: Implement maxUnavailable for StatefulSets
- KEP-1847: Auto delete PVCs created by StatefulSet
- KEP-2599: minReadySeconds for StatefulSets
- KEP-3335: StatefulSet Slice
- KEP-3541: Add Recreate Update Strategy to StatefulSet

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/controller/statefulset/stateful_set_control.go` (order, updates, `Recreate`, `maxUnavailable`)
- `pkg/controller/statefulset/stateful_set_utils.go` (names, labels, owner references, revisions)
- `pkg/controller/statefulset/stateful_pod_control.go` (claims, events)
- `pkg/controller/statefulset/metrics/metrics.go` (metrics)
- `pkg/controller/history/controller_history.go` (revision names and hashes)
- `staging/src/k8s.io/api/apps/v1/types.go`, `pkg/apis/apps/v1/defaults.go`, `pkg/apis/apps/validation/validation.go` (fields, defaults, validation)
- `pkg/controller/podgc/gc_controller.go` (dead nodes)
- `pkg/controller/volume/attachdetach/reconciler/reconciler.go`, `pkg/controller/volume/attachdetach/attach_detach_controller.go` (forced detach)
- `staging/src/k8s.io/kubectl/pkg/polymorphichelpers/rollout_status.go`, `rollback.go` (kubectl)
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)
- `CHANGELOG/CHANGELOG-1.35.md` to `CHANGELOG-1.38.md` (history of `maxUnavailable`)

## Self-check questions

1. `db-1` is deleted and comes back. Name three things that stay the same and two that can change.
2. Only `db-0` exists although `replicas` is 3. What do you look at, and why not at `db-1`?
3. An update with a broken image is stuck at `db-2`. You restore the old template. Why is that not enough?
4. You set `partition: 2` on a set with 5 replicas and change the image. Which pods are updated, and which version does `db-1` get if its node is drained?
5. You delete the StatefulSet and create it again a week later with the same name. What do the databases find on their disks?
6. A node is unreachable, and `db-1` has been `Terminating` for an hour. Why is there no replacement? What must you know before you force it?
7. Why does `maxUnavailable: 2` bring little with `OrderedReady`?
8. `whenScaled` is `Delete`. A node fails and `db-2` is replaced. Is its claim deleted?

> [!success]- Answers
> 1. The name, the DNS name and the claim with its data stay. The UID always changes. The IP address and the node can change.
> 2. At `db-0`. With `OrderedReady`, `db-1` is created only when `db-0` is Running and Ready.
> 3. The controller waits for the broken pod to become ready before it continues. You must also delete that pod, after restoring the template.
> 4. `db-4`, `db-3` and `db-2`. `db-1` is recreated in the old version, because its ordinal is below the partition.
> 5. With the default policy, the old data. The claims were kept and are found again by name.
> 6. The kubelet cannot confirm that the containers have stopped, so the Pod object remains and the name is taken. You must know for certain that the old pod is not running and cannot come back into contact with its peers or its storage.
> 7. Two pods are deleted together, but they are created one after the other, and the next group waits until all pods are available. Only the time for stopping overlaps.
> 8. No. The policy applies only when the number of replicas is reduced. The replacement gets the same claim.

**Next:** [[06 - DaemonSets]]
