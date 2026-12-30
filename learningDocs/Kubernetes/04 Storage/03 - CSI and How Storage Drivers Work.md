#kubernetes #storage #internals

# CSI and How Storage Drivers Work

> [!abstract] What you will learn
> - What the Container Storage Interface is, why it exists, and which calls a driver answers.
> - Which program makes each call: the helper containers beside the driver, the attach-detach controller and the kubelet.
> - Every step of one volume's life, in order: provision, attach, stage, publish, and the way back.
> - The four API objects that connect Kubernetes to a driver: CSIDriver, CSINode, VolumeAttachment and CSIStorageCapacity.
> - What happens to an attached volume when its node dies, why nothing happens for a long time, and which way out is safe.
> - How `fsGroup`, SELinux labels, volume limits and volume health work at the driver level.
> - How to find the step at which a volume is stuck, from the objects alone.

## Summary

A storage driver is a program that knows how to talk to one storage system. The **Container Storage Interface** (CSI) is the specification of the calls that such a program must answer. Kubernetes makes the calls. The driver does the work: create a disk, connect it to a machine, format it, mount it.

A driver has two halves. The **controller** half runs somewhere in the cluster, usually as a Deployment, and talks to the storage system's API. The **node** half runs on every node, as a DaemonSet, and works on the machine itself.

One volume passes through four pairs of steps:

| Step | CSI call | Undone by | Called by | What it does for a typical network disk |
|---|---|---|---|---|
| Provision | `CreateVolume` | `DeleteVolume` | external-provisioner | Creates the disk |
| Attach | `ControllerPublishVolume` | `ControllerUnpublishVolume` | external-attacher | Connects the disk to one machine |
| Stage | `NodeStageVolume` | `NodeUnstageVolume` | kubelet | Formats the disk if it is empty, and mounts it once per node |
| Publish | `NodePublishVolume` | `NodeUnpublishVolume` | kubelet | Makes it appear in the directory of one pod |

`kube-controller-manager` never calls a driver. It writes API objects, and small helper programs next to the driver, called **sidecars**, turn these objects into calls. Of the Kubernetes components, only the kubelet calls a driver directly, over a socket on its own machine.

Two facts explain most problems:

1. **Every step waits for the one before it, and the way back is in the opposite order.** A volume must be unmounted on the old node before it is detached, and detached before it can be attached elsewhere.
2. **When a node dies, nobody can confirm the unmount.** Kubernetes then prefers waiting to risking the data. A person, or a tool acting for one, has to say that the node is really off.

This file describes Kubernetes v1.38.0 with CSI specification v1.14.0, external-provisioner v6.4.1, external-attacher v4.13.1, external-resizer v2.3.1, node-driver-registrar v2.18.1, livenessprobe v2.20.1 and external-health-monitor v0.19.0.

Claims, volumes and classes are explained in [[02 - Persistent Volumes, Claims and Storage Classes]]. How a volume reaches a container is in [[01 - Volumes and Ephemeral Storage]]. Snapshots and clones, which are also CSI calls, are in [[04 - Volume Snapshots, Clones and Data Sources]].

## Why CSI exists

Before CSI, the code for each storage system was part of Kubernetes itself. Such plugins are called *in-tree*. The CSI design proposal lists what was wrong with that:

- A storage vendor could only release together with Kubernetes.
- The Kubernetes developers had to test and maintain code for every storage system.
- A bug in a plugin could crash the kubelet or `kube-controller-manager`.
- Every plugin had all the rights of these components.
- Vendors had to publish their source code.

A first answer, FlexVolume, ran a vendor's executable on the host. It needed access to the root filesystem of every machine to install the program and its tools. It is deprecated since v1.23.

CSI replaces linked code with a protocol. The driver is a separate process, normally in a container that brings its own tools. It answers **gRPC** calls (gRPC is a protocol for calling functions in another process, with typed messages). The specification was written together with other container orchestrators, so it never mentions pods or claims. It speaks of a CO (container orchestrator, here Kubernetes) and an SP (storage provider, here the driver).

The specification demands a Unix domain socket as the transport, that is, a socket file and no network port. A driver is therefore reachable only by programs that can open this file.

### Rules every call follows

| Rule in the specification | Why it matters |
|---|---|
| **Calls are idempotent.** The same request again must give the same result, and must not create a second disk. | The caller may crash after sending a request. It then simply repeats it. |
| **A timeout is not a failure.** After it, the caller knows nothing. | The only safe moves are to repeat the call or to make the opposite call. |
| **At most one call at a time per volume**, as far as the caller can ensure it. After a crash there can be two. | The driver may answer the second with `ABORTED`. |
| **Optional features are announced as capabilities.** | The caller asks first, and skips steps that the driver does not have. |

Because of the second rule, callers sort error codes into two groups. For the kubelet and the external-attacher, `Canceled`, `DeadlineExceeded`, `Unavailable`, `ResourceExhausted` and `Aborted` mean "the operation may still be running". All other codes are final: it is certainly not running (`isFinalError` in `pkg/volume/csi/csi_client.go`). An error that is not a gRPC error at all also counts as uncertain.

After an uncertain error in `NodeStageVolume`, the kubelet records the volume as *uncertain*. If the pod is deleted now, it still calls `NodeUnstageVolume`, although staging never succeeded as far as it knows. Without this, a mount that finished one second after the timeout would stay on the node with nobody responsible for it.

> [!info] One code, two meanings
> The external-provisioner treats `ResourceExhausted` from `CreateVolume` as final: the storage is full here. If a node was already selected and the driver supports topology, it gives the choice of node back to the scheduler. The source comments admit that the same code can also come from the gRPC transport, and that the specification leaves this open.

## The parts of a driver

```mermaid
flowchart TB
  subgraph CP["Control plane"]
    API["kube-apiserver"]
    KCM["kube-controller-manager: PV controller, attach-detach controller"]
  end
  subgraph CTL["Controller pod of the driver (Deployment)"]
    PROV["external-provisioner"]
    ATT["external-attacher"]
    RES["external-resizer"]
    CD["driver: Identity and Controller services"]
  end
  subgraph N["Each node"]
    K["kubelet"]
    subgraph NP["Node pod of the driver (DaemonSet)"]
      REG["node-driver-registrar"]
      LP["livenessprobe"]
      ND["driver: Identity and Node services"]
    end
  end
  KCM --> API
  PROV --> API
  ATT --> API
  RES --> API
  K --> API
  PROV -- "socket in an emptyDir" --> CD
  ATT --> CD
  RES --> CD
  K -- "socket in a hostPath" --> ND
  K -- "registration socket" --> REG
  REG --> ND
  LP --> ND
  CD --> ST["Storage system API"]
```

The arrows show who opens the connection.

### Why sidecars

The design proposal gives the reasoning. The driver's code is considered untrusted, and it might not be allowed on the control plane machines. So `kube-controller-manager` cannot reach it through a local socket. A network connection would raise two new problems: finding the driver, and securing the channel. The solution was to use the Kubernetes API as the channel. Some program must then watch the API for the driver. If this program is separate, the driver does not have to know anything about Kubernetes.

The Kubernetes storage group maintains these programs. A vendor puts them in the same pod as the driver:

| Sidecar | Watches | Calls | Runs with |
|---|---|---|---|
| **external-provisioner** | Claims, volumes, classes, nodes, CSINodes, VolumeAttachments | `CreateVolume`, `DeleteVolume`, `GetCapacity` | Controller |
| **external-attacher** | VolumeAttachments, volumes, CSINodes | `ControllerPublishVolume`, `ControllerUnpublishVolume`, `ListVolumes` | Controller |
| **external-resizer** | Claims, volumes | `ControllerExpandVolume`, `ControllerModifyVolume` | Controller |
| **external-snapshotter** | Snapshot objects | See [[04 - Volume Snapshots, Clones and Data Sources]] | Controller |
| **node-driver-registrar** | Nothing. It does not use the Kubernetes API. | `GetPluginInfo`, to learn the driver's name | Node |
| **livenessprobe** | Nothing | `Probe`, whenever its HTTP endpoint is asked | Both, optional |
| **external-health-monitor-controller** | Volumes and claims | `ControllerListVolumeHealth`, `ControllerGetVolumeHealth` | Controller, optional |

At start, the provisioner and the attacher first call `Probe` until the driver says that it is ready. Then they ask for its name and capabilities. The name is the string that all objects use, for example `csi.storage.example.com`. If the connection to the driver is lost, the attacher exits, and its container is started again.

With several replicas of the controller pod, only one copy of each sidecar may work. They elect a leader through a Lease object ([[02 - Leader Election and Leases]]). The flag `--leader-election` is **off** by default. The documentation of the provisioner calls it mandatory with more than one replica.

