#kubernetes #storage

# Volume Snapshots, Clones and Data Sources

> [!abstract] What you will learn
> - What the three snapshot kinds mean, who writes each field, and why they are custom resources and not part of Kubernetes itself.
> - How a snapshot is created, restored and deleted, step by step: which controller acts, which driver call it makes, and which finalizer or annotation protects the data meanwhile.
> - The difference between "cut" and "ready to use", and why it decides when you may resume the application.
> - How `dataSource` and `dataSourceRef` behave, including the two cases in which you silently get an empty volume.
> - How clones, volume populators, cross-namespace sources and group snapshots work, and what state each is in.
> - What crash-consistent and application-consistent mean, and what a snapshot really is on common storage systems.
> - Why a snapshot is not yet a backup, and how to find the step at which one is stuck.

## Summary

A **snapshot** is the content of a volume at one moment, kept by the storage system. A **clone** is a new volume that starts with the content of an existing one. Kubernetes does not copy any data itself. It records what you want in objects, and a storage driver that follows the **Container Storage Interface** (CSI, the standard API between Kubernetes and storage systems) does the work.

Snapshots use the same split as volumes ([[02 - Persistent Volumes, Claims and Storage Classes]]):

| For volumes | For snapshots | Scope | Meaning |
|---|---|---|---|
| PersistentVolumeClaim | `VolumeSnapshot` | Namespace | A user's request |
| PersistentVolume | `VolumeSnapshotContent` | Cluster | The real thing on the storage system |
| StorageClass | `VolumeSnapshotClass` | Cluster | How to make it, and what happens on deletion |

To use the data, you create a **new** claim that names the snapshot as its data source. Nothing in this API rolls an existing volume back.

Seven facts prevent most mistakes:

- **The snapshot kinds are an add-on.** Somebody must install the CustomResourceDefinitions (CRDs, which add new kinds to the API) and the snapshot controller. The driver must bring a sidecar container and support snapshots.
- **`creationTime` says that the snapshot was cut. `readyToUse` says that you can restore from it.** Minutes or hours can lie between the two.
- **With `deletionPolicy: Delete`, deleting the `VolumeSnapshot` destroys the snapshot.** Deleting the namespace does the same.
- **A plain snapshot is crash-consistent at best.** It looks like the disk after a power failure.
- **Two volumes that are snapshotted one after the other do not belong together.** Use a group snapshot, or stop the writes.
- **Use `dataSourceRef`, not `dataSource`.** A mistake in `dataSource` can be dropped without an error, and you get an empty volume.
- **Many snapshots live on the same storage system as the volume.** If that system is lost, so are they.

This text describes Kubernetes v1.38.0, external-snapshotter v8.7.1 (the snapshot controller, the `csi-snapshotter` sidecar and the CRDs), external-provisioner v6.4.1 and CSI specification v1.14.0. Where the text says "derived", I read the behaviour in the source code of these versions.

## The parts and who installs them

```mermaid
flowchart LR
  U["User"] --> VS["VolumeSnapshot"]
  VS --> SC["snapshot controller"]
  SC --> VSC["VolumeSnapshotContent"]
  VSC --> SS["csi-snapshotter sidecar"]
  SS --> D["CSI driver, controller service"]
  U --> PVC["PersistentVolumeClaim with dataSourceRef"]
  PVC --> EP["external-provisioner sidecar"]
  EP --> D
  D --> ST["Storage system"]
```

| Part | How many | Watches | Does | Installed by |
|---|---|---|---|---|
| Snapshot CRDs | Once per cluster | - | Add the kinds of `snapshot.storage.k8s.io/v1` | The distribution, says the documentation |
| Snapshot controller | Once per cluster, for all drivers | `VolumeSnapshot`, `VolumeSnapshotContent`, claims, volumes | Creates, binds and deletes contents. Copies status to the user's object | The distribution |
| `csi-snapshotter` sidecar | Once per driver | `VolumeSnapshotContent` of its own driver | Calls `CreateSnapshot`, `DeleteSnapshot`, `ListSnapshots` | With the driver |
| `external-provisioner` sidecar | Once per driver | Claims | Creates volumes, also from snapshots and claims | With the driver |

A **sidecar** here is a helper container in the pod of the driver's controller. It talks to the Kubernetes API on one side and to the driver, over a local socket, on the other ([[03 - CSI and How Storage Drivers Work]]).

**Why are they CRDs?** The announcement of the first version (Kubernetes blog, 2018) gives the reason: the project was moving away from kinds that are built into the API server, towards an API server that is independent of them. The consequence is that the Kubernetes components know almost nothing about snapshots. Outside of tests, the v1.38.0 code names the kind in one place, where a claim's data source is checked (derived from `pkg/api/persistentvolumeclaim/util.go`). In particular, the scheduler does not know where a snapshot can be used.

**Why two controllers?** Until the beta version, one sidecar did everything. KEP-177 (a KEP is a Kubernetes Enhancement Proposal) split it. The controller holds the logic that is common to all drivers and needs to see users' objects. The sidecar stays small: it reads contents and classes, and never the user's `VolumeSnapshot`. The API types state this as the reason why the status exists twice, in both objects.

A driver must report capabilities for all of this. They are part of the CSI specification:

| Capability | Allows |
|---|---|
| `CREATE_DELETE_SNAPSHOT` | Snapshots, and restoring from them. The specification requires both together |
| `LIST_SNAPSHOTS` | Looking up the state of an existing snapshot |
| `CLONE_VOLUME` | Clones |
| `CREATE_DELETE_GET_VOLUME_GROUP_SNAPSHOT` | Group snapshots |

> [!warning] A missing part fails quietly
> Without the CRDs, your manifest is rejected, which is clear. Without the snapshot controller, the `VolumeSnapshot` is stored and nothing ever happens. Without the sidecar, a content appears and stays without a status. No component reports the absence of another.

Volume snapshots are stable since Kubernetes 1.20 and there is no feature gate any more. The CRDs in v8.7.1 serve only `v1`. The old `v1beta1` is no longer served.

## The three kinds, field by field

### VolumeSnapshotClass

```yaml
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshotClass
metadata:
  name: fast-snap
  annotations:
    snapshot.storage.kubernetes.io/is-default-class: "true"
driver: csi.storage.example.com
deletionPolicy: Retain
```

- `driver` and `deletionPolicy` are required. `parameters` is optional and belongs to the driver.
- **The default is per driver.** If a `VolumeSnapshot` names no class, the controller finds the driver of the source volume, looks for the default class of that driver, and writes its name into `spec.volumeSnapshotClassName`. No default gives the error `cannot find default snapshot class`. Two defaults for one driver give `2 default snapshot classes were found`. This differs from StorageClasses, where the newest default wins.
- Parameters that begin with `csi.storage.k8s.io/` are for the sidecar and not for the driver. They name the Secrets that the driver needs, for example `csi.storage.k8s.io/snapshotter-secret-name` and `csi.storage.k8s.io/snapshotter-secret-namespace`. An unknown key with this prefix is an error.

> [!warning] The class decides the driver
> If you name a class explicitly, the controller takes the driver from the **class** and does not compare it with the driver of the volume (derived from `createSnapshotContent`). With the wrong class, another driver receives a volume ID that it does not know, or no sidecar feels responsible and nothing happens.

### VolumeSnapshot

```yaml
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshot
metadata:
  name: db-before-upgrade
  namespace: shop
spec:
  volumeSnapshotClassName: fast-snap
  source:
    persistentVolumeClaimName: data-db-0
```

`spec.source` holds exactly one of two fields, and neither can change later:

- `persistentVolumeClaimName`: take a new snapshot of this claim, in the same namespace. This is the *dynamic* way.
- `volumeSnapshotContentName`: use a snapshot that exists already. This is the *pre-provisioned* way.

| Status field | Meaning |
|---|---|
| `boundVolumeSnapshotContentName` | The content that belongs to this request |
| `creationTime` | When the storage system took the snapshot. Set means "cut" |
| `readyToUse` | `true` when a volume can be created from it |
| `restoreSize` | The smallest size of a volume restored from it, if the driver reports one |
| `error` | The last error, with time and message. Cleared when the snapshot becomes ready |
| `volumeGroupSnapshotName` | Set if it is a member of a group |

