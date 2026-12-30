#kubernetes #storage

# Persistent Volumes, Claims and Storage Classes

> [!abstract] What you will learn
> - Why storage has four API kinds (PersistentVolume, PersistentVolumeClaim, StorageClass, VolumeAttributesClass), and who writes each one.
> - The exact rules by which a claim is matched with a volume, and the checks that a pre-bound volume skips.
> - Binding traced write by write for static volumes, immediate dynamic provisioning and `WaitForFirstConsumer`.
> - What access modes really enforce, in which component, and what they do not.
> - What happens to the data when a claim, a volume or a node is deleted.
> - How a volume grows, how a failed expansion is undone, and how quota follows.
> - How to read the phases, and how to find the step at which a claim is stuck.

## Summary

A pod that needs data to outlive it asks for a volume through a **PersistentVolumeClaim** (PVC, or "claim"): "I need 10 GiB, writable from one node, of class `fast`". The real disk or file share is represented by a **PersistentVolume** (PV, or "volume"). Kubernetes connects one claim to one volume. The connection is exclusive and lasts until the claim is deleted.

- **Static provisioning**: an administrator creates the disk and the PV first. The claim is matched to an existing PV.
- **Dynamic provisioning**: no PV fits, and the claim names a **StorageClass**. A program called a provisioner creates the disk and the PV for this one claim.

A few facts explain most behaviour:

- **A PV and a PVC point at each other.** `pv.spec.claimRef` names the claim and `pvc.spec.volumeName` names the volume. The volume's side is written first.
- **The PV controller does the work.** It runs in `kube-controller-manager`, reacts to changes, and looks at every claim and volume again every 15 seconds.
- **`volumeBindingMode` decides when.** `Immediate` binds when the claim is created, without knowing where the pod will run. `WaitForFirstConsumer` waits for a pod, and lets the scheduler choose the node and the volume together.
- **Access modes are mostly for matching.** Only `ReadWriteOncePod` limits a volume to one pod.
- **The reclaim policy decides about the data.** With `Delete`, deleting the claim destroys the disk. This is the default for dynamically provisioned volumes. With `Retain`, the disk stays.
- **A claim can grow, never shrink.**

In this series the word "binding" alone means assigning a pod to a node. Here the topic is **volume binding**, the link between a PV and a PVC, and the text says so where the two could be confused.

How a volume appears inside a pod is in [[01 - Volumes and Ephemeral Storage]]. How a driver creates, attaches and mounts it is in [[03 - CSI and How Storage Drivers Work]].

## The four kinds and why they are separate

| Kind | API group | Scope | Usually written by | What it says |
|---|---|---|---|---|
| PersistentVolumeClaim | core `v1` | Namespace | The application team | What the application needs |
| PersistentVolume | core `v1` | Cluster | An administrator or a provisioner | One real piece of storage, and how to reach it |
| StorageClass | `storage.k8s.io/v1` | Cluster | An administrator | How to create volumes of a kind, and when |
| VolumeAttributesClass | `storage.k8s.io/v1` | Cluster | An administrator | Settings of a volume that can change later, such as IOPS (input/output operations per second) |

**Why not one object?** The documentation gives the reason: the details of how storage is provided are separated from how it is consumed. A claim says nothing about a cloud, a server address or a disk ID, so the same manifest works in clusters with different storage. The split also separates rights. A person who can create any PersistentVolume can create one of type `hostPath` and reach the filesystem of a node. The RBAC Good Practices page therefore advises to give this right to trusted administrators only, and to let users work with claims. (RBAC is role-based access control, see [[03 - Authorization and RBAC]].)

A minimal set for dynamic provisioning:

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: fast
provisioner: csi.storage.example.com
parameters:
  type: ssd
reclaimPolicy: Delete
allowVolumeExpansion: true
volumeBindingMode: WaitForFirstConsumer
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: orders-data
  namespace: shop
spec:
  storageClassName: fast
  accessModes:
    - ReadWriteOnce
  resources:
    requests:
      storage: 10Gi
---
apiVersion: v1
kind: Pod
metadata:
  name: orders-db
  namespace: shop
spec:
  containers:
    - name: db
      image: registry.example.com/orders-db:3.2.0
      volumeMounts:
        - name: data
          mountPath: /var/lib/orders
  volumes:
    - name: data
      persistentVolumeClaim:
        claimName: orders-data