KEP-4958 proposes one combined binary for all sidecars, to make updates easier. The proposal names v1.38 as its alpha milestone.

### How the kubelet finds a driver

The kubelet cannot know which drivers exist. They introduce themselves:

1. The driver opens its socket, typically `/var/lib/kubelet/plugins/<driver name>/csi.sock` on the host.
2. The registrar asks the driver for its name and creates a second socket, `/var/lib/kubelet/plugins_registry/<driver name>-reg.sock`.
3. The kubelet watches that directory. It connects to the new socket and asks what it is. The answer contains the type, the name, and the path of the driver's socket.
4. The kubelet calls **`NodeGetInfo`** on the driver. The answer contains `node_id` (the name that the storage system uses for this machine), `accessible_topology` (for example the zone) and `max_volumes_per_node`.
5. The kubelet writes the result to the API: the topology becomes labels on the Node, and everything else goes into the **CSINode** object. It also keeps the older annotation `csi.volume.kubernetes.io/nodeid` on the Node.

When the registrar gets a normal termination signal, it deletes its socket. The kubelet then removes the driver from the CSINode. It leaves the topology labels in place (derived from `UninstallCSIDriver` in `nodeinfomanager.go`).

This has consequences during an update of the DaemonSet. For the seconds between the old and the new pod, the node has no driver:

- **Running pods keep their mounts**, because a mount belongs to the kernel and not to the driver process. My reasoning, not documented: this is different if the filesystem itself is a process inside the driver's container, as with FUSE (filesystem in userspace).
- **New mounts and unmounts fail and are retried.** The message contains `not found in the list of registered CSI drivers`. The kubelet treats this as temporary.
- **New attaches to this node fail**, because the attacher finds no node ID: `CSINode n1 does not contain driver csi.storage.example.com`. Detaches still work. The attacher keeps a copy of the node ID on the VolumeAttachment for this case.

If an existing topology label on the node has another value than the one that the driver reports, registration fails with `detected topology value collision`. The labels are never overwritten.

## The calls and who makes them

A driver implements three services in this area. **Identity** says who it is. **Controller** works from anywhere. **Node** works on the machine that needs the volume.

| Call | Made by | When | Secret from the PV field |
|---|---|---|---|
| `GetPluginInfo`, `GetPluginCapabilities`, `Probe` | Sidecars | At start. `Probe` also for liveness. | |
| `NodeGetInfo` | kubelet | At registration, and later if the driver asks for updates | |
| `CreateVolume` | external-provisioner | A claim needs a new volume | Set in the class's parameters |
| `ControllerPublishVolume` | external-attacher | A VolumeAttachment exists | `controllerPublishSecretRef` |
| `NodeStageVolume` | kubelet | First pod with this volume on the node | `nodeStageSecretRef` |
| `NodePublishVolume` | kubelet | Every pod with this volume | `nodePublishSecretRef` |
| `NodeUnpublishVolume` | kubelet | The pod's containers have ended | |
| `NodeUnstageVolume` | kubelet | The last pod on the node is done | |
| `ControllerUnpublishVolume` | external-attacher | The VolumeAttachment is being deleted | `controllerPublishSecretRef` |
| `DeleteVolume` | external-provisioner | The PV is released and its policy is `Delete` | As recorded on the PV |
| `ControllerExpandVolume` | external-resizer | The claim asks for more | `controllerExpandSecretRef` |
| `NodeExpandVolume` | kubelet | The filesystem must follow the disk | `nodeExpandSecretRef` |
| `ControllerModifyVolume` | external-resizer | The claim's VolumeAttributesClass changes | Annotation on the PV |
| `GetCapacity` | external-provisioner | Regularly, if enabled | |
| `NodeGetVolumeStats` | kubelet | Regularly, for usage metrics | |

### What a driver may leave out

Not every storage system has all steps. The capabilities decide which calls happen for a persistent volume:

| Driver | Capabilities | Calls for one pod |
|---|---|---|
| Network disk | `PUBLISH_UNPUBLISH_VOLUME` (controller), `STAGE_UNSTAGE_VOLUME` (node) | ControllerPublish, NodeStage, NodePublish |
| Network filesystem with a shared mount per node | `STAGE_UNSTAGE_VOLUME` only | NodeStage, NodePublish |
| Simple network filesystem | Neither | NodePublish |
| CSI ephemeral volume, whatever the driver can do | Not consulted for these steps | NodePublish |

**Why stage and publish are two steps.** A disk with an ext4 filesystem can be mounted once per machine, but several pods on that machine may use it. So it is mounted once into a private directory (stage), and each pod gets a bind mount of that directory (publish). A bind mount makes an existing directory visible at a second place. The specification requires the caller to count the users, so that unstage happens only after the last unpublish.

**A driver without an attach step should say so.** By default Kubernetes creates a VolumeAttachment for every CSI volume and waits for it. If nobody answers, the pod waits for ever. There are two solutions: set `attachRequired: false` in the CSIDriver object, or run the external-attacher anyway. If the driver lacks the capability, the attacher marks every VolumeAttachment as attached without any call. The first is better, because it saves the round trip.

## The four objects

### CSIDriver: how to treat this driver

A cluster-wide object, installed with the driver. Its name is the driver's name. Kubernetes reads it, and the driver itself does not.

```yaml
apiVersion: storage.k8s.io/v1
kind: CSIDriver
metadata:
  name: csi.storage.example.com
spec:
  attachRequired: true
  fsGroupPolicy: File
  seLinuxMount: true
  storageCapacity: false
  volumeLifecycleModes:
    - Persistent
  nodeAllocatableUpdatePeriodSeconds: 300
```

| Field | Default | Meaning |
|---|---|---|
| `attachRequired` | `true` | Whether to attach at all. Immutable. |
| `podInfoOnMount` | `false` | Pass the pod's name, namespace and UID to `NodePublishVolume` |
| `fsGroupPolicy` | `ReadWriteOnceWithFSType` | Who may change file ownership, see below |
| `volumeLifecycleModes` | `[Persistent]` | Whether CSI ephemeral volumes are allowed. Immutable. |
| `storageCapacity` | `false` | The scheduler checks CSIStorageCapacity objects |
| `tokenRequests` | none | Pass tokens of the pod's ServiceAccount to `NodePublishVolume` |
| `serviceAccountTokenInSecrets` | unset | Pass these tokens in the `secrets` field (stable since v1.36) |
| `requiresRepublish` | `false` | Call `NodePublishVolume` again and again for a running pod |
| `seLinuxMount` | `false` | The driver accepts the mount option `-o context`, see below |
| `nodeAllocatableUpdatePeriodSeconds` | unset | Refresh the volume limit regularly. At least 10. (Stable since v1.36.) |
| `preventPodSchedulingIfMissing` | `false` | No pod with such a volume on a node without the driver (beta, on since v1.37) |

If the object is missing, persistent volumes still work, with the defaults. CSI ephemeral volumes do not.

`tokenRequests` and `requiresRepublish` belong together. A driver that fetches passwords for a pod can use the pod's own identity, and gets a fresh token at each repetition ([[04 - Service Accounts and Workload Identity]]). The repetition happens when the kubelet synchronises the pod. It may only change the content of the volume, since a running container does not see new mounts.

> [!warning] Tokens in the wrong field end up in logs
> Without `serviceAccountTokenInSecrets: true`, tokens travel in `volume_context`, next to harmless data. Drivers log that field. KEP-5538 names two published cases, CVE-2023-2878 (Secrets Store CSI driver) and CVE-2024-3744 (Azure File CSI driver). Set the field if your driver supports it. The driver must read the token from the new place.

### CSINode: what the driver said about this node

One object per node, with the node's name and owned by the Node. The kubelet writes it. An entry looks like this:

```yaml
apiVersion: storage.k8s.io/v1
kind: CSINode
metadata:
  name: n1
spec:
  drivers:
    - name: csi.storage.example.com
      nodeID: machine-0042
      topologyKeys:
        - topology.kubernetes.io/zone
      allocatable:
        count: 25
```

Three components read it: the attacher needs `nodeID`, the provisioner needs `topologyKeys` to know which node labels describe a location, and the scheduler needs `allocatable.count`. It is a separate object and not a part of the Node, because the Node object was already large, as the design proposal explains.

The entry is immutable except for `allocatable`. A changed `nodeID` or topology requires the driver to register again.

### VolumeAttachment: the order to attach

A cluster-wide object that says "this volume should be attached to this node". The attach-detach controller creates and deletes it. The external-attacher fulfils it and writes the `status`.