### VolumeSnapshotContent

For a dynamic snapshot, the controller writes this object. You only read it. Its name is `snapcontent-` plus the UID of the `VolumeSnapshot`. The UIDs and handles here are illustrative:

```yaml
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshotContent
metadata:
  name: snapcontent-72d9a349-aacd-42d2-a240-d775650d2455
spec:
  driver: csi.storage.example.com
  deletionPolicy: Retain
  volumeSnapshotClassName: fast-snap
  source:
    volumeHandle: vol-0a1b2c3d
  sourceVolumeMode: Filesystem
  volumeSnapshotRef:
    apiVersion: snapshot.storage.k8s.io/v1
    kind: VolumeSnapshot
    name: db-before-upgrade
    namespace: shop
    uid: 72d9a349-aacd-42d2-a240-d775650d2455
```

- `source` is again one of two: `volumeHandle` (the ID of the volume to snapshot) or `snapshotHandle` (the ID of an existing snapshot). Both are immutable.
- The ID of the finished snapshot is in `status.snapshotHandle`.
- `deletionPolicy` is copied from the class once. Later changes to the class have no effect on existing contents. You **can** change the field on the content itself, and this is the usual way to rescue a snapshot.
- `sourceVolumeMode` records whether the volume was `Filesystem` or `Block`.

**The binding is mutual**, as with volumes. The snapshot names the content in its status, and the content names the snapshot in `volumeSnapshotRef`. The API documentation tells every consumer to check both directions. Otherwise a user could point at a content that belongs to somebody else.

## Creating a snapshot, step by step

```mermaid
sequenceDiagram
  participant U as User
  participant A as API server
  participant C as Snapshot controller
  participant S as csi-snapshotter
  participant D as CSI driver
  U->>A: "POST VolumeSnapshot"
  A-->>C: "watch: new VolumeSnapshot"
  C->>A: "add finalizers to VolumeSnapshot and claim"
  C->>A: "POST VolumeSnapshotContent"
  C->>A: "VolumeSnapshot status: bound, readyToUse false"
  A-->>S: "watch: new content"
  S->>A: "annotate content: being created"
  S->>D: "CreateSnapshot(name, volume ID)"
  D-->>S: "snapshot ID, creation time, size, ready_to_use"
  S->>A: "content status, then remove annotation"
  A-->>C: "watch: content changed"
  C->>A: "VolumeSnapshot status: creationTime, readyToUse"
  C->>A: "remove finalizer from claim when ready"
```

**1. The API server** checks the object against the rules in the CRD ("exactly one source") and stores it.

**2. The snapshot controller finds the class.** It uses the named class or sets the default. This happens on every pass, before anything else.

**3. It protects the objects.** The `VolumeSnapshot` gets the finalizer `snapshot.storage.kubernetes.io/volumesnapshot-as-source-protection`. The source claim gets `snapshot.storage.kubernetes.io/pvc-as-source-protection`. A **finalizer** is an entry in the metadata that stops the API server from removing an object until somebody deletes the entry ([[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]]). A claim that is already being deleted cannot be snapshotted.

**4. It checks the source.** The claim must be `Bound`, claim and volume must point at each other, and the volume must be a CSI volume. Then it creates the `VolumeSnapshotContent` with the volume's ID, records the event `CreatingSnapshot`, and sets `boundVolumeSnapshotContentName` with `readyToUse: false`. At this moment, no snapshot exists.

**5. The controller adds a finalizer to the content**, `snapshot.storage.kubernetes.io/volumesnapshotcontent-bound-protection`. If the policy is `Delete`, the `VolumeSnapshot` also gets `volumesnapshot-bound-protection`.

**6. The sidecar takes over.** It handles only contents whose `spec.driver` is its own driver. It first sets the annotation `snapshot.storage.kubernetes.io/volumesnapshot-being-created: "yes"` on the content. Then it calls `CreateSnapshot` with the volume ID, the class parameters, the Secrets, and the name `snapshot-<UID of the VolumeSnapshot>`.

**7. The driver answers when the snapshot is cut.** The specification demands that the call blocks until then, and not longer. The answer carries the snapshot ID, the time, the size and `ready_to_use`. The sidecar writes them to the content's status and removes the annotation.

**8. The snapshot controller copies the status** to the `VolumeSnapshot`. It records `SnapshotCreated` when `creationTime` appears and `SnapshotReady` when `readyToUse` becomes `true`. On its next pass it removes the finalizer from the claim, unless another snapshot of the same claim is still not ready.

### Cut is not ready

Some systems must process the snapshot after the cut, for example upload it to object storage. The driver then returns success with `ready_to_use: false`. The sidecar repeats the same `CreateSnapshot` call until the answer changes. The specification makes this safe: the call is idempotent, so the same name never creates a second snapshot.

The pauses between the calls grow: 1 s, 2 s, 4 s and so on, up to 5 minutes (flags `--retry-interval-start` and `--retry-interval-max`). So a snapshot can be ready for some minutes before Kubernetes shows it. The first worked example calculates this.

This gives two different answers to "when is it done?":

| Question | Look at |
|---|---|
| May the application write again? | `status.creationTime` is set |
| May I delete the source claim, restore, or start a risky change? | `status.readyToUse` is `true` |

The specification says so explicitly: the application can be resumed ("thawed") when the snapshot is cut, without waiting for the upload.

### Why the annotation exists

Suppose that the call times out after 1 minute (flag `--timeout`). Does the snapshot exist? The sidecar cannot know. If the user deletes the `VolumeSnapshot` now and Kubernetes simply forgets it, a snapshot may remain on the storage system that nobody knows about, and that somebody pays for.

The annotation prevents this. It is written **before** the call and stays until there is a clear answer. While it is present, the sidecar does not delete anything. It keeps asking for the snapshot under the same name, learns its ID, and then deletes it properly.

The sidecar sorts errors into two groups (derived from `isCSIFinalError`):

| gRPC code from the driver | Meaning for the sidecar |
|---|---|
| `Canceled`, `DeadlineExceeded`, `Unavailable`, `ResourceExhausted`, `Aborted` | Not final. The snapshot may be in progress. The annotation stays |
| All others | Final. Nothing is in progress. The annotation is removed |

(gRPC is the remote call protocol that CSI uses.) In both cases the error appears in `status.error`, and **the sidecar tries again**. A final error does not mean that Kubernetes gives up. It never gives up, and the snapshot has no "failed" state. A tool that waits for `readyToUse` needs its own time limit.

> [!info] A snapshot taken late
> Because of the retries, a request that failed at 02:00 can succeed at 09:00, when somebody has repaired the driver. The data is then from 09:00. Compare `status.creationTime` with `metadata.creationTimestamp` if the moment matters.

### The source must not disappear

While the snapshot is not ready, the finalizer keeps the source claim. If you delete the claim, it stays `Terminating` until the snapshot is ready or deleted. With a long upload this can take hours. That is intended: the documentation gives possible data loss as the reason.

## Restoring: a new claim from a snapshot

```yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: data-db-restored
  namespace: shop
spec:
  storageClassName: fast
  accessModes:
    - ReadWriteOnce
  resources:
    requests:
      storage: 20Gi
  dataSourceRef:
    apiGroup: snapshot.storage.k8s.io
    kind: VolumeSnapshot
    name: db-before-upgrade
```

This is dynamic provisioning with one extra piece of information. The normal path is in [[02 - Persistent Volumes, Claims and Storage Classes]]. These are the additional steps:

1. **API server.** It copies `dataSourceRef` into `dataSource` and checks both (see the next section). It does **not** check that the snapshot exists. A claim may be created before its snapshot.
2. **PV controller.** It hands the claim to the provisioner of the StorageClass. With `WaitForFirstConsumer` this happens only when a pod uses the claim and the scheduler has chosen a node.
3. **external-provisioner** reads the `VolumeSnapshot` and its content and checks everything in the table below.
4. It adds its own finalizer to the snapshot, `provisioner.storage.kubernetes.io/volumesnapshot-as-source-protection`.
5. It calls `CreateVolume` with `volume_content_source` set to the snapshot ID.
6. It checks that the answer names a content source too. If not, the driver has ignored the request. The provisioner then deletes the new volume and fails. This is a guard against an empty volume.
7. It creates the PersistentVolume, which is bound to the claim, and removes its finalizer from the snapshot.