```

The pod names the claim, never the volume. The claim must be in the pod's namespace. A StatefulSet creates such claims from a template, one per replica ([[05 - StatefulSets]]).

### The fields that matter

**PersistentVolumeClaim `spec`**

| Field | Meaning | Can it change later? |
|---|---|---|
| `resources.requests.storage` | Minimum size. Required. | Only when the claim is `Bound`: up, or down after a failed expansion |
| `accessModes` | Modes the volume must offer. At least one. | No |
| `storageClassName` | Class. Unset and `""` are different, see "Default class, unset and empty" below. | Once, from unset to a value |
| `volumeMode` | `Filesystem` (default) or `Block` | No |
| `selector` | Label selector over PVs. Prevents dynamic provisioning. | No |
| `volumeName` | The volume. Set by the user to ask for a specific PV, otherwise by the PV controller. | Once, from empty to a value |
| `volumeAttributesClassName` | The VolumeAttributesClass | Yes, when the claim is `Bound` |
| `dataSource`, `dataSourceRef` | Fill the new volume from a snapshot, another claim or another source ([[04 - Volume Snapshots, Clones and Data Sources]]) | No |

**PersistentVolume `spec`**

| Field | Meaning | Can it change later? |
|---|---|---|
| `capacity.storage` | Size as declared. Nothing in the binding code measures the real disk. | Yes, but do not do it by hand (see "Growing a volume" below) |
| `accessModes` | Modes this volume offers | Yes |
| `persistentVolumeReclaimPolicy` | `Retain`, `Delete` or the deprecated `Recycle`. Default for a PV you create: `Retain`. | Yes |
| `storageClassName` | Class name. Empty means "no class". | Yes |
| `claimRef` | The claim this volume belongs to or is reserved for | Yes |
| `nodeAffinity` | The nodes that can reach the volume | Only from unset to a value |
| `mountOptions` | Options for the mount. Not validated: a wrong one makes the mount fail. | Yes |
| `csi`, `nfs`, `local`, `iscsi`, `fc`, `hostPath` and so on | The storage itself. Exactly one. | No |

`nodeAffinity` becomes changeable with the feature gate `MutablePVNodeAffinity`. It is alpha since v1.35 and off by default.

**StorageClass**

| Field | Meaning | Can it change later? |
|---|---|---|
| `provisioner` | Name of the program that creates volumes. Required. `kubernetes.io/no-provisioner` means none. | No |
| `parameters` | Passed to the provisioner. At most 512 entries and 256 KiB in total. | No |
| `reclaimPolicy` | Copied to each PV that is created. `Delete` (default) or `Retain`. | No |
| `volumeBindingMode` | `Immediate` (default) or `WaitForFirstConsumer` | No |
| `allowVolumeExpansion` | Claims of this class may grow | Yes |
| `mountOptions` | Copied to each PV that is created | Yes |
| `allowedTopologies` | Restricts where volumes may be created | Yes |

(Immutability is from `pkg/apis/core/validation/validation.go` and `staging/src/k8s.io/api/storage/v1/types.go`.)

**A class is a recipe, not a parent.** Its `reclaimPolicy` and `mountOptions` are copied when a volume is created. Changing or deleting the class does not change existing volumes. The name still matters afterwards: expansion looks the class up again by name.

## How a claim and a volume are bound

### Two pointers, four writes

When the PV controller has found a volume for a claim, it writes in this order (`bind` in `pkg/controller/volume/persistentvolume/pv_controller.go`):

| Step | Object | What is written |
|---|---|---|
| 1 | PV `spec` | `claimRef` with the claim's namespace, name and UID, and the annotation `pv.kubernetes.io/bound-by-controller` |
| 2 | PV `status` | `phase: Bound` |
| 3 | PVC `spec` | `volumeName`, and the annotations `pv.kubernetes.io/bound-by-controller` and `pv.kubernetes.io/bind-completed` |
| 4 | PVC `status` | `phase: Bound`, and `accessModes` and `capacity` copied from the PV |

A write is skipped if its content is already there. The claim is fully bound when it has both `volumeName` and `bind-completed`. The scheduler checks exactly these two.

**Why both directions, and why the volume first?** The API has no transaction over two objects. The comment at the top of the controller says that without the two-way pointer, two controller instances that race could make bindings that cannot be told apart, "resulting in potential data loss". My reading of the order: `claimRef` is a single slot on the volume, and every write carries a `resourceVersion`. So only one writer can take the slot, and the loser gets a conflict and tries again. Had the claim been written first, two claims could both name the same volume.

**A crash in the middle is harmless.** After step 1 the volume names the claim, including its UID. On the next pass, the controller recognises it as this claim's volume and finishes the remaining steps.

**The UID protects against name reuse.** If a claim is deleted and a new one with the same name is created, the UID in `claimRef` does not match. The new claim does not inherit the old data.

### The controller's loop

The controller has one worker for claims and one for volumes. One worker per queue is deliberate: two claims handled at the same time could pick the same volume. A claim or a volume enters its queue when it changes, and all of them enter every 15 seconds (`--pvclaimbinder-sync-period`).

Not every change wakes the right claim. When a new PV appears without a `claimRef`, the controller only marks it `Available`. A claim that waits for such a volume finds it on its next periodic pass, so up to 15 seconds later. The same holds for a StorageClass that is created late. (Derived from the event handlers in `pv_controller_base.go`.)

The default of 15 seconds is also the pace at which the events of a waiting claim are repeated.

## The matching rules

There are four ways in which a claim meets a volume. They do not check the same things.

### The user names nothing: automatic matching

The controller, or the scheduler for `WaitForFirstConsumer`, goes through the volumes. A volume is a candidate only if **all** of this is true (`FindMatchingVolume` in `staging/src/k8s.io/component-helpers/storage/volume/pv_helpers.go`):

| Property | Rule |
|---|---|
| Reservation | `claimRef` is empty |
| Phase | `Available` |
| Deletion | The PV has no `deletionTimestamp` |
| Size | `capacity.storage` is at least the request |
| Access modes | The PV offers **every** mode the claim lists. It may offer more. |
| Class | The names are equal. No class on the PV matches an unset or empty class on the claim. |
| `volumeMode` | Equal. Unset counts as `Filesystem`. |
| `selector` | If the claim has one, the PV's labels match it |
| `volumeAttributesClassName` | Equal. Unset and empty are the same. |
| Node | The scheduler only: the PV's `nodeAffinity` accepts the node under test |

**The smallest candidate wins.** There is no upper limit: a claim for 1 GiB takes a 1 TiB volume if nothing smaller fits, and holds all of it. The claim's `status.capacity` then shows the volume's size, not the request.

The PV controller has one refinement. It groups volumes by their exact set of access modes and searches the groups with the fewest modes first. The first group with a candidate wins, even if a later group has a smaller volume. The reason is in the code's comment: to give the user what is closest to what was asked for. The scheduler does not group. The first worked example shows the difference.

A volume whose `claimRef` already names this claim is preferred to free volumes, whatever their size. That is how a provisioned volume finds its claim, and how the next cases work.

### The claim names a volume, or the volume names a claim

| Who points | What is checked before binding | What is **not** checked |
|---|---|---|
| Claim only (`volumeName`) | The PV is free and not being deleted. Size, class, access modes, `volumeMode`, `volumeAttributesClassName`. | `selector`, `nodeAffinity` |
| Volume only (`claimRef` with name and namespace) | Size, access modes, `volumeMode`, `volumeAttributesClassName`, no deletion | Class, `selector`, `nodeAffinity` |
| Both | Nothing except that `claimRef` names this claim | Everything else |

For the first row, the documentation confirms size, class and access modes as checked and node affinity as ignored. The rest of the table is derived from the code (`syncUnboundClaim`, `checkVolumeSatisfyClaim` and `FindMatchingVolume`). The table under Debugging lists where this differs from the documentation.

> [!warning] Pointing both ways switches the safety checks off
> If the claim has `volumeName` and the volume has a matching `claimRef`, v1.38.0 binds them even if the volume is too small or has another class. The documentation says that class, access modes and size are still checked. Compare them yourself when you write such a pair.

**Reserve in both directions when it matters.** `volumeName` alone reserves nothing. Until the claim is bound, any other claim can take the volume. `claimRef` alone reserves the volume, because other claims skip it. But it does not force this claim to take it: with `Immediate` binding, a free volume in an earlier access-mode group can still win (derived from `findByClaim` in `index.go`). The documentation shows both pointers together, for example to give an existing disk to a new claim:

```yaml
apiVersion: v1
kind: PersistentVolume
metadata:
  name: orders-restored
spec:
  storageClassName: ""
  capacity:
    storage: 10Gi
  accessModes:
    - ReadWriteOnce
  persistentVolumeReclaimPolicy: Retain
  claimRef:
    namespace: shop
    name: orders-data
  csi:
    driver: csi.storage.example.com
    volumeHandle: vol-0001
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: orders-data
  namespace: shop
spec:
  storageClassName: ""
  volumeName: orders-restored
  accessModes:
    - ReadWriteOnce
  resources:
    requests:
      storage: 10Gi
```

`storageClassName: ""` must be written out. If it is missing, the default class is filled in, and the class no longer matches.

**Pre-binding ignores `WaitForFirstConsumer`.** Both forms bind at once, without waiting for a pod. The volume may then be in a zone where the pod cannot run.

### Default class, unset and empty

| Claim | Meaning |
|---|---|
| `storageClassName: fast` | Only volumes of class `fast`. If none fits, provision one. |
| `storageClassName: ""` | Only volumes without a class. Never provision. |
| Field missing | Use the default class, now or as soon as there is one |

A StorageClass is a default if its annotation `storageclass.kubernetes.io/is-default-class` has the value `true`. Two mechanisms apply it:

1. **At creation.** The admission plugin `DefaultStorageClass` (on by default) writes the class into a new claim that has none. It acts on creation only.
2. **Afterwards.** If there was no default at that time, the field stays unset. When a default appears, the PV controller writes it into the claim. This is called retroactive assignment (stable since v1.28).

If several classes are marked, the most recently created one is used. The documentation says why this is allowed: so that you can migrate from one default to another. KEP-3333 (a Kubernetes Enhancement Proposal, the design document of a feature) adds the reason for the second mechanism. Before it, claims created in the gap between two defaults stayed `Pending` for ever.

A detail from the code: for an unset class, the controller first looks for a volume without a class, and only assigns the default if it finds none. So in a cluster without a default, an unset claim can take a volume without a class.

The old annotation `volume.beta.kubernetes.io/storage-class` still works and is read before the field, on claims and on volumes. Do not use it in new manifests.

## Three paths to a bound claim

### Path 1: static, immediate

An administrator has created a PV of class `manual`. A user creates a claim of the same class. The class either does not exist as an object or has `volumeBindingMode: Immediate`.

1. **API server.** The admission plugin `StorageObjectInUseProtection` adds the finalizer `kubernetes.io/pvc-protection` to the claim. (A finalizer is a name in the metadata that keeps an object from disappearing until some controller removes it.) The claim is stored with `phase: Pending`.
2. **PV controller, claim worker.** `volumeName` is empty and the class is not a waiting one, so it runs the matching rules over the known volumes.
3. **A match.** It makes the four writes. Claim and volume are `Bound`.
4. **No match.** It tries to assign a default class. If the claim has a class, it goes on to provisioning (path 2). If it has none, it records the event `FailedBinding` with the text `no persistent volumes available for this claim and no storage class is set`. The claim stays `Pending` and is tried again on each pass.

A class name is only a label here. It does not need a StorageClass object for static matching. Without the object, though, a claim that finds no volume gets a `ProvisioningFailed` event, because the controller cannot find the class.

### Path 2: dynamic, immediate

```mermaid
sequenceDiagram
  participant U as "User"
  participant A as "API server"
  participant C as "PV controller"
  participant P as "External provisioner"
  participant D as "CSI driver"
  U->>A: "Create claim (class fast)"
  A-->>C: "watch: new claim"
  C->>C: "No existing volume matches"
  C->>A: "Claim annotation storage-provisioner = driver name"
  A-->>P: "watch: claim updated"
  P->>D: "CreateVolume, name pvc-UID, 10Gi"
  D-->>P: "volume handle, size, topology"
  P->>A: "Create PV with claimRef, nodeAffinity, finalizer"
  A-->>C: "watch: new volume"
  C->>A: "PV status Bound"
  C->>A: "Claim volumeName, annotation bind-completed"
  C->>A: "Claim status Bound, capacity"