| Field | Written by | Content |
|---|---|---|
| `spec.attacher` | Attach-detach controller | The driver's name |
| `spec.source.persistentVolumeName` | Attach-detach controller | The PV |
| `spec.nodeName` | Attach-detach controller | The node |
| `status.attached` | external-attacher | `true` after the call succeeded |
| `status.attachmentMetadata` | external-attacher | What the driver returned for the node, such as a device number |
| `status.attachError`, `status.detachError` | external-attacher | The last error. `attachError` also carries the gRPC code. |

The name is `csi-` followed by a SHA-256 hash of volume handle, driver name and node name. So a controller that crashed after the creation finds the same object again, and never creates a second one.

**Why its own object?** The proposal considered a list of nodes inside the PersistentVolume. It was rejected, because creating and deleting an object is easier to manage and has fewer corner cases. Deletion fits especially well. The attacher puts a **finalizer** on the object, for example `external-attacher/csi-storage-example-com`. A finalizer is a marker that delays the real deletion until its owner removes it. "Please detach" is a delete request, and "detached" is the moment when the object disappears.

### CSIStorageCapacity: how much is left

A namespaced object: "for this class, in this part of the cluster, so much is free". The external-provisioner writes these objects if it runs with `--enable-capacity`. It calls `GetCapacity` for every combination of class and topology segment, by default once per minute, and only for classes with `WaitForFirstConsumer`. The objects live in the provisioner's namespace and are owned by the driver's workload, so that they disappear with it.

They have an effect only if the CSIDriver has `storageCapacity: true`. How the scheduler uses them is in [[02 - Persistent Volumes, Claims and Storage Classes]].

> [!info] The order of installation matters
> The API documentation warns: once `storageCapacity` is `true`, new volumes with late binding wait until suitable objects exist. The field can be changed later. So you can publish the numbers first and switch on the check afterwards.

## One volume, end to end

The example: a StatefulSet pod `orders-db-0` in the namespace `shop` uses the claim `data-orders-db-0`. Its class uses the driver `csi.storage.example.com` and `WaitForFirstConsumer`. The driver has all capabilities. The nodes are `n1` and `n3`. The storage system will call the disk `vol-7f3a`.

```mermaid
sequenceDiagram
  participant S as "Scheduler"
  participant A as "API server"
  participant D as "Attach-detach controller"
  participant P as "Provisioner"
  participant T as "Attacher"
  participant K as "kubelet on n1"
  participant V as "Driver"
  S->>A: "claim: selected-node = n1"
  P->>V: "CreateVolume"
  P->>A: "create PV, handle vol-7f3a"
  S->>A: "bind pod to n1"
  par "attach"
    D->>A: "create VolumeAttachment"
    T->>V: "ControllerPublishVolume(vol-7f3a, machine-0042)"
    T->>A: "status.attached = true"
    D->>A: "node.status.volumesAttached"
  and "announce"
    K->>A: "node.status.volumesInUse"
  end
  K->>V: "NodeStageVolume"
  K->>V: "NodePublishVolume"
  K->>K: "fsGroup, then sandbox and containers"
```

### Provision

1. The scheduler chooses `n1` and writes the annotation `volume.kubernetes.io/selected-node` to the claim. The PV controller adds the name of the responsible provisioner. Both steps are described in [[02 - Persistent Volumes, Claims and Storage Classes]].
2. The **external-provisioner** sees its own name on the claim. It builds the request:
   - `name`: `pvc-<UID of the claim>`. This makes the call idempotent. After a crash, the same claim gives the same name, and the driver finds the disk that it has already created.
   - `capacity_range`, `volume_capabilities` (access mode, filesystem type, mount options) and `parameters`, taken from the claim and the class. Parameters that start with `csi.storage.k8s.io/` are meant for the sidecar and are removed.
   - `accessibility_requirements`: a list of allowed locations and an ordered list of preferred ones. The location of `n1` comes first.
3. It calls **`CreateVolume`**, with a timeout of 10 seconds by default. The driver answers with the `volume_id`, the real size, a `volume_context` (free-form data for later calls) and the location.
4. It creates the PersistentVolume. `volumeHandle` is `vol-7f3a`, `volumeAttributes` is the volume context, and `nodeAffinity` comes from the location.

If creating the PV fails again and again, the provisioner tries to delete the disk. If that fails too, the event `ProvisioningCleanupFailed` asks a person to do it.

The answer to an error depends on its type:

| Result of `CreateVolume` | What the provisioner does |
|---|---|
| Timeout, `Unavailable`, `Canceled`, `Aborted` | The disk may be in the making. It repeats the same call until it gets a final answer. It remembers the claim in memory and continues even if the claim is deleted in the meantime. A restart loses this memory, and then a disk can be left behind. |
| `ResourceExhausted`, node selected, driver with topology | Removes `selected-node`, so that the scheduler chooses again |
| `InvalidArgument` | Final. Retries are slowed down much more, because the same request cannot succeed. |
| Any other code | Final for this attempt. It tries again with a growing delay, from 1 second to 5 minutes. |

### Attach

When the claim is bound, the scheduler binds the pod to `n1`. From now on, two loops work at the same time and meet again later.

The **attach-detach controller** in `kube-controller-manager`:

5. It sees a pod with a node and adds the pair "`vol-7f3a` on `n1`" to its in-memory list of what should be attached. The code calls this list the *desired state of the world*, and the list of what is attached the *actual state of the world*.
6. Its reconciler runs every 100 ms. The pair is wanted and not attached. If the PV allows only one node and is still attached to another one, the controller stops here and records an event (see "The guard against two nodes"). Otherwise it creates the VolumeAttachment.
7. It waits up to 2 minutes for `status.attached`, reading from its local cache.

The **external-attacher**:

8. It sees the new VolumeAttachment with its driver's name.
9. It puts its finalizer on the PV, and then its finalizer and the node ID on the VolumeAttachment. Both come **before** the call. From this moment neither object can vanish while the disk might be attached.
10. It looks up `nodeID` in the CSINode and calls **`ControllerPublishVolume`**, with a timeout of 15 seconds by default. The driver tells the storage system to connect `vol-7f3a` to `machine-0042`.
11. It writes `status.attached: true`, and the driver's `publish_context` into `status.attachmentMetadata`.

Back in the controller:

12. It records the event `SuccessfulAttachVolume` on the pod and adds the volume to **`node.status.volumesAttached`**.

> [!info] Two programs retry independently
> The attacher retries a failed call after 1 second, then with doubled delays up to 5 minutes. The controller sees `attachError`, records `FailedAttachVolume`, and starts its own waiting again after 500 ms, doubled up to about 2 minutes. So the events on the pod do not show the rhythm of the calls to the driver. Look at the VolumeAttachment for the last real error.

### The handshake on the Node object

Meanwhile, the **kubelet** on `n1` has seen the pod as well:

13. Its volume manager adds the volume to its own list of what should be mounted. It then reports the volume in **`node.status.volumesInUse`**. This status is written every 10 seconds, so this can take that long.
14. It waits until its own report has reached the API server **and** the volume appears in `volumesAttached`.

The two lists are a lock between two programs that never talk to each other:

| List | Written by | Means |
|---|---|---|
| `volumesInUse` | kubelet | "I use this volume, or I am about to. Do not detach it." |
| `volumesAttached` | Attach-detach controller | "It is attached. You may start." |

Each side announces its own intention first, and then reads the list of the other. For a detach, the controller removes the volume from `volumesAttached` **before** it reads `volumesInUse` once more, directly from the API server. So whatever the order of events, at least one side sees the other and steps back. Without this, the controller could detach a disk at the very moment when the kubelet starts to mount it for a new pod. (Derived from `reconciler.go` of the attach-detach controller and `GenerateVerifyControllerAttachedVolumeFunc`.)

### Stage

15. The kubelet checks that the PV's `nodeAffinity` accepts this node. For `ReadWriteOncePod` it checks that no other pod here uses the volume. It reads the VolumeAttachment and checks `status.attached` once more.
16. It creates the staging directory and writes a small file, `vol_data.json`, next to it. The file names the driver and the volume. It is the kubelet's memory across a restart.
17. It calls **`NodeStageVolume`** with the `publish_context`, the staging path, the filesystem type and the mount options, with a timeout of 2 minutes. The driver finds the device, creates a filesystem if the device is empty, and mounts it.

A second pod on the same node with the same volume skips this step.

### Publish

18. It creates the pod's volume directory with another `vol_data.json` and calls **`NodePublishVolume`** with the staging path and the target path. The driver makes the bind mount.
19. If the CSIDriver asks for it, this call also carries the pod's name and tokens.
20. The kubelet applies `fsGroup`, unless the driver did.
21. If the PV is larger than the claim's `status.capacity`, it calls **`NodeExpandVolume`** to grow the filesystem.
22. All volumes are ready. The kubelet creates the sandbox and starts the containers.