| Check in external-provisioner | Message in the event `ProvisioningFailed` (end of the text) |
|---|---|
| The snapshot exists | `error getting snapshot <name> from api server: ...` |
| It is not being deleted, unless this restore had started before | `snapshot <name> is being deleted` |
| It is bound, and the content points back | `snapshot <name> not bound`, or `... is bound to a different snapshot` |
| The content's driver is the provisioner of the StorageClass | `... is not handled by CSI driver of StorageClass <class>` |
| It is ready | `snapshot <name> is not Ready` |
| The requested size is at least `restoreSize` | `requested volume size ... is less than the size ... for the source snapshot <name>` |
| The volume mode is the same, or a change is allowed | `requested volume ... modifies the mode of the source volume but does not have permission to do so` |

Each failure is retried. A claim that waits for a snapshot to become ready is therefore normal, not broken.

What may differ from the source: the name, the StorageClass (if it has the same driver), the access modes and a larger size. For a larger size the provisioner only logs that the volume plugin has to handle the expansion. Check that the filesystem has really grown.

> [!warning] The scheduler does not know where the snapshot is
> If your storage can use a snapshot only in one zone, the scheduler can still choose a node in another zone, and `CreateVolume` fails. The documentation describes the fix, an alpha feature called `VolumeSnapshotTopology`. The gate does not exist in the releases described here (see the differences table below). Until then, restrict the pod, or use a StorageClass with `allowedTopologies`.

### Volume mode: a security check

A `Block` volume gives a pod the raw device. A user could write a deliberately damaged filesystem to it, take a snapshot, and restore it as `Filesystem`. The node's kernel would then mount it. KEP-3141 describes this as a way to attack a kernel bug.

So a changed mode is refused. A trusted user can allow it on the content:

```yaml
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshotContent
metadata:
  name: imported-db
  annotations:
    snapshot.storage.kubernetes.io/allow-volume-mode-change: "true"
spec:
  driver: csi.storage.example.com
  deletionPolicy: Retain
  source:
    snapshotHandle: snap-0f9e8d7c
  sourceVolumeMode: Filesystem
  volumeSnapshotRef:
    name: imported-db
    namespace: shop
```

Backup programs need this: they restore a `Filesystem` snapshot as `Block` to copy it efficiently. The protection rests on access rights: normal users must not be able to write `VolumeSnapshotContent` objects. If `sourceVolumeMode` is missing, the mode counts as unknown and is not compared. Always set it on contents that you write by hand.

## dataSource and dataSourceRef

A claim has two fields for the same purpose. `dataSource` is older and accepts only snapshots and claims. It has always *ignored* everything else, and this could not be changed without breaking old manifests. KEP-1495 therefore added `dataSourceRef`, which never ignores anything.

The API server compares and copies them when it stores the claim (derived from `pkg/api/persistentvolumeclaim/util.go` and `pkg/apis/core/validation/validation.go`):

| You set | Result |
|---|---|
| `dataSource`: a claim or a snapshot | Accepted. Copied to `dataSourceRef` |
| `dataSource`: anything else | **Dropped without an error. The volume will be empty** |
| `dataSourceRef`: a claim, or any kind with an API group | Accepted. Copied to `dataSource` |
| `dataSourceRef`: a core kind other than a claim | Rejected: `must be 'PersistentVolumeClaim' when referencing the default apiGroup` |
| Both, equal | Accepted |
| Both, different | Rejected: `must match dataSourceRef` |
| `dataSourceRef` with `namespace`, feature gate off (the default) | **The whole field is dropped. The volume will be empty** |
| `dataSourceRef` with `namespace`, feature gate on | Accepted. `dataSource` stays empty and must not be set |

Neither field can be changed later.

> [!danger] Two ways to an empty volume
> **A forgotten `apiGroup`.** `dataSource: {kind: VolumeSnapshot, name: db-before-upgrade}` refers to a core kind that does not exist, so it is dropped. The claim becomes `Bound`, the database starts on an empty disk, and everything looks healthy. With `dataSourceRef`, the same mistake is an error.
>
> **A `namespace` in `dataSourceRef`** without the alpha feature gate. The request succeeds and the reference is gone.
>
> After each restore, read the claim back: `kubectl get pvc data-db-restored -n shop -o jsonpath='{.spec.dataSourceRef}'`. An empty result means an empty volume.

There is a third, rarer way. The PV controller does not look at the data source when it searches for an existing volume (derived from `FindMatchingVolume`). If a free, statically created PV has the same class and fits, the claim can be bound to it, and nothing is restored. Give classes for static volumes names of their own.

## Cloning a volume

A clone needs no snapshot object. The data source is another claim in the same namespace:

```yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: data-db-test
  namespace: shop
spec:
  storageClassName: fast
  accessModes:
    - ReadWriteOnce
  resources:
    requests:
      storage: 20Gi
  dataSourceRef:
    kind: PersistentVolumeClaim
    name: data-db-0
```

The path is the same as for a restore, with these differences:

- The driver needs the capability `CLONE_VOLUME`. A driver can support snapshots and not clones, or the reverse.
- external-provisioner sends the source's **volume ID**, not a snapshot ID.
- The source must be `Bound` and must belong to the driver of the new claim's StorageClass. The class itself may be another one.
- The size must be at least that of the source, and the volume mode must be the same. There is no annotation to allow a mode change.
- The source claim gets the finalizer `provisioner.storage.kubernetes.io/cloning-protection`. It is removed only when the source claim is being deleted and no clone of it is `Pending` any more. Seeing it on a claim long after the clone is finished is normal.

Cloning is stable since Kubernetes 1.18.

**In use or not?** The documentation says that the source must be "bound and available (not in use)". Follow it: a clone of a volume that is being written to is at best crash-consistent, and a driver may refuse it.

**Snapshot or clone?** The result of a restore and of a clone is the same: an independent volume. The documentation says that source and clone can be changed or deleted without affecting each other.

| | Snapshot, then restore | Clone |
|---|---|---|
| Keeps a fixed moment for later | Yes | No, the moment is the time of provisioning |
| Many copies of the same state | Yes | Each clone has its own moment |
| Objects to manage | Three | One |
| Typical use | Before a risky change, as a step of a backup | A test copy, a copy to debug |

With a clone you cannot choose the moment exactly. Under `WaitForFirstConsumer`, it is made when the first pod needs it.

## Deleting a snapshot

```mermaid
sequenceDiagram
  participant U as User
  participant A as API server
  participant C as Snapshot controller
  participant S as csi-snapshotter
  participant D as CSI driver
  U->>A: "DELETE VolumeSnapshot"
  Note over A: "deletionTimestamp set, finalizers keep the object"
  C->>A: "annotate content: being deleted"
  C->>A: "DELETE content (policy Delete only)"
  A-->>S: "watch: content is terminating"
  S->>D: "DeleteSnapshot(snapshot ID)"
  D-->>S: "OK"
  S->>A: "clear snapshotHandle, remove finalizer from content"
  A-->>C: "watch: content is gone"
  C->>A: "remove finalizer from VolumeSnapshot"
```

Before the first write, the controller checks two things. If one is true, it records the event `SnapshotDeletePending` and tries again later:

- **A claim that names the snapshot is still `Pending`.** This includes a claim with `WaitForFirstConsumer` that no pod uses. Such a forgotten claim blocks the deletion for as long as it exists.
- **The snapshot belongs to a group** that still exists. Then only the whole group can be deleted.

With `Delete`, both objects vanish only after the driver has confirmed. If the driver fails, the content shows the event `SnapshotDeleteError`, both objects stay `Terminating`, and the sidecar repeats the call. With `Retain`, the `VolumeSnapshot` goes at once, and the content and the real snapshot stay.

**What if you delete the content first?** It becomes `Terminating` and stays. The sidecar acts only if the annotation `volumesnapshot-being-deleted` is present, and the controller sets it only when the *VolumeSnapshot* is being deleted. The finalizer protects the snapshot against a wrong `kubectl delete`. The deletion cannot be withdrawn, though: the content goes when the `VolumeSnapshot` goes.