```

What to notice:

- **Existing volumes come first.** Even with a class that can provision, the controller first looks for a free volume of that class.
- **The controller does not call the driver.** It writes the annotation `volume.kubernetes.io/storage-provisioner` on the claim and records the event `ExternalProvisioning`. The external provisioner, a separate program delivered with the driver, watches for its own name. CSI is the Container Storage Interface, the plugin standard for storage ([[03 - CSI and How Storage Drivers Work]]). If that program is not running, nothing more happens, and the event text says where to look: `please verify that the provisioner is running and correctly registered`.
- **The name makes it repeatable.** The volume is called `pvc-` plus the claim's UID. If the provisioner crashes and tries again, it asks the driver for the same name, and it does not create a second PV.
- **The PV is born with its `claimRef`.** So nobody else can take it, and the first of the four writes is not needed.
- **`nodeAffinity` comes from the driver.** A driver with topology support reports where the volume is reachable, for example one zone. The provisioner writes this into the PV.
- **The PV copies the claim's access modes** and the class's reclaim policy and mount options. The size is what the driver reports, which can be more than requested.

(The provisioner's side is from `kubernetes-csi/external-provisioner` v6.4.1 and its library `sig-storage-lib-external-provisioner` v13.1.0.)

**The weakness of this path:** the zone is chosen before anyone knows which pod will use the volume. If the pod can run only in another zone, for example because of a node selector, it can never start. The documentation says this directly: "This may result in unschedulable Pods."

### Path 3: `WaitForFirstConsumer`

The decision moves to the scheduler, which knows the pod's needs: CPU and memory, node selectors, affinity, taints. The plugin `VolumeBinding` takes part in several phases. The phases themselves are explained in [[01 - The Scheduler - Queue, Cycle and Framework]].

**Before a pod exists.** The PV controller leaves the claim `Pending` and records the event `WaitForFirstConsumer` with `waiting for first consumer to be created before binding`. This is normal and not an error. When an unscheduled pod uses the claim, the event becomes `WaitForPodScheduled`, for example `waiting for pod orders-db to be scheduled`.

**When a pod exists:**

| Phase | What `VolumeBinding` does |
|---|---|
| PreFilter | Sorts the pod's claims. **Bound**: fine. **Unbound and waiting**: goes on. **Unbound and immediate**, or with a user-set `volumeName`: the pod is rejected with `pod has unbound immediate PersistentVolumeClaims` until the PV controller has bound them. |
| Filter, for each node | Bound claims: does the PV's `nodeAffinity` accept the node? Waiting claims: is there a matching free PV for this node? If not, could a volume be provisioned for it? |
| Score | Prefers nodes by storage use, see "Storage capacity" below |
| Reserve | Notes the choice in the scheduler's memory only, so that the next pod does not get the same volume |
| PreBind | Writes the choice to the API and waits for the volumes to be bound |

In Filter, a claim can be provisioned for a node if its class has a real provisioner, if `allowedTopologies` accepts the node's labels, and if there is enough storage where capacity is tracked. If a pod has several waiting claims, they are matched from the smallest to the largest, and a volume is given to one claim only.

**PreBind for an existing volume.** The scheduler writes `claimRef` and the annotation `bound-by-controller` to the PV. That is step 1 of the four. The PV controller sees it and does the rest.

**PreBind for a new volume.** The scheduler writes the annotation `volume.kubernetes.io/selected-node` with the node's name to the claim. From there it is path 2: the PV controller names the provisioner, and the provisioner creates the volume where the selected node can reach it.

In both cases the scheduler then looks once per second whether all claims are fully bound and whether each volume's `nodeAffinity` still fits the node. Only then does it bind the pod to the node. Other pods are scheduled in the meantime. The limit is 600 seconds (`bindTimeoutSeconds` in `VolumeBindingArgs`).

```mermaid
sequenceDiagram
  participant S as "Scheduler"
  participant A as "API server"
  participant C as "PV controller"
  participant P as "External provisioner"
  S->>S: "Filter, Score: choose node n2 in zone b"
  S->>A: "Claim annotation selected-node = n2"
  A-->>C: "watch: claim updated"
  C->>A: "Claim annotation storage-provisioner"
  A-->>P: "watch: claim updated"
  P->>P: "CreateVolume in a topology of n2"
  P->>A: "Create PV, claimRef, nodeAffinity zone b"
  A-->>C: "watch: new volume"
  C->>A: "Finish the volume binding"
  S->>A: "Poll sees bound claim, then bind pod to n2"
```

**When provisioning fails**, two outcomes are possible:

- **"Not here."** The driver supports topology and answers `ResourceExhausted`. The provisioner removes `selected-node`. The scheduler's wait ends with `provisioning failed for PVC`, and the pod is scheduled again, perhaps to another node. The same happens if the node has been deleted and the provisioner cannot find it.
- **"Maybe, still working."** On a timeout, nobody knows whether the volume is being created. The provisioner keeps `selected-node` and repeats the same call, because moving on could leave an orphaned disk. If the scheduler gives up after 600 seconds, the pod goes back to the queue, but the annotation remains. Until it is removed or the volume is ready, **only that node passes the filter** for this pod.

> [!warning] Do not set `nodeName` on a pod with a waiting claim
> A pod with `spec.nodeName` never passes through the scheduler, so nobody writes `selected-node`. The claim stays `Pending` for ever. The event even says `waiting for first consumer to be created`, although the pod exists, because the controller only looks for pods without a node. The documentation advises a node selector on `kubernetes.io/hostname` instead.

### Which mode to choose

| | `Immediate` | `WaitForFirstConsumer` |
|---|---|---|
| Volume created | With the claim | With the first pod |
| Knows the pod's constraints | No | Yes |
| Good for | Storage that every node can reach | Zonal disks, node-local disks, clusters with more than one zone |
| Failure you may see | Pod unschedulable, volume in the wrong zone | Claim `Pending` until a pod uses it, which surprises people and tools |

**Rule of thumb:** use `WaitForFirstConsumer` unless every node can reach every volume. To test, compare the zones of your nodes with the `nodeAffinity` of a new PV.

It decides once. After the volume exists, its location is fixed, and later pods must follow it.

## Access modes: what they really enforce

| Mode | Short | Documented meaning |
|---|---|---|
| `ReadWriteOnce` | RWO | Read-write by a single **node**. Several pods on that node can use it. |
| `ReadOnlyMany` | ROX | Read-only by many nodes |
| `ReadWriteMany` | RWX | Read-write by many nodes |
| `ReadWriteOncePod` | RWOP | Read-write by a single **pod** in the whole cluster. CSI volumes only. Stable since v1.29. |

The documentation is clear about the limits: the modes are used to match claims and volumes, and in some cases they constrain where a volume can be mounted, but they "do not enforce write protection once the storage has been mounted". This is what enforces what:

| Component | What it does |
|---|---|
| Matching | The PV must offer all modes of the claim |
| Scheduler | For RWOP only: refuses a second pod anywhere in the cluster |
| Attach-detach controller | Attaches a volume to a second node only if the **PV** lists `ReadWriteMany` or `ReadOnlyMany`. Applies only to volumes that have an attach step. |
| kubelet | For RWOP only: refuses to mount for a second pod on its node |
| CSI driver | Receives the mode with the call. What it does with it depends on the driver. |

(Derived from `volumerestrictions/volume_restrictions.go`, `IsMultiAttachAllowed` in `pkg/volume/util/util.go`, and `operation_generator.go`.)

Consequences:

- **RWO does not mean one writer.** Two pods on one node can both write. For a database this can destroy data. Use RWOP if the driver supports it.
- **The scheduler does not look at RWO.** It can place a second pod on another node. That pod then waits in `ContainerCreating` with the event `FailedAttachVolume`. A Deployment with one replica and an RWO claim meets this in a rolling update, because the new pod starts before the old one stops ([[04 - ReplicaSets and Deployments]]).
- **On storage without an attach step, RWO is only a word.** For an NFS (Network File System) volume there is nothing to attach, so nothing stops a second node.
- **ROX does not make a mount read-only.** Set `readOnly: true` on the pod's `persistentVolumeClaim` volume or on the mount.
- **A volume may list several modes, but is mounted with one at a time.** RWOP cannot be combined with others.
- **"Many" stops at the namespace.** A claim belongs to one namespace and a volume to one claim, so pods in two namespaces cannot share a volume through one PV.

With RWOP, the second pod gets `node(s) unavailable due to PersistentVolumeClaim with ReadWriteOncePod access mode already in-use by another pod`. A pod with a higher priority may preempt the holder ([[04 - Priority and Preemption]]). KEP-2485 gives the motivation: users wanted a single writer and had no way to say so.

## Volume modes: Filesystem and Block

- **`Filesystem`** (default): the volume is mounted as a directory. If it is an empty block device, Kubernetes creates a filesystem on it before the first mount. The container uses `volumeMounts`.
- **`Block`**: the container gets the raw device, without a filesystem. It uses `volumeDevices` with a `devicePath`. This suits software that manages the device itself.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: raw-user
  namespace: shop
spec:
  containers:
    - name: app
      image: registry.example.com/raw-app:1.0.0
      volumeDevices:
        - name: disk
          devicePath: /dev/xvda
  volumes:
    - name: disk
      persistentVolumeClaim:
        claimName: raw-disk
```