| Path on the node | Content |
|---|---|
| `/var/lib/kubelet/plugins/kubernetes.io/csi/<driver>/<SHA-256 of the volume handle>/globalmount` | Staging path |
| `/var/lib/kubelet/pods/<pod UID>/volumes/kubernetes.io~csi/<PV name>/mount` | Target path |

**Raw block volumes** use the same calls. The driver places a device file at the target path instead of a directory, and the paths are below `/var/lib/kubelet/plugins/kubernetes.io/csi/volumeDevices/`. There is no `fsGroup` walk.

### The way back

The pod is deleted.

```mermaid
sequenceDiagram
  participant K as "kubelet on n1"
  participant V as "Driver"
  participant A as "API server"
  participant D as "Attach-detach controller"
  participant T as "Attacher"
  K->>K: "containers have ended"
  K->>V: "NodeUnpublishVolume"
  K->>A: "pod can now be removed"
  K->>V: "NodeUnstageVolume"
  K->>A: "remove from volumesInUse"
  D->>A: "remove from volumesAttached"
  D->>A: "read the Node: still in use?"
  D->>A: "delete VolumeAttachment"
  T->>V: "ControllerUnpublishVolume"
  T->>A: "remove finalizer, object disappears"
```

1. **Containers first.** The volume stays mounted until the last container of the pod has ended.
2. **Unpublish.** The kubelet calls **`NodeUnpublishVolume`** and removes the pod's directory. Only then can the Pod object disappear from the API.
3. **Unstage.** If no other pod on the node uses the volume, the kubelet checks that nothing else is mounted from the staging directory, and calls **`NodeUnstageVolume`**. The driver flushes and unmounts the filesystem. The Pod object does **not** wait for this.
4. **Release.** The kubelet drops the volume from `volumesInUse` with its next status update, at most about 10 seconds later.
5. **Detach.** The controller no longer finds a pod that wants the volume on `n1`. It sees that the volume is not in use, removes it from `volumesAttached`, reads the Node again, and deletes the VolumeAttachment.
6. The object now has a `deletionTimestamp`, but the finalizer holds it. The attacher calls **`ControllerUnpublishVolume`** and removes the finalizer. The object is gone. That is the signal that the volume is free.
7. **Attach elsewhere.** If the replacement pod runs on `n3`, its VolumeAttachment is created only now.

If the **claim** is deleted and the policy is `Delete`, the provisioner follows. It refuses while any VolumeAttachment for the PV exists, with the event text `is still attached to node`. Then it calls **`DeleteVolume`**, deletes the PV and removes its own finalizer. This check exists only if the driver has the attach capability.

### Growing the volume

The external-resizer calls **`ControllerExpandVolume`** and raises the size of the PV. The driver's answer contains `node_expansion_required`. If it is true, the kubelet calls **`NodeExpandVolume`** on the node where the volume is mounted, for a running pod or at the next mount. If a driver can only grow volumes that are not in use, it answers `FailedPrecondition`, and the resizer waits until no pod uses the claim. The status fields and the recovery from errors are in [[02 - Persistent Volumes, Claims and Storage Classes]].

## The guard against two nodes

For a volume with `ReadWriteOnce` or `ReadWriteOncePod`, the attach-detach controller allows one attachment at a time. The test is on the PV's access modes: if they include `ReadWriteMany` or `ReadOnlyMany`, or if none are set, several are allowed (`IsMultiAttachAllowed`).

When a second node wants the volume, the controller does not call anything. It records one `FailedAttachVolume` event per pod and waits:

```text
Waiting for detach for volume "pvc-..." Volume is already used by pod(s) orders-db-0
Waiting for detach for volume "pvc-..." Volume is already exclusively attached to one node, waiting on detach before it can be attached to another node
```

The first text means that a pod still holds the volume. The second means that the pod is gone and the detach is in progress. Older versions of Kubernetes wrote `Multi-Attach error` here. The v1.38.0 source no longer contains this text, so an alert that searches for it finds nothing.

Three details that matter:

- **Only confirmed attachments count.** After a failed attach or a failed detach, the controller marks the volume on that node as *uncertain*. It then tries to detach it there, and it runs only one operation per volume at a time. But an uncertain attachment does not stop a later attach to another node (derived from `GetNodesForAttachedVolume` in `actual_state_of_world.go`). In this case the driver has to refuse.
- **The guard is only as good as the attach step.** Volumes without one, and volumes with a "many" mode, have no guard in Kubernetes. The storage system or the application must protect the data.
- **The driver is the last guard.** For a single-node volume that is still attached elsewhere, the specification demands `FAILED_PRECONDITION` from `ControllerPublishVolume`.

## When a node dies

This is the part that surprises people, so it needs care. The node `n1` loses power while `orders-db-0` runs on it.

### What happens by itself

| Time | Event |
|---|---|
| 0 s | The kubelet is gone. Its last status stays in the API: the volume is in `volumesInUse`, and the containers are `running`. |
| 40 to 60 s | The node becomes not ready and gets the `unreachable` taint. |
| 340 to 360 s | The toleration of 300 seconds ends. The pod gets a `deletionTimestamp`. The ranges are derived in [[05 - Node Lifecycle, Heartbeats and Failure Handling]]. |
| After that | **Nothing.** |

The pod cannot disappear, because only the kubelet on `n1` could confirm that its containers have ended. For a StatefulSet, no replacement is created while the old Pod object exists ([[05 - StatefulSets]]). A Deployment does create a replacement on another node, but it waits in `ContainerCreating` with `Volume is already used by pod(s)`.

Waiting is the right default. From the outside, a dead node and a node behind a broken network look the same. In the second case the database still runs and still writes. If the disk were attached to a second machine now, two kernels would write to one ext4 filesystem, and it would be destroyed.

### The 6-minute timer

The controller has a timer for nodes that do not answer. The documentation describes it like this: when a pod deletion has not succeeded for 6 minutes, Kubernetes force detaches the volumes, if the node is unhealthy at that moment. It also says that this breaks the CSI specification if something on the node still uses the volume, and that data may be corrupted.