A related safety rule is written in the controller's source: if a content's `VolumeSnapshot` is *missing*, the controller does **not** delete anything. Somebody may have copied the manifests to another cluster. A wrong guess would destroy the data.

| You delete | Policy `Delete` | Policy `Retain` |
|---|---|---|
| The `VolumeSnapshot` | Content and real snapshot are deleted | Content and real snapshot stay |
| The namespace | The same, for every snapshot in it | The same |
| The source claim | The snapshot object stays. The real one depends on the storage | The same |
| A content that was kept | - | The object goes, the real snapshot stays, unknown to Kubernetes |
| The class | Nothing. New snapshots with this class fail | Nothing. New snapshots with this class fail |

> [!danger] A namespace takes its snapshots with it
> `VolumeSnapshot` is a namespaced object. `kubectl delete namespace shop` deletes the claims **and** their snapshots. With the policy `Delete` in both classes, the data and its copies are gone in one command. Use `Retain` for snapshots that protect against mistakes.

> [!tip] Rescue a snapshot from deletion
> The policy that counts is the one on the content. Change it **before** the deletion: `kubectl patch volumesnapshotcontent <name> --type merge -p '{"spec":{"deletionPolicy":"Retain"}}'`.

**Snapshots and the source volume.** The CSI specification says that a driver should treat volumes and snapshots as independent. If its storage cannot do this, `DeleteVolume` must fail with `FAILED_PRECONDITION` while snapshots exist. The PersistentVolume then stays, with an error, until the last snapshot is gone.

## Using a snapshot that already exists

There are three reasons to write a `VolumeSnapshotContent` by hand: to use a snapshot that was made outside of Kubernetes, to use a retained snapshot again, and to move a snapshot to another namespace or cluster that reaches the same storage.

You need a pair of objects that name each other. An administrator creates the content (the example in the section about the volume mode has the same form, and the annotation there is not needed). The user creates:

```yaml
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshot
metadata:
  name: imported-db
  namespace: shop
spec:
  source:
    volumeSnapshotContentName: imported-db
```

1. The controller finds the content and compares name and namespace in `volumeSnapshotRef`. If the content does not exist yet, the snapshot shows `VolumeSnapshotContent is missing`, and the controller keeps trying.
2. It writes the UID of the `VolumeSnapshot` into the content. From now on the pair is bound.
3. The sidecar does **not** call `CreateSnapshot`. If the driver supports `ListSnapshots`, it asks for this ID and copies time, size and readiness.
4. If the driver does not support it, the sidecar assumes that the ID is right and sets `readyToUse: true`.

Point 4 means that a wrong `snapshotHandle` can look healthy until the restore fails.

> [!warning] A retained content cannot simply be bound again
> The content of a dynamic snapshot has `source.volumeHandle`, and this field is immutable. A new `VolumeSnapshot` that names it gets the error `VolumeSnapshotContent is dynamically provisioned while expecting a pre-provisioned one`. Copy `status.snapshotHandle` into a **new** content with `source.snapshotHandle`. The third worked example shows it.

Two contents can name the same real snapshot, and neither knows about the other. If one of them has the policy `Delete`, it destroys the snapshot for both. Use `Retain` on all but one.

**Access.** A content can name any snapshot that the driver's account can reach, also one of another team. The right to create or change `VolumeSnapshotContent` objects therefore belongs to administrators only. The default roles `view`, `edit` and `admin` contain no rules for any snapshot kind (derived from `plugin/pkg/auth/authorizer/rbac/bootstrappolicy`), so users need an extra role for `volumesnapshots` as well ([[03 - Authorization and RBAC]]).

## Volume populators: any data source

A snapshot or a claim is not the only useful content. It could be a machine image, a dataset or a backup in object storage. A **volume populator** is a controller that fills a new volume from such a source. The source is a custom resource, and the claim names it in `dataSourceRef`:

```yaml
apiVersion: hello.example.com/v1alpha1
kind: Hello
metadata:
  name: welcome-page
  namespace: shop
spec:
  fileName: index.html
  fileContents: Hello from a populator
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: web-content
  namespace: shop
spec:
  storageClassName: fast
  accessModes:
    - ReadWriteOnce
  resources:
    requests:
      storage: 1Gi
  dataSourceRef:
    apiGroup: hello.example.com
    kind: Hello
    name: welcome-page
```

The kind `Hello` comes from the example in the repository of the shared library `lib-volume-populator` (v3.4.0). Populators that use this library work like this (derived from `populator-machinery/controller.go`):

```mermaid
flowchart TB
  A["Claim web-content names a Hello object"] --> B["external-provisioner steps aside"]
  B --> C["Populator creates a temporary claim prime-UID in its own namespace, without data source"]
  C --> D["Normal provisioning: empty volume"]
  D --> E["Pod populate-UID writes the data"]
  E --> F["Populator changes claimRef of the PersistentVolume to web-content"]
  F --> G["PV controller binds web-content. The temporary claim becomes Lost"]
  G --> H["Populator deletes pod and temporary claim"]
```

- **external-provisioner steps aside.** For an unknown kind it records the event `Assuming an external populator will provision the volume` and does nothing more.
- **The trick is the rebinding.** The user's claim cannot be used while it is being filled, because it is not bound. When it becomes `Bound`, the data is complete. A pod can never see half of it.
- With `WaitForFirstConsumer`, the library waits until the scheduler has chosen a node, and uses the same node for the temporary claim.
- If the filling pod fails, the library deletes it and tries again. The claim shows the event `PopulatorFailed`.

A populator does not have to use this library. The KEP only recommends this method.

**What if no populator is installed?** The API server accepts the claim, and it stays `Pending`. KEP-1495 explains why it is not rejected: Kubernetes lets you create objects in any order, and the populator may be installed later. To give the user a hint, there is an optional controller, `volume-data-source-validator` (v1.8.0). Each populator registers its kind:

```yaml
apiVersion: populator.storage.k8s.io/v1beta1
kind: VolumePopulator
metadata:
  name: hello-populator
sourceKind:
  group: hello.example.com
  kind: Hello
```

For an unregistered kind, the validator records the warning event `UnrecognizedDataSourceKind` on the claim. It only informs. It never blocks.

Populators are stable since Kubernetes 1.33. The feature gate `AnyVolumeDataSource` no longer exists in v1.38.0, and the feature is always on. Do not set the gate: a component stops at an unknown one.

## Data sources in another namespace

Normally, snapshot and claim must be in the same namespace. The alpha feature `CrossNamespaceVolumeDataSource` (since 1.26, off by default in v1.38) allows a `namespace` in `dataSourceRef`. It needs four things:

1. The feature gate on the API server. The documentation also names `kube-controller-manager`.
2. The same gate on external-provisioner, and the right to read ReferenceGrants.
3. The CRD ReferenceGrant from the Gateway API ([[09 - The Gateway API]]).
4. A grant in the namespace of the **source**, written by its owner:

```yaml
apiVersion: gateway.networking.k8s.io/v1beta1
kind: ReferenceGrant
metadata:
  name: allow-staging-restore
  namespace: shop
spec:
  from:
    - group: ""
      kind: PersistentVolumeClaim
      namespace: staging
  to:
    - group: snapshot.storage.k8s.io
      kind: VolumeSnapshot
      name: db-before-upgrade
```

The grant is checked by external-provisioner when it provisions, not by the API server. Without a grant, the claim is stored and the event says `accessing shop/db-before-upgrade of VolumeSnapshot dataSource from staging/<claim> isn't allowed`.

The feature has been alpha since 1.26, so do not build on it. The stable way is the pre-provisioned pair described above: an administrator creates a content that points to the other namespace.

## Group snapshots: several volumes at one moment

A database with its data on one volume and its log on another needs both from the *same* moment. Two `VolumeSnapshot` objects cannot give this: the calls are independent and finish at different times.

A **VolumeGroupSnapshot** asks the driver for one snapshot of several volumes. The feature became stable with Kubernetes 1.36. It lives in its own API group with three more CRDs, and the gate `CSIVolumeGroupSnapshot` of the snapshot controller and the sidecar is on by default. If the CRDs are missing, both log a warning and continue without group support.