The mode of claim and volume must be equal. If the pod uses the wrong field, the kubelet refuses with a message such as `volume disk has volumeMode Block, but is specified in volumeMounts`.

The size of a `Filesystem` claim is the size of the device. The space for files is a little smaller, because the filesystem needs some for itself.

## Where a volume can be used

### Topology of a volume

A PV can carry `nodeAffinity`: only pods on matching nodes can use it. The scheduler checks it for every bound claim. The kubelet checks it again before mounting. A zonal disk typically has:

```yaml
nodeAffinity:
  required:
    nodeSelectorTerms:
      - matchExpressions:
          - key: topology.kubernetes.io/zone
            operator: In
            values:
              - zone-b
```

Once such a volume is bound, the pod can only run in `zone-b`. If the zone has no free capacity, or is down, the pod stays `Pending` with `node(s) didn't match PersistentVolume's node affinity`. Kubernetes does not copy the data elsewhere. That is the job of replicated storage or of the application ([[05 - Storage Backends Compared - Cloud Block, Ceph, Longhorn and Local]], [[06 - Running Stateful Workloads]]).

An older mechanism still works: the scheduler plugin `VolumeZone` compares the zone and region **labels** on a PV with those of the node. Its message is `node(s) had no available volume zone`.

A pod with two claims needs one node that satisfies both volumes. If the claims were bound separately, in different zones, no such node exists. `WaitForFirstConsumer` avoids this when both claims are bound for the same pod.

### Restricting a class with `allowedTopologies`

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: fast-ab
provisioner: csi.storage.example.com
volumeBindingMode: WaitForFirstConsumer
allowedTopologies:
  - matchLabelExpressions:
      - key: topology.kubernetes.io/zone
        values:
          - zone-a
          - zone-b