In the code, the timer starts at a precise moment: when **no pod wants the volume on that node any more**. A pod stops counting when one of these is true (derived from `IsPodTerminated` and the controller's populator):

- its phase is `Succeeded` or `Failed`;
- it is being deleted **and** its status shows no running container;
- the Pod object is gone.

A pod on a dead node meets none of them. Its last status says `running` for ever. So the 6 minutes begin only after somebody has removed the Pod object.

> [!warning] Do not plan with an automatic failover after 6 minutes
> For a pod that was running when its node died, v1.38.0 does not start the timer by itself, although the documentation can be read that way. A single-replica database on a network disk stays down until a person or a tool acts. Test this in a throwaway cluster before you promise a recovery time.

When the timer has run out, the volume is detached only if the node is not ready. On a **healthy** node a mounted volume is never force detached, however long the unmount takes. The timer is kept in memory. If `kube-controller-manager` restarts, it begins again. The flag `--disable-force-detach-on-timeout` switches the timer off completely.

### The three ways out

| Action | What follows | Time until detach | Safe only if |
|---|---|---|---|
| Taint `node.kubernetes.io/out-of-service` on the node | The pod garbage collector force deletes the terminating pods of the not-ready node. The controller ignores `volumesInUse` and detaches at once. | Up to one collector cycle (20 s) after the pods are terminating | The node is off |
| Delete the Node object | `volumesInUse` disappears with it. The garbage collector removes the orphaned pods, and the detach follows without any timer. | About 40 to 80 s (a quarantine of 40 s, checked every 20 s) | The node is off |
| Force delete the pod | The Pod object is removed. The timer starts. | 6 minutes | The node is off. A StatefulSet otherwise runs two copies. |

If the node simply comes back, the kubelet finds the deleted pods, unmounts their volumes and reports it, and the normal way back finishes.

The **out-of-service taint** is the documented way for a node that was shut down without warning (stable, and no longer behind a feature gate). The steps:

1. Verify that the machine is really powered off. "Not reachable" is not enough, and neither is "restarting".
2. Add the taint, for example `node.kubernetes.io/out-of-service=nodeshutdown:NoExecute`. The documentation allows `NoExecute` or `NoSchedule`. With `NoExecute`, pods that are not yet terminating are deleted at once, so you do not wait for the 300 seconds. With `NoSchedule`, only pods that are already terminating are removed (derived from `gc_controller.go`).
3. Wait until the pods run elsewhere.
4. When the node has recovered, remove the taint yourself. Nobody else does.

> [!danger] Never put this taint on a node that is running
> The attach-detach controller looks only for the taint. It does not check whether the node is ready (derived from `reconciler.go`). On a running node it can detach a disk while the filesystem is still mounted. Data that was not yet written is lost, and the filesystem can be damaged.

**Why not automatic?** KEP-2268 explains that Kubernetes has no good way to tell a dead node from a restarting or partitioned one. What helps is *fencing*: making sure by force that the old machine can no longer write, by switching it off through its management interface or the cloud API. A cloud controller that deletes the Node object after the machine is gone does this for you, because the storage system knows that the machine no longer exists. How nodes are declared dead is in [[05 - Node Lifecycle, Heartbeats and Failure Handling]].

**What the driver learns.** In a forced detach, `ControllerUnpublishVolume` arrives without the unmount calls before it. Specification v1.14.0 has a new alpha field `reason`, with values such as `NODE_CLEANUP_SUCCEEDED` and `NODE_OUT_OF_SERVICE`. The external-attacher v4.13.1 does not send it. So a driver cannot see the difference today.

## Inside the two loops

### The attach-detach controller

| Setting | Value | Source |
|---|---|---|
| Reconcile loop | 100 ms | `DefaultTimerConfig` |
| Removes vanished pods from the desired list | Every minute, in addition to watch events | same |
| Adds pods that events missed | Every 3 minutes | same |
| Checks that attached volumes are still attached | Every minute, `--attach-detach-reconcile-sync-period` | kube-controller-manager reference |
| Waits before a forced detach | 6 minutes, not configurable by a flag | `DefaultTimerConfig` |

Detaches come before attaches in every round, so that a volume that moves between nodes is released first.

**After a restart** the memory is empty. The controller rebuilds it from `volumesAttached` and `volumesInUse` of all nodes, from the pods, and from the VolumeAttachments. A VolumeAttachment that no node reports is taken over as *uncertain*. If a pod wants it, it is attached again. If not, it is detached. This also cleans up attachments whose pod was deleted while the controller was down.

The check once per minute only compares with the VolumeAttachment. If somebody detaches a disk in the cloud console, Kubernetes notices only when the driver supports `LIST_VOLUMES` and `LIST_VOLUMES_PUBLISHED_NODES`. Then the attacher compares the real list with its objects every minute and repairs differences.

### The kubelet volume manager

The loops of the volume manager are described in [[01 - Volumes and Ephemeral Storage]]. For CSI, the restart is the interesting case.

A running container keeps its mounts when the kubelet restarts. The new kubelet has an empty memory. It walks through the pod directories and reads every `vol_data.json`. Each volume it finds is recorded as *uncertain*. It does not unmount anything until it knows all pods that should run. Otherwise it would tear down volumes of pods that it has simply not heard of yet. Then pods that still exist confirm their volumes, by repeating the idempotent calls, and the rest is unmounted.

> [!warning] A staged volume can be forgotten
> The walk starts from pod directories. A pod may disappear after unpublish, while unstage is still running. If the kubelet restarts or the node reboots in this window, no pod directory names the staged volume any more. It is missing from `volumesInUse`, so the controller may attach it to another node although it was never unstaged here. A node drain followed by a quick reboot is enough (KEP-6058). The feature gate `CSIGlobalMountReconstruction` (alpha in v1.38, off) also searches the staging directories.
>
> Until then, after a drain and before a reboot, wait until the VolumeAttachments of the drained pods are gone from this node. They disappear only after the unstage.

## Who sets the file ownership

A pod can ask with `fsGroup` that the files of a volume belong to a certain group ([[01 - Volumes and Ephemeral Storage]]). For a CSI volume, the kubelet decides in this order (derived from `csi_mounter.go`):

1. **The driver has the capability `VOLUME_MOUNT_GROUP`.** The kubelet passes the group number with stage and publish, and does nothing itself. `fsGroupPolicy` and `fsGroupChangePolicy` have no effect.
2. **The pod sets no `fsGroup`, the volume is read-only, or the policy is `None`.** Nothing happens.
3. **The policy is `File`.** The kubelet changes the files, whatever the access mode.
4. **The policy is `ReadWriteOnceWithFSType`, the default.** The kubelet changes the files only if the PV has an `fsType` **and** its access modes contain `ReadWriteOnce` or `ReadWriteOncePod`.

The default is a guess. A volume with a named filesystem and a single node is probably a disk, where changing the owner is possible and safe. A volume without them is probably a shared network directory, where it can be refused by the server or disturb others. `File` and `None` replace the guess with a statement by the vendor.

> [!warning] fsGroup can be ignored without any event
> In case 4, a missing `fsType` on the PV means that nothing is changed. The kubelet writes this only to its log, at verbosity 4. It happens when neither the class sets `csi.storage.k8s.io/fstype` nor the external-provisioner has `--default-fstype`. The driver still creates a filesystem, and the application gets "Permission denied".

## SELinux: labels as a mount option

SELinux is a Linux security module that gives every process and every file a label. A container may only use files whose label fits its own. Traditionally the container runtime changes the label of every file in a volume before the start. With millions of files this takes long.

The alternative is the mount option `-o context=<label>`. The kernel then treats every file on this mount as if it had the label. This takes no time, and nothing on the disk changes. Kubernetes uses it if all of the following is true:

- the node has SELinux enabled;
- the pod uses a claim, and sets `seLinuxOptions` for the pod or for all containers with this volume;
- `spec.securityContext.seLinuxChangePolicy` is not `Recursive`;
- the CSIDriver has `seLinuxMount: true`.

Since v1.37 this applies to all access modes (`SELinuxMount`, stable, on by default). For `ReadWriteOncePod` volumes alone, it is older (stable since v1.36, on since v1.28).

The price: a mounted filesystem has **one** label for the whole node. Two pods with different labels cannot use the volume on one node at the same time. The second stays in `ContainerCreating` with `conflicting SELinux labels of volume`. Before, both could run, for example a privileged backup pod beside the application. If they must share it, both pods have to set `seLinuxChangePolicy: Recursive`.

The documentation strongly recommends a check before an upgrade to v1.37 or later: switch on the `selinux-warning-controller` in `kube-controller-manager`, which is off by default, and look at the metric `selinux_warning_controller_selinux_volume_conflict`. Clusters without SELinux are not affected.

A driver may set `seLinuxMount: true` only if each of its volumes can be mounted separately with its own options. For volumes that are subdirectories of one shared mount, this is wrong.

## Volume limits per node

A machine can hold only so many disks. If the scheduler does not know the limit, pods land on a full node and wait there.

**Where the number comes from.** The driver returns `max_volumes_per_node` in `NodeGetInfo`, and the kubelet writes it to `allocatable.count` in the CSINode. Zero or no value means: no limit is known, and then **the scheduler does not limit anything**.

**How the scheduler counts.** The plugin `NodeVolumeLimits` counts, for each driver, the different volumes that

- pods on this node use through claims, and
- VolumeAttachments name for this node, even if no pod uses them any more.

It adds the volumes of the new pod that are not among them. If the sum is larger than the limit, the node is refused with `node(s) exceed max volume count`. A volume that two pods share counts once. A volume that is still being detached counts.

**When the number is wrong.** Disks attached outside Kubernetes and additional network cards can use the same slots of a machine. Since v1.36 the count can change (`MutableCSINodeAllocatableCount`, stable). If the CSIDriver sets `nodeAllocatableUpdatePeriodSeconds`, two things happen:

- The kubelet calls `NodeGetInfo` again at this interval.
- If an attach fails with `ResourceExhausted`, the kubelet refreshes the number and marks the waiting pod as `Failed` with the reason `VolumeAttachmentLimitExceeded`. This happens when its normal wait for volumes, about 2 minutes, has ended. The pod's controller creates a new pod, and the scheduler now knows better. Without the field, the pod would stay in `ContainerCreating`.

**A node without the driver** has no entry and therefore no limit. A new node can get pods before the driver's pod has registered. They wait, and too many of them may come. With `preventPodSchedulingIfMissing: true` (beta, on since v1.37), the scheduler refuses such nodes with `CSI driver is not installed on the node`. The documentation warns: if you use Cluster Autoscaler, set this only together with its flag `--enable-csi-node-aware-scheduling=true`. Otherwise it may fail to add nodes ([[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]]).

**Without cloud credentials on the nodes.** To know its limit and zone, a node plugin often needs access to the cloud's API. The feature gate `CSIControllerGetNodeInfo` (alpha in v1.38, off) moves the question to the controller, with the new call `ControllerGetNodeInfo`. The node then reports only its ID, in `spec.driverRegistrations` of the CSINode. The external-attacher must complete the entry.

> [!question] Verify against current documentation
> The latest release of the external-attacher when this was written, v4.13.1, contains no code for `ControllerGetNodeInfo`. Without it, the entry stays incomplete, and a driver that is new on a node cannot attach volumes there. Check the release notes of the attacher before you enable the gate.

## Volume health

A disk can fail while it is mounted. The CSI specification has alpha calls with which a driver can report this. Kubernetes shows the reports in status fields if the feature gate `CSIVolumeHealth` is on (alpha, off by default). It was redesigned in v1.37. The older version with events and a kubelet metric is gone.

| Seen from | Call | Made by | Written to |
|---|---|---|---|
| The node, one volume | `NodeGetVolumeHealth` | kubelet, every minute by default | Pod, `status.volumeStatuses[].healthStatus` |
| The node, the whole backend | `NodeGetStorageHealth` | kubelet, at the same interval | CSINode, `status.storageHealth` |
| The controller, one volume | `ControllerListVolumeHealth` or `ControllerGetVolumeHealth` | external-health-monitor-controller | Claim, `status.healthStatus` |

A volume can be reported as `Inaccessible`, `DataLoss` or `Degraded`. The views can differ: one node may have lost its path to a storage system that is healthy.

**Kubernetes only reports. It never reacts.** No pod is moved. For this you need your own alerts or a controller. The calls are new, so check whether your driver supports them.

## From in-tree plugins to CSI

The old cloud plugins are gone from the code. Existing objects that use them keep working through *CSI migration*: every component translates the old volume source into its CSI form in memory and then works as described above. The stored object does not change.

| Old type | CSI driver that must be installed | In-tree code removed in |
|---|---|---|
| `awsElasticBlockStore` | `ebs.csi.aws.com` | v1.27 |
| `azureDisk` | `disk.csi.azure.com` | v1.27 |
| `azureFile` | `file.csi.azure.com` | v1.30 |
| `cinder` | `cinder.csi.openstack.org` | v1.26 |
| `gcePersistentDisk` | `pd.csi.storage.gke.io` | v1.28 |
| `vsphereVolume` | `csi.vsphere.vmware.com` | v1.30 |
| `portworxVolume` | `pxd.portworx.com` | v1.36 |

Translation is always on for these seven. Kubernetes does not install the drivers. If the driver is missing, the volumes cannot be attached, mounted or deleted.

`rbd` and `cephfs` (removed in v1.31) and older types such as `glusterfs` have **no** translation. Volumes of these types no longer work, and the data must be moved to volumes of a CSI driver.

## Worked examples

> [!info] These examples are illustrative
> Names and durations are invented. The order of steps, the timers and the arithmetic are derived from the v1.38.0 source and the sidecars named in the summary. Nothing was captured from a cluster.

### Example 1: finding the VolumeAttachment of a volume

The name is `csi-` plus the SHA-256 hash of three strings without a separator: volume handle, driver, node. For our volume on `n1` the input is `vol-7f3acsi.storage.example.comn1`:

```bash
printf '%s' 'vol-7f3acsi.storage.example.comn1' | sha256sum
```

The object is called `csi-9aceb1f2708677f6457301fc1cd2e4f5c3d019bde3794a4df9b583f1ddecb9bb`. For `n3` the name is `csi-18f5c5538af170eeea55a70e20a3be6a9eb3900f0706a8147aa4036df8c63684`. The node is part of the name, so while a volume moves, two different objects can exist for it.

In practice, a list is easier:

```bash
kubectl get volumeattachments -o custom-columns=PV:.spec.source.persistentVolumeName,NODE:.spec.nodeName,ATTACHED:.status.attached,DELETING:.metadata.deletionTimestamp
```

### Example 2: how long does a move take?

`orders-db-0` is deleted, and its replacement runs on `n3`. Assumed: the database stops in 5 s, unmounting takes 2 s, and detaching and attaching take 10 s each.

| Part | Duration | Comes from |
|---|---|---|
| Containers stop | 5 s | The application |
| Unpublish and unstage | 2 s | The driver on `n1` |
| `volumesInUse` is updated | 0 to 10 s | The kubelet's status interval |
| Detach | 10 s | The storage system |
| Attach | 10 s | The storage system |
| The controller notices each result | 0 to about 1 s, twice | It looks at the VolumeAttachment every 0.5 s at first, and then less and less often, up to every 7 s. After 10 s the interval is about 1 s. |
| Stage and publish | 3 s | The driver on `n3` |

At best this is 5 + 2 + 0 + 10 + 10 + 0 + 3 = **30 s**. At worst it is 30 + 10 + 2 = **42 s**. The largest part, 20 s, belongs to the storage system, and no setting in Kubernetes makes it faster.

### Example 3: three ways out of a dead node

`n1` loses power at 0 s. Detach plus attach take 20 s together.

| Path | Actions | Detach starts | Database can start |
|---|---|---|---|
| Nobody acts | None | Never | Never, until `n1` returns |
| Out-of-service taint with `NoExecute`, set at 120 s after checking the power | The pod is marked for deletion at 120 s, and is force deleted by the garbage collector within 20 s | Up to 140 s | About 160 s |
| Node object deleted at 120 s | Quarantine and collector cycles take 40 to 80 s | 160 to 200 s | 180 to 220 s |
| Pod force deleted at 400 s | The timer of 360 s begins | 760 s | 780 s |

The last path is the slowest and just as dangerous, because it relies on the same assumption: that `n1` is off.

### Example 4: does the pod fit?

The driver reports a limit of 25 for `n3`.

| Counted | Number |
|---|---|
| Different volumes used by pods on `n3` | 20 |
| VolumeAttachments for `n3` | 22: the same 20, and 2 that are being detached |
| Occupied | 20 + 2 = 22 |

A new pod with 3 claims: 22 + 3 = 25, not more than 25. It fits. A new pod with 4 claims: 26. It is refused. If one of the 4 volumes is already used on `n3` by another pod, only 3 are new, and it fits.

### Example 5: the storage is slower than the timeout

An attach takes 40 s, and the attacher gives up on each call after 15 s.

1. The first call ends with `DeadlineExceeded`. The attacher stores `attachError`. The pod gets a `FailedAttachVolume` event.
2. The storage system goes on working. The attacher repeats the same call after a short wait.
3. A good driver sees that this attach is already running, and waits for it or answers `ABORTED`.
4. Two calls cover at most 30 s of waiting, so the call that succeeds is the third or a later one.

The volume is attached in the end, but the events look like an error. If this is normal for your storage, raise `--timeout` of the sidecar above the usual duration.

## Good practice

- **Install the CSIDriver object with the driver, and set `attachRequired: false` if there is no attach step.** Documented: attach operations are then skipped altogether.
- **Set `fsGroupPolicy` explicitly to `File` or `None`.** Rule of thumb: the default depends on `fsType` and access mode, and fails silently. To test, mount a volume in a pod with `fsGroup` and look at the group of its root directory.
- **Run the controller pod with two replicas and `--leader-election`.** Documented for the provisioner: leader election is mandatory with several replicas. Without a running controller pod, existing volumes keep working, but nothing can be created, attached or detached.
- **Give the node pod the priority class `system-node-critical` and tolerations for all taints.** Rule of thumb: without the driver on the node, volumes cannot be unmounted, so it must be the last pod to leave. To test, drain a node with a mounted volume and watch its VolumeAttachments disappear.
- **Configure graceful node shutdown by priority.** Rule of thumb, from the source: the kubelet waits for the unmounts of one priority group before it stops the next, so that a driver in the highest group can still work (`nodeshutdown_manager.go`). See [[10 - Disruptions, Eviction and Graceful Shutdown]].
- **Treat the node pod as root on the node.** It is privileged and mounts host directories. Restrict who can change it, and check where the image comes from ([[09 - Image and Supply Chain Security]]).
- **Match the sidecar timeouts to the storage.** Documented: the value should cover the majority of calls.
- **Write down the procedure for a dead node** before you need it: who checks the power, how, and who sets the taint.
- **Never remove a finalizer from a VolumeAttachment to "unblock" it**, unless you have checked in the storage system that the disk is detached. Rule of thumb: the finalizer is the only record that `ControllerUnpublishVolume` is still owed.
- **Uninstall a driver last.** Rule of thumb: first delete the pods and volumes that use it. Afterwards nobody can detach or delete them.

### What the node pod needs

This skeleton shows the parts that all node plugins share. The driver image and its arguments are placeholders.

```yaml
apiVersion: apps/v1
kind: DaemonSet
metadata:
  name: csi-storage-node
  namespace: storage-system
spec:
  selector:
    matchLabels:
      app: csi-storage-node
  template:
    metadata:
      labels:
        app: csi-storage-node
    spec:
      priorityClassName: system-node-critical
      tolerations:
        - operator: Exists
      containers:
        - name: driver
          image: registry.example.com/csi-storage-driver:3.1.0
          env:
            - name: CSI_ENDPOINT
              value: unix:///csi/csi.sock
          securityContext:
            privileged: true
          ports:
            - name: healthz
              containerPort: 9808
          livenessProbe:
            httpGet:
              path: /healthz
              port: healthz
            periodSeconds: 10
            timeoutSeconds: 5
            failureThreshold: 5
          volumeMounts:
            - name: socket
              mountPath: /csi
            - name: kubelet
              mountPath: /var/lib/kubelet
              mountPropagation: Bidirectional
            - name: dev
              mountPath: /dev
        - name: registrar
          image: registry.k8s.io/sig-storage/csi-node-driver-registrar:v2.18.1
          args:
            - --csi-address=/csi/csi.sock
            - --kubelet-registration-path=/var/lib/kubelet/plugins/csi.storage.example.com/csi.sock
          volumeMounts:
            - name: socket
              mountPath: /csi
            - name: registration
              mountPath: /registration
        - name: liveness-probe
          image: registry.k8s.io/sig-storage/livenessprobe:v2.20.1
          args:
            - --csi-address=/csi/csi.sock
          volumeMounts:
            - name: socket
              mountPath: /csi
      volumes:
        - name: socket
          hostPath:
            path: /var/lib/kubelet/plugins/csi.storage.example.com
            type: DirectoryOrCreate
        - name: registration
          hostPath:
            path: /var/lib/kubelet/plugins_registry
            type: Directory
        - name: kubelet
          hostPath:
            path: /var/lib/kubelet
            type: Directory
        - name: dev
          hostPath:
            path: /dev
```

Three points are easy to get wrong:

- **`Bidirectional`** makes the mounts of the driver visible to the host and thus to the kubelet. Without it, the driver reports success, and the pod sees an empty directory. It requires a privileged container.
- **`/var/lib/kubelet` has the same path inside and outside.** The kubelet sends absolute paths, and the driver must find them.
- **The liveness probe belongs to the driver's container**, although the sidecar answers it. So the driver is restarted, and not the sidecar.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `Waiting for detach for volume ... Volume is already used by pod(s)` | Another pod on another node uses the volume, or its node is dead | Stop the other pod. For a Deployment with one replica and such a volume, use the strategy `Recreate`. For a dead node, see above. |
| `... already exclusively attached to one node, waiting on detach` for minutes | Unmount or detach is stuck | Look at `volumesInUse` of the old node, then at `detachError` of the VolumeAttachment |
| `timed out waiting for external-attacher of ... CSI driver to attach volume` | The attacher does not run, or it gets no answer from the driver | Check the controller pod. If the driver has no attach step, set `attachRequired: false`. |
| `CSINode ... does not contain driver ...` in `attachError` | The node pod of the driver does not run there, or has not registered | Check the DaemonSet pod and the registrar's log on that node |
| `driver name ... not found in the list of registered CSI drivers` in `FailedMount` | Same, seen by the kubelet | Same |
| VolumeAttachment has a `deletionTimestamp` and stays | The attacher is gone, or `ControllerUnpublishVolume` fails | Read `detachError`. Reinstall the driver if it was removed too early. |
| `ResourceExhausted` in `attachError` | The machine has no free slot | Move pods. Check `allocatable.count`, and set `nodeAllocatableUpdatePeriodSeconds`. |
| Pod `Pending`, `node(s) exceed max volume count` | Limit reached on every node | Add nodes, or use fewer and larger volumes |
| `the device mount path ... is still mounted by other references` in the kubelet log | Something on the host still has a mount from the staging directory | Find and end it, for example a container that mounts host directories |
| "Permission denied" although `fsGroup` is set | The policy does not apply, see "Who sets the file ownership" | Set `fsType` in the class, or `fsGroupPolicy: File` |
| `conflicting SELinux labels of volume` | Two pods with different labels share a volume on one node | `seLinuxChangePolicy: Recursive` on both pods |
| `detected topology value collision` in the registrar's log | The Node has the label with another value | Correct the label or the driver's configuration |
| Mount succeeds, the directory in the pod is empty | `mountPropagation: Bidirectional` is missing in the driver's DaemonSet | Add it and restart the pods |

## Debugging

### Find the step

```mermaid
flowchart TD
  A{"Is the claim Bound?"} -- "no" --> A1["Provision: events of the claim, provisioner log"]
  A -- "yes" --> B{"Does a VolumeAttachment for this node exist?"}
  B -- "no" --> B1["Events of the pod: waiting for detach? Is attachRequired false?"]
  B -- "yes" --> C{"status.attached true?"}
  C -- "no" --> C1["Attach: attachError, attacher and driver log in the controller pod"]
  C -- "yes" --> D{"Is the volume in node.status.volumesAttached?"}
  D -- "no" --> D1["kube-controller-manager log"]
  D -- "yes" --> E["Stage or publish: FailedMount events, driver log on THIS node, kubelet log"]
```

Useful read-only commands:

```bash
kubectl -n shop describe pod orders-db-0
kubectl get pv -o custom-columns=NAME:.metadata.name,DRIVER:.spec.csi.driver,HANDLE:.spec.csi.volumeHandle,CLAIM:.spec.claimRef.name
kubectl describe volumeattachment csi-9aceb1f2708677f6457301fc1cd2e4f5c3d019bde3794a4df9b583f1ddecb9bb
kubectl get csidriver csi.storage.example.com -o yaml
kubectl get csinode n1 -o yaml
kubectl get node n1 -o jsonpath='{.status.volumesInUse}{"\n"}{.status.volumesAttached}{"\n"}'
kubectl -n storage-system logs deployment/csi-storage-controller -c csi-attacher
kubectl -n storage-system get pods -o wide --field-selector spec.nodeName=n1
```

Read the error text from the end. An event such as `MountVolume.MountDevice failed for volume "pvc-..." : rpc error: code = Internal desc = ...` has three parts:

| Part | Tells you |
|---|---|
| `AttachVolume.Attach`, `MountVolume.MountDevice`, `MountVolume.SetUp` | The step: attach, stage, publish |
| `rpc error: code = ...` | The driver answered. The code tells you whether the result is final. |
| `desc = ...` | The driver's own words. The answer is usually here. |

If there is no `rpc error`, the driver was not reached, or the problem is in Kubernetes: a missing Secret, a missing driver, an old attachment.

### Metrics

| Metric | From | Shows |
|---|---|---|
| `csi_operations_seconds` | kubelet | Duration of node calls, by driver, method and gRPC code (alpha) |
| `csi_sidecar_operations_seconds` | Sidecars with `--http-endpoint` | The same for controller calls |
| `attach_detach_controller_attachdetach_controller_forced_detaches` | kube-controller-manager | Forced detaches, with the reason `timeout` or `out-of-service` (alpha). Every increase deserves a look. |
| `reconstruct_volume_operations_errors_total` | kubelet | Volumes that a restarted kubelet could not recognise |

A small detail: the reason `timeout` is also counted for a detach from a healthy node, if the volume was unmounted only after more than 6 minutes. In this case nothing dangerous happened (derived from `reconciler.go`).

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Start of the 6-minute timer | "Node Shutdowns", forced storage detach: when a pod deletion has not succeeded for 6 minutes, volumes are force detached if the node is unhealthy | The timer starts when no pod wants the volume on the node any more. A terminating pod whose last status shows running containers still wants it (`IsPodTerminated` in `pkg/volume/util/util.go`, `reconciler.go`). | After a power loss, nothing is detached until the Pod object is removed. Plan an action, not a waiting time. |
| Where a pod shows volume health | "Volume Health Monitoring": `pod.status.volumeHealth` | The field is `status.volumeStatuses[].healthStatus`. A comment in the API type says that `volumeHealth` was moved (`staging/src/k8s.io/api/core/v1/types.go`). | Use the second name in queries |
| Default volume limits | "Node-specific Volume Limits": the scheduler has default limits of 39 (EBS), 16 (Google) and 16 (Azure) | `NodeVolumeLimits` knows only the numbers in CSINode objects (`nodevolumelimits/csi.go`). Without a number there is no limit. | Check that your driver reports `allocatable.count` |
| Controller-side node information | Same page: usable with the external-attacher's feature gate `CSIControllerGetNodeInfo` | kubelet and API server support it. external-attacher v4.13.1 has no such gate and no such code. | Do not enable the gate before a suitable attacher is released |
| Old CSI versions | "Volumes", csi: support for CSI 0.2 and 0.3 is deprecated and will be removed | A comment in `pkg/volume/csi/csi_plugin.go` says that 0.x is not supported since v1.17 | Only drivers for CSI 1.x work |
| Scope of `seLinuxMount` | CSIDriver API reference: used for `ReadWriteOncePod` volumes. "Configure a Security Context": used for all eligible volumes since v1.37. | All persistent volumes, because `SELinuxMount` is on (`VolumeSupportsSELinuxMount`) | The second page is right. Expect the effect on shared volumes too. |
| Provisioner timeout | external-provisioner README, error handling: 15 seconds by default | `--timeout` defaults to 10 seconds (`cmd/csi-provisioner/csi-provisioner.go`, v6.4.1) | Set the flag explicitly |

## Checklist

- [ ] I can name the four steps of a volume, the CSI call for each, and the program that makes it.
- [ ] I know why the attach-detach controller writes an object and does not call the driver.
- [ ] I can find the VolumeAttachment of a volume and read its last error.
- [ ] My CSIDriver objects set `attachRequired` and `fsGroupPolicy` on purpose.
- [ ] Every node reports `allocatable.count` for every block storage driver.
- [ ] The driver's node pods tolerate all taints and have the highest priority.
- [ ] There is a written procedure for a dead node, and it starts with checking the power.
- [ ] An alert watches forced detaches and VolumeAttachments that have been deleting for a long time.
- [ ] If the nodes use SELinux, I have checked for pods that share volumes with different labels.

## Try it yourself

These need a throwaway cluster with a CSI driver, which you can afford to break. For the third exercise the driver needs an attach step.

1. **Watch a move.** Goal: see the lock at work. Watch VolumeAttachments and the two lists in the status of two nodes, while a pod with a `ReadWriteOnce` claim moves from one to the other. Observe which list changes first in each direction, and how long each change takes.
2. **Remove the translator.** Goal: separate the driver from its sidecars. Scale the driver's controller Deployment to zero, then start a pod with an existing claim, and delete another pod with a volume. Observe which objects are created, what stays in which state, and what happens when the Deployment returns.
3. **Lose a node.** Goal: check the claim of this file about the timer. Switch off a node with a running StatefulSet pod that has a volume. Observe the pod's container status, the VolumeAttachment and the events for at least 15 minutes. Then use the documented procedure and compare the times.
4. **Break the ownership.** Goal: see the silent case. Use a class without a filesystem type and a pod with `fsGroup` that does not run as root. Observe the PV's `fsType`, the group of the volume's root directory, and what the events say.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Volumes, sections on out-of-tree plugins, csi and CSI migration: `/docs/concepts/storage/volumes/`
- Volume Types, removed types: `/docs/reference/storage/volume-types/`
- Node-specific Volume Limits: `/docs/concepts/storage/storage-limits/`
- Storage Capacity: `/docs/concepts/storage/storage-capacity/`
- Volume Health Monitoring: `/docs/concepts/storage/volume-health-monitoring/`
- Node Shutdowns, non-graceful shutdown and forced detach: `/docs/concepts/cluster-administration/node-shutdown/`
- Configure a Security Context for a Pod or Container: `/docs/tasks/configure-pod-container/security-context/`
- Well-Known Labels, Annotations and Taints: `/docs/reference/labels-annotations-taints/`
- Local Files And Paths Used By The Kubelet: `/docs/reference/node/kubelet-files/`
- kube-controller-manager reference: `/docs/reference/command-line-tools-reference/kube-controller-manager/`
- Kubernetes Metrics Reference: `/docs/reference/instrumentation/metrics/`
- CSIDriver, CSINode, VolumeAttachment, CSIStorageCapacity: `/docs/reference/kubernetes-api/storage/`
- Official CVE Feed: `/docs/reference/issues-security/official-cve-feed/`

Enhancement proposals:

- KEP-1432 Volume Health Monitor, KEP-1710 SELinux relabeling, KEP-2268 Non graceful node shutdown, KEP-4876 Mutable CSINode Allocatable, KEP-4958 CSI Sidecars All in one, KEP-5538 CSI service account tokens via the secrets field, KEP-6011 CSI ControllerGetNodeInfo, KEP-6058 CSI global mount reconstruction
- "CSI Volume Plugins in Kubernetes Design Doc": the GitHub repository `kubernetes/design-proposals-archive`, `storage/container-storage-interface.md`

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/volume/csi/`: `csi_attacher.go`, `csi_mounter.go`, `csi_block.go`, `csi_client.go`, `csi_plugin.go`, `csi_node_updater.go`, `csi_global_volumes.go`, `nodeinfomanager/nodeinfomanager.go`
- `pkg/controller/volume/attachdetach/`: `attach_detach_controller.go`, `reconciler/reconciler.go`, `populator/desired_state_of_world_populator.go`, `cache/actual_state_of_world.go`, `statusupdater/node_status_updater.go`, `metrics/metrics.go`
- `pkg/kubelet/volumemanager/`: `volume_manager.go`, `reconciler/`, `populator/`, `cache/`, `volumehealth/manager.go`
- `pkg/volume/util/operationexecutor/operation_generator.go`, `pkg/volume/util/util.go`, `pkg/volume/util/selinux.go`, `pkg/util/goroutinemap/exponentialbackoff/exponential_backoff.go`
- `pkg/kubelet/kubelet.go`, `pkg/kubelet/kubelet_node_status.go`, `pkg/kubelet/nodeshutdown/nodeshutdown_manager.go`
- `pkg/controller/podgc/gc_controller.go`, `pkg/scheduler/framework/plugins/nodevolumelimits/csi.go`
- `staging/src/k8s.io/api/storage/v1/types.go`, `pkg/apis/storage/v1/defaults.go`, `pkg/apis/storage/validation/validation.go`
- `staging/src/k8s.io/csi-translation-lib/`, `pkg/volume/csimigration/plugin_manager.go`
- `pkg/features/kube_features.go` (feature stages)

Other projects:

- CSI specification: the GitHub repository `container-storage-interface/spec` at tag v1.14.0, `spec.md`, `csi.proto`
- The GitHub repositories `kubernetes-csi/external-provisioner` at tag v6.4.1, `kubernetes-csi/external-attacher` at tag v4.13.1, `kubernetes-csi/external-resizer` at tag v2.3.1, `kubernetes-csi/node-driver-registrar` at tag v2.18.1, `kubernetes-csi/livenessprobe` at tag v2.20.1, `kubernetes-csi/external-health-monitor` at tag v0.19.0: `README.md`, `cmd/`, `pkg/`
- The GitHub repository `kubernetes-sigs/sig-storage-lib-external-provisioner`, version 13 as vendored by the provisioner: `controller/controller.go`, `controller/volume_store.go`
- Kubernetes CSI Developer Documentation: the GitHub repository `kubernetes-csi/docs`, state of 2026-12-16, `book/src/deploying.md`, `skip-attach.md`, `support-fsgroup.md`

## Self-check questions

1. Which program calls `ControllerPublishVolume`, and what makes it do so? Why does `kube-controller-manager` not call it?
2. `CreateVolume` ended with a timeout. Why must the provisioner not simply give up, and why does repeating the call not create a second disk?
3. What do `volumesInUse` and `volumesAttached` mean, who writes each, and why are both needed?
4. A node loses power. A StatefulSet pod with a volume ran on it. What is the state after one hour if nobody acts, and why?
5. Why is the out-of-service taint dangerous on a node that is still running?
6. A VolumeAttachment has had a `deletionTimestamp` for ten minutes. What holds it, and what do you check?
7. A pod with `fsGroup: 2000` cannot write to its new volume. The CSIDriver uses the default policy. What do you look at?
8. The driver's DaemonSet pod is restarted during an update. What happens to pods that already use its volumes, and what to new ones?

> [!success]- Answers
> 1. The external-attacher, because it sees a VolumeAttachment with its driver's name. The driver's code is not trusted on the control plane, and a network connection to it would have to be found and secured. The Kubernetes API serves as the channel.
> 2. The disk may be in the making, and giving up could leave it without an owner. The request carries a name derived from the claim's UID. The call is idempotent, so the driver finds the disk with this name and returns it.
> 3. The kubelet writes `volumesInUse`: "I use it or am about to". The attach-detach controller writes `volumesAttached`: "it is attached, you may start". Each side announces first and then reads the other list. So a detach and a new mount cannot both go ahead.
> 4. The pod is `Terminating`, and the volume is still attached to the dead node. The last reported status says that the containers run, and only the kubelet of that node could say otherwise. The StatefulSet creates no replacement while the Pod object exists, and the 6-minute timer has not started.
> 5. The attach-detach controller then ignores the kubelet's report that the volume is in use. It can detach the disk while the filesystem is still mounted, which can lose or damage data.
> 6. The attacher's finalizer. Check `status.detachError`, whether the attacher runs, and whether the driver is still installed. Do not remove the finalizer before you know that the disk is detached.
> 7. At the PV: is `fsType` set, and do the access modes contain `ReadWriteOnce` or `ReadWriteOncePod`? If not, the default policy skips the change, without an event. Also check whether the driver has `VOLUME_MOUNT_GROUP`, in which case the driver is responsible.
> 8. Existing mounts stay, because they belong to the kernel. During the gap, new mounts, unmounts and attaches to this node fail and are retried until the driver has registered again.

**Next:** [[04 - Volume Snapshots, Clones and Data Sources]]