```yaml
apiVersion: groupsnapshot.storage.k8s.io/v1
kind: VolumeGroupSnapshotClass
metadata:
  name: fast-group-snap
driver: csi.storage.example.com
deletionPolicy: Retain
---
apiVersion: groupsnapshot.storage.k8s.io/v1
kind: VolumeGroupSnapshot
metadata:
  name: db-group
  namespace: shop
spec:
  volumeGroupSnapshotClassName: fast-group-snap
  source:
    selector:
      matchLabels:
        backup-group: db
```

What happens (derived from the v8.7.1 controller and sidecar):

1. The controller lists the claims in the namespace with these labels. All must be bound, and all volumes must belong to the driver of the class. It creates one `VolumeGroupSnapshotContent` with all volume IDs. The list does not change afterwards.
2. The sidecar calls `CreateVolumeGroupSnapshot` once, for all volumes.
3. The controller creates one normal `VolumeSnapshot` and one `VolumeSnapshotContent` for each member. Their names contain a hash. `spec.source.persistentVolumeClaimName` tells you which claim each belongs to.
4. The members carry a finalizer and an owner reference to the group.

**Restore** works per member, with the claims from the section above. There is no "restore the group" operation.

**Delete** works only for the whole group. Deleting a member gives `SnapshotDeletePending`.

Some limits to know:

- **Use `matchLabels` only.** The CRD accepts `matchExpressions` as well, but the v8.7.1 controller builds its query from `matchLabels` alone. A selector with only `matchExpressions` would select every claim in the namespace.
- The source claims get no protecting finalizer. The code contains a "TODO" for it. Do not delete the claims before the group is ready.
- The CRDs serve `v1`, `v1beta2` and the deprecated `v1beta1`, and still store `v1beta2`. Older CRDs do not have `v1`, which the controller needs since v8.6.0. Upgrade the CRDs before the controller.

> [!warning] Ask what your driver guarantees
> The CSI specification demands write-order consistency for the group: all snapshots are taken at the same point in the stream of writes, or the call fails. Not every driver does it. The Longhorn 1.13.1 documentation says that the members of a group are taken "at slightly different times", and advises to pause the application. Read your driver's documentation before you rely on a group.

## Crash-consistent and application-consistent

A program writes in several layers: into its own buffers, then into the kernel's page cache, then to the disk. A snapshot sees only the last layer.

| Level | What the snapshot contains | What happens on restore |
|---|---|---|
| **Inconsistent** | Parts from different moments, for example two volumes one after the other | May be unusable, sometimes without an error |
| **Crash-consistent** | Exactly what was on the disk at one moment, as after a power failure | The filesystem replays its journal and the database its log. Works if both are built for crashes |
| **Filesystem-consistent** | The same, but the page cache was written first and writes were stopped | No journal replay. The application may still have half-finished work |
| **Application-consistent** | The application has finished or paused its work and written everything | Starts cleanly, at a known point |

**Kubernetes gives you at most the second level**, if the storage system takes the snapshot of a volume atomically. The snapshot controller does not talk to your pod. KEP-962 proposed a mechanism for commands before and after a snapshot ("ExecutionHook"), but it has no milestone and is not in v1.38.0. You, a backup tool or an operator must do it.

**Is crash-consistent enough?** Often, yes. PostgreSQL's documentation describes backups from a "consistent snapshot": the server starts, thinks that it crashed, and replays its write-ahead log. It adds two conditions: the log must be included, and if data and log are on different filesystems, the snapshots must be simultaneous. Read the same chapter for your own database. For software without a log, assume that the answer is no.

**The order for an application-consistent snapshot:**

1. Tell the application to flush and pause, with its own command.
2. Optionally freeze the filesystem with `fsfreeze --freeze <mount point>`. It blocks new writes and writes a stable image to the disk. The kernel requires the capability `CAP_SYS_ADMIN` for it, so a normal container cannot do this.
3. Create the `VolumeSnapshot`.
4. Wait until `status.creationTime` is set. **Not** until `readyToUse`.
5. Unfreeze and resume. Do this also when step 4 fails or takes too long, with a time limit of your own.
6. Wait for `readyToUse` before you count the snapshot as taken.

The pause lasts from step 1 to step 5. For drivers that upload, waiting for readiness would turn seconds into hours.

> [!warning] A freeze needs an exit
> If the snapshot never comes and nobody unfreezes the filesystem, every write in the pod hangs. The step that resumes the application must not depend on the success of the snapshot.

## What a snapshot really is

The API is the same everywhere. What stands behind it is not. The vendor facts were read on 2026-12-28.

| System | How it works | Where the data is | What to expect |
|---|---|---|---|
| Amazon EBS | Incremental copy of changed blocks | Amazon S3, all zones of the region | Restores into any zone of the region. Blocks are loaded from S3 on first use, so the new volume is slower until it is initialized |
| Google Persistent Disk and Hyperdisk | Incremental chain | A region or a multi-region | At most 6 snapshots of one disk in 60 minutes |
| Azure managed disks | Incremental. The first one is a full copy | Standard HDD storage | Up to 500 incremental snapshots per disk. A new disk is slower while a background copy runs |
| Ceph RBD with ceph-csi v3.18.2 | Copy-on-write inside the cluster. A Kubernetes snapshot becomes an internal clone with its own snapshot | The same Ceph cluster | Fast. Long chains are "flattened", which copies data: from depth 4 in the background, and at depth 8 before the snapshot is ready (defaults) |
| CephFS | Read-only view in a `.snap` directory | The same Ceph cluster | Cutting is fast. A restore copies the files, which can be slow. ceph-csi can also mount a snapshot read-only without a copy |
| Longhorn 1.13.1, class parameter `type: snap` | A layer in a chain of differences | The disks of the replicas | Fast, but it is lost with the volume's replicas |
| Longhorn 1.13.1, `type: bak` | Backup of the changed blocks | An external backup store | Slower. Survives the loss of the cluster |
| LVM thin volumes | Shared blocks in one pool | The same disk of the same node | Fast. A pool that runs full can be damaged, with all volumes and snapshots in it |

Three groups hide in this table (my grouping):

- **Copied to another system.** Slow to become ready, survives the loss of the volume's storage, and restores start slowly.
- **Shared blocks in the same system.** Ready at once, costs almost nothing at first, and dies with the system. The space use grows as the live volume *changes*, because the old blocks must be kept.
- **Both, chosen by a class parameter.** Longhorn shows that two classes of one driver can have opposite properties. Name the classes so that users see the difference.

[[05 - Storage Backends Compared - Cloud Block, Ceph, Longhorn and Local]] compares the systems themselves.

### Why a snapshot is not yet a backup

A backup must survive what destroys the original. Compare:

| Accident | Snapshot in the same system, policy `Delete` | Snapshot copied elsewhere, `Retain` | Backup outside, with the manifests |
|---|---|---|---|
| Bad migration, deleted table | Safe | Safe | Safe |
| Claim deleted | Depends on the storage | Safe | Safe |
| Namespace deleted | Lost | Data safe. You need the handle | Safe |
| etcd lost | Data exists, the handles are lost | The same | Safe |
| Storage system lost | Lost | Safe, within its region or account | Safe |
| Credentials of the storage account stolen | At risk | At risk | Safe if it has other credentials |

(My summary.) Two consequences: write the snapshot handles down outside of the cluster, and use snapshots as the *first step* of a backup. A backup tool takes a snapshot, restores it to a temporary claim, copies the data away and deletes both. [[06 - Running Stateful Workloads]] and [[07 - Backup, Restore and Disaster Recovery]] continue from here.

For such tools there is a newer interface. KEP-3314 (changed block tracking) lets a tool ask a driver which blocks differ between two snapshots, so that it does not read the whole volume. It is a separate optional sidecar, `external-snapshot-metadata`, in beta since 1.36. Check whether your driver supports it.

### Local volumes: one sidecar per node

If the volumes are on the nodes' own disks, only the driver on that node can snapshot them. The snapshot controller then runs with `--enable-distributed-snapshotting` and labels each content with `snapshot.storage.kubernetes.io/managed-by: <node name>`. The sidecar runs on every node with `--node-deployment` and watches only its own contents. Both flags are off by default and belong together.

## Worked examples

> [!info] How these examples were built
> They are illustrative. The steps, timers and messages are derived from the sources named in this text. Names, IDs, sizes and times are invented. Nothing was run on a cluster.