```

With `WaitForFirstConsumer`, the scheduler rejects nodes outside the list for claims that must be provisioned. With `Immediate`, the list is passed to the driver. The documentation notes that with `WaitForFirstConsumer` it is rarely needed. It does not affect volumes that already exist.

### Storage capacity

For a new volume, the scheduler can check whether the storage behind a node still has room (stable since v1.24). This needs three things: the claim's class uses `WaitForFirstConsumer`, the driver's `CSIDriver` object has `storageCapacity: true`, and the driver publishes `CSIStorageCapacity` objects. Each of these states, for one class and one group of nodes, how much is free.

A node passes if one matching object has `maximumVolumeSize`, or `capacity` when the first is not set, of at least the requested size. If no object matches the node, there is no capacity.

The check is simple, and the documentation says so:

- **It can be out of date.** The driver has the last word. If it answers "full", the node choice is reset and the pod is scheduled again.
- **Each claim is checked alone.** Two claims of 60 GiB both fit into 100 GiB of free space (derived from `hasEnoughCapacity` in `binder.go`).
- **A pod with several volumes can get stuck.** One volume is created, and then there is no room beside it for the second. The first volume pins the pod. Somebody must add capacity or delete the first claim.

**Scoring.** With the feature gate `StorageCapacityScoring` (beta, on by default since v1.37), the scheduler also prefers some nodes. By default it prefers the node with the most free storage relative to the request. KEP-4049 gives the reason: to leave room for volumes to grow. The curve can be changed with `shape` in `VolumeBindingArgs`.

## Deleting: what happens to the data

### Reclaim policies

When the claim is gone, the PV controller sets the volume to `Released` and applies `persistentVolumeReclaimPolicy`:

| Policy | What happens | Default for |
|---|---|---|
| `Delete` | The disk and the PV are deleted | Dynamically provisioned volumes (from the class) |
| `Retain` | Nothing. PV and disk stay, with the data. | PVs you create yourself |
| `Recycle` | Runs a pod with `rm -rf` on the volume and makes it `Available` again. Deprecated, only for `nfs` and `hostPath`. | Nothing |

Before it releases a volume, the controller asks the API server directly whether the claim is really gone. It does not trust its cache here, because a wrong answer would destroy data.

For CSI volumes, the external provisioner deletes the disk. It acts when three things are true: the volume belongs to its driver, the phase is `Released`, and the policy is `Delete`. If the driver has an attach step, it also waits until the volume is detached from all nodes. It retries for ever, starting at 1 second and slowing down to 5 minutes.

> [!danger] Changing a released volume from `Retain` to `Delete` destroys the disk at once
> The conditions for deletion are then all true (derived from `shouldDelete` in `sig-storage-lib-external-provisioner` v13.1.0). Look at the phase before you change the policy.

The policy on the PV counts, not the one on the class. You can change it on an existing PV at any time. For a volume with important data, do this before you touch the claim:

```bash
kubectl patch pv <pv-name> -p '{"spec":{"persistentVolumeReclaimPolicy":"Retain"}}'
```

### Protection finalizers

Finalizers make the order of deletions safe:

| Finalizer | On | Added by | Removed when |
|---|---|---|---|
| `kubernetes.io/pvc-protection` | PVC | Admission plugin `StorageObjectInUseProtection` | No scheduled pod refers to the claim |
| `kubernetes.io/pv-protection` | PV | Same plugin | The PV's phase is not `Bound` |
| `external-provisioner.volume.kubernetes.io/finalizer` | PV of a CSI driver with policy `Delete` | External provisioner | The disk has been deleted, or the policy is no longer `Delete` |
| `kubernetes.io/pv-controller` | PV created by an in-tree plugin, with policy `Delete` | PV controller | Same |
| `kubernetes.io/vac-protection` | VolumeAttributesClass | Same plugin as the first | No PV or PVC refers to it |

**A claim in use.** You delete a claim while a pod uses it. The claim gets a `deletionTimestamp`, `kubectl` shows `Terminating`, and nothing else happens. The pod keeps running. When the pod is gone, the protection controller removes the finalizer and the claim disappears. Three details:

- **A finished pod still counts.** The check looks for a pod object that has a node and names the claim. A `Completed` pod of a Job holds the claim until the pod itself is deleted.
- **A pod without a node does not count.** If it is scheduled later, the scheduler refuses it with `persistentvolumeclaim "orders-data" is being deleted`.
- **It cannot be undone.** Once deletion has started, the claim will go when the last pod goes. To keep the data, set the PV to `Retain` now, while the claim still exists.

Before it removes the finalizer, the controller lists the pods from the API server and not only from its cache, so that a pod created a moment ago is not missed.

**A volume in use.** Deleting a `Bound` PV waits in the same way until the claim is gone.

**Why the third finalizer exists.** Before it, the result depended on the order. If somebody deleted the PV first and the claim second, the PV object vanished, and nobody was left to delete the disk. It stayed in the storage system and cost money. Since v1.31 the finalizer keeps the PV until the disk is really gone (KEP-2644, stable since v1.33, the gate no longer exists).

### Using a retained volume again

A `Released` volume is not offered to other claims, because it still holds the data of the previous owner. The `claimRef` with the old UID remains. The documentation describes these ways out:

| Goal | Steps |
|---|---|
| Throw it away | Delete the PV, then clean and delete the disk by hand |
| Same data, claim with the same name | Clear only `claimRef.uid`. The volume becomes `Available`, reserved for that name. Create the claim with `volumeName`. |
| Same disk, new PV | Delete the PV and create a new one for the same disk |

Removing `claimRef` completely also works, but then **any** matching claim in the cluster can take the volume with its data. Clear only the UID, or set `claimRef` to the new claim, when the data matters.

## Phases and what they mean

**PersistentVolume**

| Phase | Meaning | Next |
|---|---|---|
| `Pending` | Just created. The PV controller has not looked at it yet. | `Available` or `Bound` |
| `Available` | Free, or reserved by name but not bound | `Bound` |
| `Bound` | Belongs to a claim | `Released` |
| `Released` | The claim is gone, the disk is not | Deleted, or stays with `Retain` |
| `Failed` | Automatic reclaim failed. The controller keeps trying. | |

**PersistentVolumeClaim**

| Phase | Meaning | Next |
|---|---|---|
| `Pending` | Not bound. The events say why. | `Bound` |
| `Bound` | Bound to `spec.volumeName` | `Lost`, or deleted |
| `Lost` | Was bound, and the volume has disappeared or belongs to another claim | |

`Terminating` is not a phase. `kubectl` prints it when the object has a `deletionTimestamp`. `pv.status.lastPhaseTransitionTime` tells you since when a volume has its phase, for example how long it has been `Released`.

With CSI drivers you rarely see `Failed`. A failed deletion leaves the volume `Released`, with `VolumeFailedDelete` events. `Failed` is set by the PV controller itself, for example when you give an `nfs` volume the policy `Delete`, which that type does not support.

**`Lost`** means that a bound claim points at a PV that no longer exists. Normal deletion cannot cause this, because of the finalizers. Somebody removed a finalizer by force, or a cluster backup was restored without its PVs. A pod with such a claim is not scheduled. If the disk still exists, create the PV again with the old name and a `claimRef` that includes the **UID** of the claim. The controller then returns the claim to `Bound` (derived from `syncBoundClaim`). A `claimRef` without the UID leaves it `Lost`.

### The `Unused` condition

Since v1.37 each bound claim has a condition `Unused` (feature gate `PersistentVolumeClaimUnusedSinceTime`, beta, on by default). `True` with the reason `NoPodsUsingPVC` means that no unfinished pod refers to it, and `lastTransitionTime` says since when. It is made for finding forgotten claims. Here, unlike in the deletion check, a pending pod counts as a user and a finished one does not.

## Growing a volume

### The normal case

You raise `spec.resources.requests.storage` on the claim. No new volume is created. The existing one is resized.

Conditions: the claim is `Bound`, its class has `allowVolumeExpansion: true`, and the driver supports it. The admission plugin `PersistentVolumeClaimResize` checks the first two and otherwise answers `only dynamically provisioned pvc can be resized and the storageclass that provisions the pvc must support resize`. Despite the text, it only looks at the class. A static volume in a class that allows expansion passes this check.

| Step | Who | What changes |
|---|---|---|
| 1 | You | `spec.resources.requests.storage: 20Gi` |
| 2 | External resizer (a CSI helper program) | Status: `allocatedResources.storage: 20Gi`, `allocatedResourceStatuses.storage: ControllerResizeInProgress`, condition `Resizing` |
| 3 | External resizer | Calls the driver, then sets the **PV's** `spec.capacity` to 20Gi |
| 4 | External resizer | If the node has work to do: `NodeResizePending` and condition `FileSystemResizePending`. If not, it goes to step 6. |
| 5 | kubelet on the pod's node | `NodeResizeInProgress`, grows the filesystem |
| 6 | kubelet or resizer | `status.capacity.storage: 20Gi`. The status entry and the conditions are removed. |

**Three sizes, three meanings.** `spec.resources.requests` is what you want. `pv.spec.capacity` is the size of the disk. `pvc.status.capacity` is what the pod can use. In the middle of an expansion they differ.

Step 5 needs a pod that uses the claim read-write. Without one, the expansion waits at `FileSystemResizePending` until a pod starts. If the filesystem supports it, a running pod sees the new size without a restart. Kubernetes can grow XFS, Ext3 and Ext4.

The PV controller plays no part. `kube-controller-manager` only records an `ExternalExpanding` event on the claim that says `waiting for an external controller to expand this PVC`.

> [!warning] Do not edit `spec.capacity` of the PV
> If PV and claim show the same size, Kubernetes concludes that the volume has already been resized, and never resizes it. This is documented.

### When expansion fails

You ask for more than the storage can give. Since v1.34 the recovery is stable, always on, and needs no administrator: **lower the request** to a size that is possible. The new value must be larger than `status.capacity`. Equal is refused too, with `field can not be less than status.capacity`. Shrinking a real volume is never possible.

| `allocatedResourceStatuses.storage` | Meaning | What a new, lower request does |
|---|---|---|
| `ControllerResizeInProgress` | The driver is working, or its answer is unknown | After a final error, it is used on the next try. After a timeout, the old target must succeed or fail first. |
| `ControllerResizeInfeasible` | The driver said no for good | Used on the next try |
| `NodeResizePending`, `NodeResizeInProgress` | The disk has grown, the filesystem has not | The step on the node finishes first |
| `NodeResizeInfeasible` | The node cannot finish it | The resizer checks again and hands it back to the node |

(Derived from `expandAndRecover` in `kubernetes-csi/external-resizer` v2.3.1.) Errors also appear as the conditions `ControllerResizeError` and `NodeResizeError`.

**Why `allocatedResources` exists.** Without it, a user could ask for 500 GiB, let the storage grow, and lower the request to 20 GiB, so that quota counts only 20. KEP-1790 describes this abuse. So quota counts the **larger** of `spec.resources.requests` and `status.allocatedResources`, and only the resizer lowers the second value. The third worked example shows the numbers.

The older way needs an administrator: set the PV to `Retain`, delete the claim, clear `claimRef`, create the claim again with a smaller size and `volumeName`, and restore the policy. It is still documented, and it interrupts the application.

## Changing performance: VolumeAttributesClass

A StorageClass cannot be changed, and a claim cannot move to another one. But disks often have settings that can be changed while in use, such as IOPS and throughput. A VolumeAttributesClass (VAC) describes such a set. It has been stable since v1.34, and the gate has been locked on since v1.36. It works only with CSI drivers that implement it.

```yaml
apiVersion: storage.k8s.io/v1
kind: VolumeAttributesClass
metadata:
  name: silver
driverName: csi.storage.example.com
parameters:
  iops: "3000"
---
apiVersion: storage.k8s.io/v1
kind: VolumeAttributesClass
metadata:
  name: gold
driverName: csi.storage.example.com
parameters:
  iops: "10000"
```

You set `volumeAttributesClassName` on the claim and change it later from `silver` to `gold`. The external resizer calls the driver, and then writes the new name to the PV and to `status.currentVolumeAttributesClassName` of the claim.

| | StorageClass | VolumeAttributesClass |
|---|---|---|
| Used | Once, at creation | At creation and at any later change |
| Name on the claim | Fixed | Can be changed |
| Contents of the class | Parameters are fixed | Fixed. Create a new class instead. |

`status.modifyVolumeStatus` shows the progress: `Pending` (the class does not exist), `InProgress`, or `Infeasible` (the driver rejected the parameters). In the last case, choose another class or go back to the previous one. Once a class has been applied, you can switch, but not return to "none".

Two side effects: the name takes part in matching, so a static PV and its claim must have the same one or none. And `kubectl get pvc` shows the name you asked for, not the one that is active.

## Local persistent volumes

A `local` volume is a disk, partition or directory of one node, represented by a PV. It gives the speed of a local disk, and it ties the data to one machine.

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: local-nvme
provisioner: kubernetes.io/no-provisioner
volumeBindingMode: WaitForFirstConsumer
---
apiVersion: v1
kind: PersistentVolume
metadata:
  name: node-a-disk1
spec:
  capacity:
    storage: 100Gi
  accessModes:
    - ReadWriteOnce
  persistentVolumeReclaimPolicy: Retain
  storageClassName: local-nvme
  local:
    path: /mnt/disks/disk1
  nodeAffinity:
    required:
      nodeSelectorTerms:
        - matchExpressions:
            - key: kubernetes.io/hostname
              operator: In
              values:
                - node-a
```

- **`nodeAffinity` is required.** The API server rejects a `local` PV without it. That is the difference from `hostPath`: the scheduler knows where the data is. With `hostPath`, a pod that moves to another node finds an empty or different directory.
- **`WaitForFirstConsumer` matters here.** With `Immediate`, the claim could take a disk on a node where the pod does not fit.
- **There is no dynamic provisioning** for the `local` type. Somebody creates the PVs. The project `sig-storage-local-static-provisioner` (v2.10.0) can do it: it creates a PV for each disk it finds in a directory, and cleans up and recreates it after release. Some CSI drivers provision node-local storage dynamically. Those are ordinary CSI volumes.
- **When the node dies, the pod waits.** Its volume accepts only that node. The pod stays `Pending` until the node returns, or until you delete the claim, and with it give up the data. If a node is gone for good, delete the claim and then the pod, so that a new claim can bind elsewhere. For a StatefulSet, the controller creates the new claim.

Use it for software that replicates its data itself and can lose one member.

## Limiting what a namespace can use

ResourceQuota can limit `requests.storage`, `persistentvolumeclaims`, and both per class, for example `fast.storageclass.storage.k8s.io/requests.storage`. A quota can also be scoped to a VolumeAttributesClass. A LimitRange of type `PersistentVolumeClaim` sets a minimum and maximum size per claim. Quota counts what claims request, not what the bound volume really has. PVs are not counted at all.

## Worked examples

> [!info] How these examples were built
> All five are illustrative. They were worked out by hand from the v1.38.0 source and the sidecar versions named in this file. Nothing was run on a cluster.

### 1. Which volume does the claim get?

The claim asks for 10Gi, `ReadWriteOnce`, class `manual`, mode `Filesystem`. These volumes exist:

| PV | Size | Modes | Class | Mode | Phase | Candidate? |
|---|---|---|---|---|---|---|
| `pv-a` | 20Gi | RWO | `manual` | Filesystem | Available | Yes |
| `pv-b` | 12Gi | RWO, ROX | `manual` | Filesystem | Available | Yes |
| `pv-c` | 10Gi | RWO | none | Filesystem | Available | No, class |
| `pv-d` | 8Gi | RWO | `manual` | Filesystem | Available | No, too small |
| `pv-e` | 15Gi | RWO | `manual` | Filesystem | Released | No, reserved for a deleted claim |
| `pv-f` | 10Gi | RWO | `manual` | Block | Available | No, volume mode |

**If `manual` binds immediately**, the PV controller searches the group `RWO` first. It has one candidate, `pv-a`. The search ends there. The claim gets **20Gi**, although `pv-b` is smaller.

**If `manual` uses `WaitForFirstConsumer`**, the scheduler puts all volumes of the class in one list and takes the smallest that fits the node. If both are reachable from the node, the claim gets `pv-b`, **12Gi**.

In both cases `status.capacity` shows the size of the volume. The 10Gi stay only in the request.

### 2. A new zonal volume with `WaitForFirstConsumer`

The manifests are those from the beginning of this file. Nodes: `n1` in zone a (no free CPU), `n2` in zone b.

| Step | Component | Change |
|---|---|---|
| 1 | API server | Stores claim `orders-data`: `Pending`, finalizer `pvc-protection` |
| 2 | PV controller | Class waits for a consumer. Event `WaitForFirstConsumer`. |
| 3 | API server | Stores pod `orders-db`, without a node |
| 4 | Scheduler, Filter | `n1` fails on CPU. `n2`: no free PV of class `fast`, but it can be provisioned. |
| 5 | Scheduler, Reserve | Remembers `orders-data` for `n2`, in memory |
| 6 | Scheduler, PreBind | Claim: annotation `selected-node: n2`. Starts to poll once per second. |
| 7 | PV controller | Claim: annotation `storage-provisioner: csi.storage.example.com`. Event `ExternalProvisioning`. |
| 8 | External provisioner | Calls `CreateVolume` with zone b as the preferred topology. Creates PV `pvc-<uid>` with `claimRef`, `nodeAffinity` for zone b and its finalizer. |
| 9 | PV controller | PV status `Bound`; claim `volumeName` and `bind-completed`; claim status `Bound` |
| 10 | Scheduler | Next poll: fully bound, zone fits. Binds the pod to `n2`. |
| 11 | kubelet on `n2` | Waits for the volume to be attached, mounts it, starts the container |

With `Immediate`, step 8 would have come before step 3. The driver could have picked zone a, and the pod could not have run on either node.

### 3. A typo in an expansion, and quota

The namespace has a quota of `requests.storage: 600Gi` and one claim of 10Gi. The user wants 50Gi and types 500Gi. The storage has room for 100Gi.

| Step | `spec` request | `allocatedResources` | Status entry | `status.capacity` | Quota used |
|---|---|---|---|---|---|
| Start | 10Gi | not set | none | 10Gi | 10Gi |
| User sets 500Gi | 500Gi | not set | none | 10Gi | 500Gi |
| Resizer starts | 500Gi | 500Gi | `ControllerResizeInProgress` | 10Gi | 500Gi |
| Driver: out of range | 500Gi | 500Gi | `ControllerResizeInfeasible` | 10Gi | 500Gi |
| User sets 50Gi (allowed, 50 > 10) | 50Gi | 500Gi | `ControllerResizeInfeasible` | 10Gi | max(50, 500) = **500Gi** |
| Resizer tries again | 50Gi | 50Gi | `ControllerResizeInProgress` | 10Gi | 50Gi |
| Disk has grown | 50Gi | 50Gi | `NodeResizePending` | 10Gi | 50Gi |
| kubelet is done | 50Gi | 50Gi | none | 50Gi | 50Gi |

The quota falls only when the resizer has accepted the new target. If the driver had timed out instead of refusing, the resizer would go on trying 500Gi, because the disk might already be growing.

A request of 10Gi in the fifth row would be refused: it must be larger than `status.capacity`.

### 4. Volume deleted before the claim

A claim is bound to a dynamically provisioned CSI volume with policy `Delete`. An administrator deletes the PV first.

1. The PV gets a `deletionTimestamp`. Two finalizers hold it: `pv-protection` and the provisioner's. The pod keeps running.
2. The user deletes the pod and then the claim. The claim's finalizer is removed, and the claim is gone.
3. The PV controller finds no claim and sets the PV to `Released`.
4. The PV protection controller sees a phase other than `Bound` and removes `pv-protection`. The PV still exists because of the second finalizer.
5. The provisioner sees `Released` and `Delete`, waits for the detach, and deletes the disk. Then it removes its finalizer, and the PV disappears.

Without the second finalizer, the PV would have vanished at step 4, and the disk would have been orphaned.

### 5. Capacity filter and score

Class `local-csi` uses capacity tracking. A pod has one waiting claim of 50Gi. Utilization is requested × 100 / capacity, rounded down. With the default curve, the score is 100 minus utilization.

| Node | Free | Filter | Utilization | Score of `VolumeBinding` |
|---|---|---|---|---|
| `n1` | 40Gi | Rejected: `node(s) did not have enough free storage` | | |
| `n2` | 100Gi | Passes | 50 | 50 |
| `n3` | 200Gi | Passes | 25 | 75 |

Other plugins add their scores, so `n3` is preferred but not certain.

Now the pod has **two** claims of 60Gi. On `n2`, each one alone fits into 100Gi, so the node passes the filter, although 120Gi are needed. The score adds the two: 120 of 100 counts as full, score 0. On `n3`, 120 of 200 is 60, score 40. So the score usually saves you. If `n3` is excluded for another reason, the pod goes to `n2`, one volume is created, and the second one fails.

## Good practice