### 1. How late does Kubernetes notice that a snapshot is ready?

A driver uploads each snapshot. The upload of this one takes 10 minutes (600 s). When does `readyToUse` become `true`?

The sidecar asks again after a pause that starts at 1 s and doubles, with a maximum of 300 s. The time of the calls themselves is ignored here.

| Repeat | Pause before it | Time since the first call |
|---|---|---|
| 1 | 1 s | 1 s |
| 2 | 2 s | 3 s |
| 3 | 4 s | 7 s |
| 4 | 8 s | 15 s |
| 5 | 16 s | 31 s |
| 6 | 32 s | 63 s |
| 7 | 64 s | 127 s |
| 8 | 128 s | 255 s |
| 9 | 256 s | 511 s |
| 10 | 300 s (512 s, limited) | 811 s |

At 511 s, the upload is not finished. The next question comes at 811 s. So the snapshot becomes ready in Kubernetes up to **211 s after** it was really ready. (The periodic resync every 15 minutes can only make it earlier.)

The rule: after about 8.5 minutes (511 s), the delay is at most 5 minutes. Before that, it is never longer than the time that has already passed, plus 1 s. If a job waits for `readyToUse`, add this to its time limit. If it matters, the driver's administrator can lower `--retry-interval-max`, at the price of more calls to the storage system.

### 2. A deletion while the driver is slow

A user creates `db-before-upgrade` with the policy `Delete` and deletes it 30 seconds later. The driver is overloaded and does not answer.

| Time | Who | What happens |
|---|---|---|
| 0 s | Snapshot controller | Creates the content |
| 0 s | Sidecar | Sets `volumesnapshot-being-created`, calls `CreateSnapshot` |
| 30 s | User | Deletes the `VolumeSnapshot`. It becomes `Terminating` |
| 30 s | Snapshot controller | Annotates the content with `volumesnapshot-being-deleted` and deletes it. The finalizer keeps it |
| 60 s | Sidecar | The call ends with `DeadlineExceeded`. Not final, so `being-created` stays |
| 61 s | Sidecar | The content is terminating, but `being-created` is present. It does not delete. It calls `CreateSnapshot` again, with the same name |
| 75 s | Driver | Answers: the snapshot exists, ID `snap-0f9e8d7c`, ready |
| 75 s | Sidecar | Stores the ID, removes `being-created` |
| 75 s | Sidecar | Now the content may be deleted. It calls `DeleteSnapshot("snap-0f9e8d7c")`, clears the ID, removes the finalizer |
| 76 s | Snapshot controller | The content is gone. Removes the last finalizer from the `VolumeSnapshot` |

It looks absurd to create a snapshot in order to delete it. But at 60 s nobody knows whether it exists. Asking again under the same name is the only safe way to learn its ID. Without the ID, it could not be deleted.

If somebody removes the finalizers by hand at 61 s, both objects disappear at once, and `snap-0f9e8d7c` remains on the storage system for ever.

### 3. Moving a retained snapshot to another namespace

The snapshot `db-before-upgrade` in `shop` was taken with the policy `Retain`. The team wants the data in `staging`. Both namespaces use the same storage.

**Step 1: find the handle.** The administrator reads it from the content:

```text
kubectl get volumesnapshot db-before-upgrade -n shop -o jsonpath='{.status.boundVolumeSnapshotContentName}'
kubectl get volumesnapshotcontent <content name> -o jsonpath='{.status.snapshotHandle}'
```

Assume that the answer is `snap-0f9e8d7c`.

**Step 2: write the pair.** The policy is `Retain` again, because the content in `shop` still uses the same snapshot.

```yaml
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshotContent
metadata:
  name: staging-db
spec:
  driver: csi.storage.example.com
  deletionPolicy: Retain
  source:
    snapshotHandle: snap-0f9e8d7c
  sourceVolumeMode: Filesystem
  volumeSnapshotRef:
    name: db
    namespace: staging
---
apiVersion: snapshot.storage.k8s.io/v1
kind: VolumeSnapshot
metadata:
  name: db
  namespace: staging
spec:
  source:
    volumeSnapshotContentName: staging-db
```

**Step 3: wait for `readyToUse`,** then create a claim in `staging` with `dataSourceRef` to `VolumeSnapshot/db`.

What the steps change: the controller writes the UID of `staging/db` into the content. The sidecar copies the state of `snap-0f9e8d7c` if the driver can list snapshots. No data moves until the claim is provisioned. The same steps work in another cluster, if its driver reaches the same storage with sufficient rights.

### 4. Rolling back a database

The StatefulSet `db` has one replica and the claim `data-db-0`. An upgrade has damaged the data. The snapshot `db-before-upgrade` is ready. A claim's data source is immutable, so the claim must be replaced.

| Step | Action | Why |
|---|---|---|
| 1 | Check that the snapshot is `readyToUse: true`, and that its content has the policy `Retain` | It is now the only good copy |
| 2 | Set the policy of the *current* PersistentVolume to `Retain` | Step 4 would otherwise destroy the damaged volume, which you may still need |
| 3 | Scale the StatefulSet to 0 and wait until the pod is gone | A claim in use is not removed |
| 4 | Delete the claim `data-db-0` | The name must be free |
| 5 | Create `data-db-0` again, with the same class, at least the size of `restoreSize`, and `dataSourceRef` to the snapshot | The StatefulSet looks for its claims by name and uses an existing one |
| 6 | Read the new claim back and check that `dataSourceRef` is still there | This excludes the empty volume |
| 7 | Set the old image version, then scale to 1 | The old version must read the old data |
| 8 | Check the data in the application. Only then delete the old volume | |

With several replicas this is not enough: the others hold newer data, and the database's own replication decides what happens. That belongs to the database's documentation or its operator ([[06 - Running Stateful Workloads]], [[05 - StatefulSets]]).

### 5. Two snapshots, one broken database

A database writes to two volumes: first the log, then the data. A script creates two `VolumeSnapshot` objects.

| Time | Event | In the data snapshot | In the log snapshot |
|---|---|---|---|
| 10.0 s | The **log** volume is cut | - | Up to transaction 500 |
| 10.0 to 12.0 s | Transactions 501 to 530 are written to both volumes | - | Missing |
| 12.0 s | The **data** volume is cut | Contains parts of 501 to 530 | - |

After the restore, the data contains changes that the log does not know. The database cannot complete or undo them. Each snapshot is perfectly crash-consistent. Together they are not.

Would the other order help? Not reliably. The data is then older than the log, which some databases can repair, if the log still contains everything since the data snapshot. The safe answers are one volume for both, a group snapshot from a driver that guarantees write order, or a pause of the database during both cuts.

## Good practice