- **Use `WaitForFirstConsumer` for zonal and node-local storage.** *Documented* as the solution for topology-constrained storage.
- **Mark exactly one class as default.** *Documented.* More than one is meant for a migration.
- **Name the class in important manifests.** *Rule of thumb*: a default can differ between clusters and change over time. To test, apply the manifest in a cluster with another default.
- **Use `Retain` for data you cannot rebuild.** *Rule of thumb*: a forgotten disk costs money, a deleted one costs data. Then somebody must look for `Released` volumes regularly. Test it by deleting a test claim and following the disk. `Retain` is not a backup. For a class that several tenants share, the documentation recommends `Delete` instead, so that a volume cannot be reused across namespaces with its old data ([[11 - Multi-Tenancy]]).
- **Use `ReadWriteOncePod` for single-writer software** if your driver supports it. *Documented* for production use, on the StatefulSets page.
- **Set `allowVolumeExpansion: true` before you need it.** *Rule of thumb*: the field can be changed later, but the moment when a disk is full is a bad time to find out that the driver cannot do it. Test an expansion with a running pod once per class.
- **Leave PVs out of application packages.** *Documented*: ship the claim, and let the user choose the class. Users may not have the right to create PVs.
- **Restrict who may create PVs.** *Documented* in the RBAC Good Practices page, because of `hostPath`.
- **Limit storage per namespace and class** with a ResourceQuota. *Documented.*
- **Watch the fill level.** *Rule of thumb*: a full filesystem stops most databases, and Kubernetes does not grow a volume by itself. The kubelet exposes `kubelet_volume_stats_available_bytes` and `kubelet_volume_stats_capacity_bytes` per claim (alpha metrics), if the driver reports them ([[02 - Metrics and Monitoring]]).
- **Never remove a protection finalizer to "unstick" an object** before you know what it is waiting for. *Rule of thumb*: the finalizer is the message, not the fault. The cost of removing it is an orphaned disk or a pod that writes to a volume nobody tracks.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Claim `Pending`, event `WaitForFirstConsumer` | Normal. No pod uses the claim yet. | Create the pod. If a pod exists, check whether it sets `nodeName`. |
| Claim `Pending`, event `FailedBinding`, `no persistent volumes available for this claim and no storage class is set` | No default class, and no free PV without a class. Or the claim has `storageClassName: ""`. | Mark a default (fills unset claims only), or create a PV. For `""`, create the claim again with a class. |
| Claim `Pending`, event `ProvisioningFailed`, class "not found" | Typo in the class name, or the class was deleted | Create the class, or create the claim again |
| Claim `Pending`, only `ExternalProvisioning` events | The provisioner is not running, or its name differs from the class's `provisioner` | Check the driver's controller pod and its logs |
| Claim `Pending`, `ProvisioningFailed`, `claim Selector is not supported` | A `selector` on a claim that needs provisioning | Remove the selector |
| Claim `Pending`, event `VolumeMismatch`, `Cannot bind to requested volume "...": storageClassName does not match` | `volumeName` is set, but the default class was added to the claim | Write `storageClassName` in the claim exactly as on the PV, also when it is `""` |
| A free PV exists, but the claim ignores it | One rule fails: often class, an access mode, or a leftover `claimRef` | Compare line by line with the matching table |
| Pod `Pending`, `node(s) didn't match PersistentVolume's node affinity` | The volume is in another zone or on another node | Free capacity there. Use `WaitForFirstConsumer` for new volumes. |
| Pod `Pending`, `node(s) didn't find available persistent volumes to bind` | No matching PV for these nodes and no provisioner. Or `selected-node` points to another node. | Look at the claim's annotations, the free PVs and their `nodeAffinity` |
| Pod `Pending`, `pod has unbound immediate PersistentVolumeClaims` | The claim itself has a problem | Debug the claim, not the pod |
| Pod `ContainerCreating`, `FailedAttachVolume`, `Volume is already used by pod(s) ...` | RWO volume attached to another node | Stop the other pod. Use `strategy: Recreate` or a StatefulSet. |
| Claim `Terminating` for a long time | A pod still refers to it, perhaps a `Completed` one | `kubectl describe pvc` lists the pods under `Used By`. Delete them. |
| PV `Released`, not deleted, policy `Delete` | The provisioner is gone, the volume is still attached, or the storage refuses | Read the PV's events. Do not uninstall a driver before its volumes are deleted. |
| PV `Released`, new claim does not take it | Policy `Retain`: the old `claimRef` is still there | Clear `claimRef.uid` for the same claim name, or reuse it as described above |
| Claim edit refused: `spec is immutable after creation except resources.requests and volumeAttributesClassName for bound claims` | Class, modes or another fixed field was changed | Create a new claim and copy the data |
| Expansion stops at `FileSystemResizePending` | No running pod uses the claim read-write, or the filesystem cannot grow while mounted | Start or restart the pod |
| Event `VolumeResizeFailed`, `only supports offline expansion and volume is currently in-use` | The driver cannot expand a volume that is in use | Stop the pods that use the claim, wait for the expansion, start them again |
| Pod of a dead node stays `Pending`, `local` volume | The volume accepts only that node | Bring the node back, or delete claim and pod and accept the loss |

## Debugging

Go from the claim to the volume to the pod. The first event on the claim usually names the component that is waiting.

```bash
kubectl -n shop get pvc orders-data
kubectl -n shop describe pvc orders-data
kubectl get storageclass
kubectl get pv
kubectl describe pv <pv-name>
```

1. **Is the claim bound?** If it is `Bound` and the pod does not start, the problem is attach or mount: continue in [[03 - CSI and How Storage Drivers Work]].
2. **How far did the claim get?** The annotations are the progress report:

| On the claim | Who wrote it | If the next one is missing, look at |
|---|---|---|
| Nothing, class waits | | The pod and the scheduler |
| `volume.kubernetes.io/selected-node` | Scheduler | PV controller |
| `volume.kubernetes.io/storage-provisioner` | PV controller | External provisioner and the driver |
| `spec.volumeName` and `pv.kubernetes.io/bind-completed` | PV controller | Volume binding is finished |

```bash
kubectl -n shop get pvc orders-data -o jsonpath='{.metadata.annotations}'
```

3. **Is a volume free?** `kubectl get pv` shows the class, the modes, the phase and the claim. Look at `CLAIM` for a leftover reservation.
4. **Where is the volume?**

```bash
kubectl get pv <pv-name> -o jsonpath='{.spec.nodeAffinity}'
kubectl get nodes -L topology.kubernetes.io/zone
```

5. **Is an expansion or change in progress?**

```bash
kubectl -n shop get pvc orders-data -o jsonpath='{.spec.resources.requests.storage} {.status.capacity.storage} {.status.allocatedResourceStatuses}'
kubectl -n shop get pvc orders-data -o jsonpath='{.spec.volumeAttributesClassName} {.status.currentVolumeAttributesClassName} {.status.modifyVolumeStatus}'
```

6. **Does the cluster have a wider problem?** `kube-controller-manager` counts bound and unbound claims in `pv_collector_bound_pvc_count` and `pv_collector_unbound_pvc_count`, by namespace and class (alpha metrics). Many unbound claims of one class point to its driver.

The controller's logs at verbosity 4 name every decision for a claim. On a managed control plane you may not have them. The events and annotations then have to do.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Pre-bound volumes | Persistent Volumes, "Reserving a PersistentVolume": class, access modes and size are still checked | True if only the claim points to the volume. If `claimRef` already names the claim and the claim has `volumeName`, nothing is checked. If only `claimRef` is set, the class is not checked. (`syncUnboundClaim` in `pkg/controller/volume/persistentvolume/pv_controller.go`, `FindMatchingVolume` in `pv_helpers.go`) | Compare size and class yourself |
| Retroactive default class | Same page and Storage Classes: claims with "an empty value" **or** no key are updated. The next sentence says that `""` is not updated. | Only claims without the field, and without the old annotation, are updated (`PersistentVolumeClaimHasClass`) | `""` is a decision and is never changed |
| When the default is assigned | Same pages: when a default becomes available, existing claims are updated | A free volume without a class is taken first. The default is assigned only if there is none (`syncUnboundClaim`). | An unset claim can bind to an old volume without a class |
| `lastPhaseTransitionTime` | Persistent Volumes, "Phase transition timestamp": an "alpha" field | Stable since v1.31. The feature gate no longer exists. | Always present |
| Phase `Failed` | Persistent Volumes, "Phase": the volume has failed its automated reclamation | The PV controller sets it for in-tree plugins. The external provisioner (library v13.1.0, `deleteVolumeOperation`) only records an event, and the phase stays `Released`. | Alert on old `Released` volumes with policy `Delete`, not only on `Failed` |
| Internal provisioners | Storage Classes, "Provisioner": Azure File, Portworx and vSphere have an internal one | `kube-controller-manager` contains no provisioner for them (`cmd/kube-controller-manager/app/plugins.go`). Their names are redirected to CSI drivers. | Install the CSI driver |

## Checklist

- [ ] Every class for zonal or local storage uses `WaitForFirstConsumer`.
- [ ] Exactly one StorageClass is marked as default, on purpose.
- [ ] The reclaim policy of each class was chosen, not inherited.
- [ ] Volumes with important data have `Retain` on the PV, and there is a backup.
- [ ] Single-writer software uses `ReadWriteOncePod`, or the risk of two pods on one node is accepted.
- [ ] No manifest combines `nodeName` with a waiting claim.
- [ ] Static pairs set `volumeName`, `claimRef` and an explicit `storageClassName`, and size and class were compared by hand.
- [ ] Expansion was tested once per class with a running pod.
- [ ] Fill level, unbound claims and old `Released` volumes are monitored.
- [ ] ResourceQuota limits storage per namespace.
- [ ] Only administrators and provisioners can create PersistentVolumes.
- [ ] There is a written procedure for a lost node with `local` volumes.

## Try it yourself

These need a throwaway cluster that you can afford to break, with a class that provisions dynamically.

1. **Watch the hand-over.** Goal: see each component act. Create a claim in a waiting class, watch its annotations and events, then create a pod. Write down which annotation appears when, and who wrote it.
2. **Predict the match.** Goal: practise the rules. Create four or five small PVs that differ in size, class, access modes and volume mode. Predict which one a claim takes, then check. Repeat with a class that waits.
3. **Stop a deletion.** Goal: understand finalizers. Delete a claim that a running pod uses. Observe the claim, the PV and the pod. Now make sure that the disk survives, before you delete the pod.
4. **Break and repair an expansion.** Goal: see the three sizes. Ask for a size that your storage must refuse, observe the status fields and the quota, and recover without deleting the claim.

## Sources

Kubernetes documentation (kubernetes.io):

- Persistent Volumes: `/docs/concepts/storage/persistent-volumes/`
- Storage Classes: `/docs/concepts/storage/storage-classes/`
- Volume Attributes Classes: `/docs/concepts/storage/volume-attributes-classes/`
- Dynamic Volume Provisioning: `/docs/concepts/storage/dynamic-provisioning/`
- Storage Capacity: `/docs/concepts/storage/storage-capacity/`
- Volume types reference: `/docs/reference/storage/volume-types/`
- Change the default StorageClass: `/docs/tasks/administer-cluster/change-default-storage-class/`
- Change the Reclaim Policy of a PersistentVolume: `/docs/tasks/administer-cluster/change-pv-reclaim-policy/`
- Change the Access Mode of a PersistentVolume to ReadWriteOncePod: `/docs/tasks/administer-cluster/change-pv-access-mode-readwriteoncepod/`
- Limit Storage Consumption: `/docs/tasks/administer-cluster/limit-storage-consumption/`
- StatefulSets: `/docs/concepts/workloads/controllers/statefulset/`
- Resource Quotas: `/docs/concepts/policy/resource-quotas/`
- Admission Controllers: `/docs/reference/access-authn-authz/admission-controllers/`
- Well-Known Labels, Annotations and Taints: `/docs/reference/labels-annotations-taints/`
- Role Based Access Control Good Practices: `/docs/concepts/security/rbac-good-practices/`

Kubernetes Enhancement Proposals:

- KEP-121: Local Persistent Volumes
- KEP-1472: Storage Capacity Constraints for Pod Scheduling
- KEP-1790: Recover from volume expansion failure
- KEP-2485: ReadWriteOncePod PersistentVolume AccessMode
- KEP-2644: Honor Persistent Volume Reclaim Policy
- KEP-3333: Retroactive default StorageClass assignment
- KEP-3751: Kubernetes VolumeAttributesClass and ModifyVolume
- KEP-3762: PersistentVolume last phase transition time
- KEP-4049: Storage Capacity Scoring of Nodes for Dynamic Provisioning
- KEP-5381: Mutable PersistentVolume Node Affinity
- KEP-5541: Report Last Used Time On a PVC

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `staging/src/k8s.io/api/core/v1/types.go`, `staging/src/k8s.io/api/storage/v1/types.go` (API types)
- `pkg/apis/core/validation/validation.go`, `pkg/apis/storage/validation/validation.go`, `pkg/apis/core/v1/defaults.go`, `pkg/apis/storage/v1/defaults.go`
- `pkg/controller/volume/persistentvolume/pv_controller.go`, `pv_controller_base.go`, `index.go`
- `staging/src/k8s.io/component-helpers/storage/volume/pv_helpers.go`, `helpers.go` (matching)
- `pkg/scheduler/framework/plugins/volumebinding/volume_binding.go`, `binder.go`, `scorer.go`
- `pkg/scheduler/framework/plugins/volumerestrictions/volume_restrictions.go`, `pkg/scheduler/framework/plugins/volumezone/volume_zone.go`
- `pkg/controller/volume/pvcprotection/`, `pkg/controller/volume/pvprotection/`, `pkg/controller/volume/vacprotection/`
- `pkg/controller/volume/expand/expand_controller.go`, `pkg/controller/volume/attachdetach/reconciler/reconciler.go`
- `pkg/volume/util/util.go`, `pkg/volume/util/operationexecutor/`, `pkg/kubelet/volumemanager/populator/desired_state_of_world_populator.go`
- `plugin/pkg/admission/storage/`, `pkg/quota/v1/evaluator/core/persistent_volume_claims.go`
- `pkg/features/kube_features.go`, `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`

Other projects:

- The GitHub repository `kubernetes-csi/external-provisioner` at tag v6.4.1: `README.md`, `pkg/controller/controller.go`, `pkg/controller/topology.go`
- The GitHub repository `kubernetes-sigs/sig-storage-lib-external-provisioner` at tag v13.1.0: `controller/controller.go`
- The GitHub repository `kubernetes-csi/external-resizer` at tag v2.3.1: `pkg/controller/`, `pkg/modifycontroller/`
- The GitHub repository `kubernetes-sigs/sig-storage-local-static-provisioner` at tag v2.10.0: `README.md`, `docs/`

## Self-check questions

1. A claim asks for 5Gi and gets bound to a volume of 100Gi. Why, and what does `status.capacity` show?
2. What is the difference between leaving `storageClassName` out and setting it to `""`?
3. A claim in a `WaitForFirstConsumer` class is `Pending`. A pod uses it and is `Pending` as well. The claim has the annotation `selected-node` but not `storage-provisioner`. Which component do you look at?
4. Two pods on the same node write to one `ReadWriteOnce` volume. Is something broken?
5. You delete a claim by mistake. Its pod is still running, and the policy of the PV is `Delete`. What do you do?
6. An expansion from 10Gi to 1000Gi was refused by the storage. Can you set the request to 10Gi, to 20Gi? What does quota count in the meantime?
7. Why does the PV controller write the PV before the PVC?
8. You uninstalled a CSI driver, and now several PVs with policy `Delete` stay in `Released`. Why, and why is removing the finalizer a bad idea?

> [!success]- Answers
> 1. Matching has only a lower limit. The smallest suitable volume wins, and here nothing smaller fitted. `status.capacity` shows 100Gi, the size of the volume.
> 2. Left out, the claim gets the default class, at creation or later when a default appears. With `""`, it only matches volumes without a class, is never provisioned, and is never changed.
> 3. The PV controller in `kube-controller-manager`. The scheduler has done its part, and the provisioner has not been asked yet.
> 4. No. `ReadWriteOnce` limits the volume to one node, not to one pod. Use `ReadWriteOncePod` for a single writer.
> 5. Set the PV's reclaim policy to `Retain` at once. The claim is held by `pvc-protection` while the pod exists. After the pod is gone, the claim disappears, the volume becomes `Released`, and the data stays. Then create a new claim for it.
> 6. 20Gi yes, 10Gi no: the new request must be larger than `status.capacity`. Quota counts the larger of the request and `allocatedResources`, so 1000Gi until the resizer has accepted the new target.
> 7. `claimRef` is a single slot on the volume, protected by `resourceVersion`, so only one claim can win it. If the claims were written first, two could name the same volume. After a crash, `claimRef` with its UID shows which binding must be finished.
> 8. The external provisioner was part of the driver, and it deletes the disks. Nobody else does. Removing the finalizer deletes only the PV object. The disk stays in the storage system, and the reference to it is lost.

**Next:** [[03 - CSI and How Storage Drivers Work]]