- **Use `dataSourceRef`** and read the claim back after creation. **Documented** as the preferred field, and it turns a silent loss into an error.
- **Use `Retain` for snapshots that protect data, `Delete` for short-lived ones** made by a tool. **Rule of thumb**, because a namespace deletion takes all `VolumeSnapshot` objects with it. Make two classes with clear names. With `Retain`, somebody must remove old snapshots from the storage system. Test it by deleting a test namespace.
- **Mark exactly one default class per driver.** **Documented.** With two, every snapshot without a class fails.
- **Let the platform own the CRDs and the controller.** **Documented.** Install them once, not with each driver. Upgrade the CRDs before the controller.
- **Resume the application at `creationTime`, count the snapshot at `readyToUse`.** **Documented** in the CSI specification.
- **Practise the restore.** **Rule of thumb**: `readyToUse: true` is the driver's opinion about the snapshot. It says nothing about your database. Restore regularly into a test namespace, start the application, and measure the time, also for the first reads.
- **Limit the number per namespace** with a ResourceQuota on `count/volumesnapshots.snapshot.storage.k8s.io`. The project's README recommends the field. Storage systems have limits per volume, and every snapshot costs money.
- **Give the right to write `VolumeSnapshotContent` only to administrators and backup tools.** It is a right to reach any snapshot of the driver.
- **Delete snapshots before you remove a driver.** Without its sidecar, nobody removes the finalizers.
- **Set a time limit in every script** that waits for a snapshot, and always resume the application at the end.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| `no matches for kind "VolumeSnapshot"` from kubectl | The CRDs are not installed | Install CRDs and controller, once per cluster |
| A `VolumeSnapshot` without any status or event | The snapshot controller is not running | Check its Deployment. In the project's manifests it is in `kube-system` |
| Event `CreatingSnapshot`, then nothing. The content has no status | No sidecar for the driver in `spec.driver`, or a class with the wrong driver | Compare the content's `spec.driver` with the driver of the volume. Check the sidecar |
| `SetDefaultSnapshotClassFailed` | No default class for this driver, two of them, or the claim is not bound | Name a class, or repair the annotation |
| `GetSnapshotClassFailed` on a snapshot that is ready | The class was deleted later. The controller looks for it on every pass | Harmless for restore and deletion. Create the class again to remove the message |
| `the PVC <name> is not yet bound to a PV, will not attempt to take a snapshot` | The claim is `Pending`, often with `WaitForFirstConsumer` and no pod | Start the pod first |
| `cannot find CSI PersistentVolumeSource for volume <name>` | The volume does not come from a CSI driver | Snapshots are impossible. Copy the data in another way |
| `readyToUse: false` for a long time, no error | The storage system is still uploading | Wait. Compare with the storage system's own console |
| `readyToUse: false` with an error | The driver rejects the call: rights, limits, wrong Secret | Read `status.error`, then the driver's log. The next attempt comes by itself |
| Source claim is `Terminating` for hours | A snapshot of it is not ready | Wait, or delete the snapshot |
| Snapshot is `Terminating`, event `SnapshotDeletePending` | A `Pending` claim names it, or it belongs to a group | Delete the claim, or delete the group |
| Snapshot is `Terminating`, the content has `SnapshotDeleteError` | The driver cannot delete: in use, rights, or the Secret is gone | Repair the cause. Remove finalizers by hand only after you have written the handle down |
| Content is `Terminating`, the `VolumeSnapshot` is not | Somebody deleted the content directly | Set the policy to `Retain` if you want to keep the data, then plan a new pair. The deletion cannot be undone |
| Restored claim is `Pending`, `snapshot <name> is not Ready` | Normal while uploading | Wait |
| Restored claim is `Pending`, `is not handled by CSI driver of StorageClass` | The class belongs to another driver. An omitted class means the default one | Name a class with the same driver as the snapshot |
| Restored claim is `Pending`, `is less than the size` | The request is smaller than `restoreSize` | Create the claim again with a larger size |
| Restored claim is `Bound`, but the volume is empty | The data source was dropped or ignored | Read `spec.dataSourceRef`. Create a new claim with a correct reference |
| Claim with a custom source stays `Pending` | The populator is not installed, or it fails | Read the claim's events. Look for a populator that knows this kind |
| Restored volume is very slow at first | The blocks are loaded on first access | Expected on some clouds. Read the volume once, or use the vendor's option for fast restore |
| Pod with a restored volume cannot be scheduled, or `CreateVolume` fails for a zone | The snapshot is usable in one zone only | Restrict the pod to this zone |

## Debugging

### Follow the chain

Ask the four questions in this order. The first "no" is the place to look.

```text
kubectl get volumesnapshot,volumesnapshotcontent -n shop
kubectl describe volumesnapshot db-before-upgrade -n shop
```

1. **Does the `VolumeSnapshot` have `boundVolumeSnapshotContentName`?** If not, the snapshot controller has a problem. Its events are on the `VolumeSnapshot`.
2. **Does the content have a status?** If not, the sidecar does not run, or is not responsible.
3. **Is `creationTime` set?** If not, the driver has not cut the snapshot. The events of the sidecar are on the **content**, not on the user's object: `SnapshotCreationFailed`, `SnapshotContentCheckandUpdateFailed`, `SnapshotDeleteError`.
4. **Is `readyToUse` true?** If not, the storage system is still working.

Short names exist: `vs`, `vsc` and `vsclass`, and `vgs`, `vgsc` and `vgsclass` for groups.

### What keeps an object alive?

```text
kubectl get volumesnapshot db-before-upgrade -n shop -o jsonpath='{.metadata.finalizers}'
```

| Finalizer | On | Held until |
|---|---|---|
| `snapshot.storage.kubernetes.io/volumesnapshot-as-source-protection` | VolumeSnapshot | No `Pending` claim names it |
| `snapshot.storage.kubernetes.io/volumesnapshot-bound-protection` | VolumeSnapshot | The content is gone (policy `Delete`) |
| `snapshot.storage.kubernetes.io/volumesnapshot-in-group-protection` | VolumeSnapshot | The group is gone |
| `provisioner.storage.kubernetes.io/volumesnapshot-as-source-protection` | VolumeSnapshot | The restore is done. A sweep every 5 minutes removes forgotten ones |
| `snapshot.storage.kubernetes.io/volumesnapshotcontent-bound-protection` | VolumeSnapshotContent | The content itself is being deleted, and the sidecar has deleted the real snapshot, or kept it because of the policy `Retain` |
| `snapshot.storage.kubernetes.io/pvc-as-source-protection` | Claim | All snapshots of it are ready |
| `provisioner.storage.kubernetes.io/cloning-protection` | Claim | It is being deleted and no clone is `Pending` |

### Logs and metrics

The snapshot controller's log shows binding and deletion. The log of the container `csi-snapshotter`, in the pod of the driver's controller, shows the calls. The log of the driver itself shows why the storage system refused.

If the controller runs with `--http-endpoint` (off by default), it offers `snapshot_controller_operation_total_seconds`, a histogram with the labels `driver_name`, `operation_name`, `snapshot_type` and `operation_status`. The operations `CreateSnapshot` and `CreateSnapshotAndReady` separate the cut from the readiness. The largest bucket is 600 s, so longer uploads are only counted as "more than that". `snapshot_controller_operations_in_flight` shows what is waiting.

A useful alert, in words: a `VolumeSnapshot` that is older than your usual upload time and not ready. A failed snapshot has no final state that you could alert on.

### Where the docs and the code differ

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| Snapshot topology | Volume Snapshots: the gate `VolumeSnapshotTopology`, `allowedTopologies` on the class, and `nodeAffinity` on the content exist as alpha | external-snapshotter v8.7.1 (`pkg/features/features.go`, CRDs) and external-provisioner v6.4.1 (`pkg/features/features.go`) contain none of them | Do not set the gate or the fields with these versions. KEP-5943 describes the plan |
| Validating webhook | Volume Snapshots: it should be installed in all clusters with snapshots | Deprecated in v8.0, removed in v8.2.0 (`CHANGELOG/CHANGELOG-8.2.md`). Rules in the CRDs replace it. A second default class is no longer refused | Nothing to install. Check for a second default yourself |
| Changing a class | Volume Snapshot Classes: objects cannot be updated once created | The CRD `volumesnapshotclasses` has no such rule. Only the *group* class has it | An edit succeeds and applies to new snapshots only. Treat the class as fixed anyway |
| Gate for populators | Volume Populators and Data Sources: beta, enable `AnyVolumeDataSource` | The gate is not in `pkg/features/kube_features.go`. The gate's own reference page says stable since 1.33 | Always on. Do not set it |
| Clone source in use | CSI Volume Cloning: the source must be available, not in use | external-provisioner checks only that the claim is bound (`getPVCSource` in `pkg/controller/controller.go`) | A clone of a used volume can succeed. Its content is at best crash-consistent |
| Size of a clone | CSI Volume Cloning: at least the *capacity* of the source volume | external-provisioner compares with the *request* of the source claim (the same function) | If the volume is larger than requested, the driver decides. Use the capacity |
| Cross-namespace grant | Volume Populators and Data Sources: Kubernetes checks for a ReferenceGrant before it accepts the reference | The API server stores the claim without looking for a grant. external-provisioner checks it (`dataSource` in `pkg/controller/controller.go`) | A missing grant shows as an event on a `Pending` claim, not as a rejected request |
| Mode change example | Volume Snapshots: the example writes `annotations` as a list | `metadata.annotations` is a map | The example is rejected. Use the form shown in this text |

## Checklist

- [ ] CRDs, snapshot controller and the driver's sidecar are installed, in versions that fit together.
- [ ] The driver supports what you need: snapshots, clones, groups.
- [ ] Each driver has exactly one default `VolumeSnapshotClass`.
- [ ] Every snapshot that protects data has a content with the policy `Retain`.
- [ ] You know where the storage system keeps the snapshot, and what destroys it.
- [ ] Restores use `dataSourceRef`, and somebody checks that the field was stored.
- [ ] The application is paused or can recover from a crash. Volumes that belong together are cut together.
- [ ] Scripts resume the application at `creationTime` or after a time limit, whichever comes first.
- [ ] Handles of important snapshots are written down outside of the cluster.
- [ ] Old snapshots are removed, on the storage system too.
- [ ] A restore was tested, including the start of the application.

## Try it yourself

You need a throwaway cluster that you can afford to break, with a CSI driver that supports snapshots.

1. Take a snapshot and watch both objects. Goal: find the moment at which `creationTime` and `readyToUse` are set, and the finalizers that appear and disappear on the claim.
2. Create two claims from this snapshot: one correct, and one with `dataSource` without an `apiGroup`. Goal: see that both become `Bound`, and find the only visible difference.
3. Create a claim from the snapshot with a `WaitForFirstConsumer` class and do not start a pod. Then delete the snapshot. Goal: find the reason why it stays.
4. Delete a namespace with a snapshot of each deletion policy. Goal: see what remains, and use it again in another namespace.

## Sources

Documentation (kubernetes.io):

- Volume Snapshots: `/docs/concepts/storage/volume-snapshots/`
- Volume Snapshot Classes: `/docs/concepts/storage/volume-snapshot-classes/`
- CSI Volume Cloning: `/docs/concepts/storage/volume-pvc-datasource/`
- Volume Populators and Data Sources: `/docs/concepts/storage/volume-populators-and-data-sources/`
- Persistent Volumes: `/docs/concepts/storage/persistent-volumes/`
- Feature Gates: `/docs/reference/command-line-tools-reference/feature-gates/`
- Well-Known Labels, Annotations and Taints: `/docs/reference/labels-annotations-taints/`
- Blog, "Introducing Volume Snapshot Alpha for Kubernetes" (2018-10-09), and "Kubernetes v1.36: Moving Volume Group Snapshots to GA" (2026-05-08)

Kubernetes Enhancement Proposals (the GitHub repository `kubernetes/enhancements`, `keps/sig-storage`): KEP-177 (CSI snapshot), KEP-962 (ExecutionHook), KEP-989 (cloning), KEP-1495 (volume populators), KEP-3141 (prevent unauthorised volume mode conversion), KEP-3294 (cross-namespace snapshots), KEP-3314 (changed block tracking), KEP-3476 (volume group snapshot), KEP-5943 (topology for volume snapshots).

Source code:

- The GitHub repository `kubernetes-csi/external-snapshotter` at tag v8.7.1: `client/apis/volumesnapshot/v1/types.go`, `client/apis/volumegroupsnapshot/v1/types.go`, `client/config/crd/`, `pkg/common-controller/snapshot_controller.go`, `snapshot_controller_base.go` and `groupsnapshot_controller_helper.go`, `pkg/sidecar-controller/snapshot_controller.go`, `snapshot_controller_base.go` and `csi_handler.go`, `pkg/snapshotter/snapshotter.go`, `pkg/utils/util.go`, `pkg/metrics/metrics.go`, `pkg/features/features.go`, `cmd/`, `deploy/kubernetes/`, `README.md`, `CHANGELOG/`
- The GitHub repository `kubernetes-csi/external-provisioner` at tag v6.4.1: `pkg/controller/controller.go`, `clone_controller.go`, `snapshot_finalizer_controller.go`, `util.go`, `pkg/features/features.go`
- The GitHub repository `container-storage-interface/spec` at tag v1.14.0: `spec.md`
- The GitHub repository `kubernetes-csi/lib-volume-populator` at tag v3.4.0: `populator-machinery/controller.go`, `example/hello-populator/`
- The GitHub repository `kubernetes-csi/volume-data-source-validator` at tag v1.8.0: `pkg/data-source-validator/data_source_validator.go`, `client/config/crd/`
- The GitHub repository `kubernetes/kubernetes` at tag v1.38.0: `staging/src/k8s.io/api/core/v1/types.go`, `pkg/api/persistentvolumeclaim/util.go`, `pkg/registry/core/persistentvolumeclaim/strategy.go`, `pkg/apis/core/validation/validation.go`, `pkg/controller/volume/persistentvolume/pv_controller.go`, `staging/src/k8s.io/component-helpers/storage/volume/pv_helpers.go`, `pkg/features/kube_features.go`
- The GitHub repository `ceph/ceph-csi` at tag v3.18.2: `docs/rbd/deploy.md`, `docs/design/proposals/rbd-snap-clone.md`, `docs/design/proposals/cephfs-snapshot-shallow-ro-vol.md`
- Linux v6.12, `fs/ioctl.c` (the capability needed to freeze a filesystem)

Vendor and project pages, read 2026-12-28:

- Amazon EBS User Guide: "Amazon EBS snapshots", "How Amazon EBS snapshots work", "Initialize Amazon EBS volumes"
- Google Cloud, Compute Engine: "About archive and standard disk snapshots", "Best practices for Compute Engine disk snapshots"
- Microsoft Learn: "Create an incremental snapshot"
- Ceph documentation: "Creating and Cloning Block Device Snapshots", "CephFS Snapshots"
- Longhorn 1.13.1 documentation: "Architecture and Concepts" and the pages on CSI snapshot support, including group snapshots
- PostgreSQL documentation: "File System Level Backup"
- Linux manual pages: `lvmthin(7)`, `fsfreeze(8)`
- Kubernetes CSI Developer Documentation: "Cloning", "external-snapshot-metadata"

## Self-check questions

1. A `VolumeSnapshot` has `creationTime` but `readyToUse: false`. May the application write again? May you delete the source claim?
2. Why does the sidecar set an annotation on the content *before* it calls `CreateSnapshot`, and not after it?
3. A colleague restores with `dataSource: {kind: VolumeSnapshot, name: x}`. The claim becomes `Bound`. What is in the volume, and why was there no error?
4. You keep a content with the policy `Retain` and delete its `VolumeSnapshot`. Why can a new `VolumeSnapshot` not simply name this content?
5. Somebody runs `kubectl delete volumesnapshotcontent` on a bound content with the policy `Delete`. Is the data lost now? What happens later?
6. How does a volume populator make sure that no pod sees a half-filled volume?
7. Data and log are on two volumes. Both snapshots are crash-consistent. Why can the restored database still be broken?
8. The snapshots of a cluster are copy-on-write blocks in the same Ceph cluster, with the policy `Retain`. Which accidents do they cover, and which do they not?

> [!success]- Answers
> 1. Yes to the first: the snapshot is cut, so later writes do not change it. The claim can be deleted only formally: a finalizer keeps it `Terminating` until the snapshot is ready.
> 2. The call can time out with an unknown result. The annotation records that a snapshot may exist. It prevents the objects from being deleted before the sidecar has learned the snapshot's ID, so that nothing is left behind on the storage system.
> 3. Nothing. Without `apiGroup`, the reference is not a valid snapshot reference, and the API server drops invalid values in `dataSource` for compatibility. `dataSourceRef` would have been rejected.
> 4. The content was made dynamically: its `source` is a `volumeHandle`, which is immutable. A pre-provisioned snapshot needs a content with `snapshotHandle`. Write a new content with the ID from `status.snapshotHandle`.
> 5. Not yet. The finalizer keeps the content `Terminating`, and the sidecar waits until the `VolumeSnapshot` is being deleted too. When that happens, the real snapshot is deleted, unless you change the policy to `Retain` first.
> 6. It fills a volume that belongs to a temporary claim. Only when the data is complete does it change the volume's `claimRef` to the user's claim. Before that, the user's claim is not bound, and no pod can start with it.
> 7. The two cuts happened at different moments. The data can contain changes that are missing in the log. Crash consistency holds for one volume, not between volumes.
> 8. They cover mistakes in the data, such as a bad migration or a deleted table, and the deletion of claims and namespaces, if you know the handles. They do not cover the loss of the Ceph cluster.

**Next:** [[05 - Storage Backends Compared - Cloud Block, Ceph, Longhorn and Local]]
