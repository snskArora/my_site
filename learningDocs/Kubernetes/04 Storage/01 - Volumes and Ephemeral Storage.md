#kubernetes #storage

# Volumes and Ephemeral Storage

> [!abstract] What you will learn
> - Where every byte that a container writes ends up on the node, and which event deletes it.
> - The difference between a volume and a volume mount, and how the kubelet turns the two into mounts before a container starts.
> - How `emptyDir` works on disk and in memory, what `sizeLimit` really does in each case, and who pays for the memory.
> - Why `hostPath` is a security decision, and what its `type` field checks.
> - When to use image volumes, CSI ephemeral volumes and generic ephemeral volumes.
> - How `subPath`, mount propagation, read-only mounts and `fsGroup` work underneath, including the traps.
> - How the kubelet measures local disk usage, why a limit can be overshot by gigabytes, and which check evicts a pod.

## Summary

A container starts from an image and writes into a thin layer of its own. That layer is thrown away when the container is replaced, and no other container can see it. A **volume** solves both problems. It is a directory (or sometimes a file) that belongs to the pod, or to something outside the pod, and that is mounted into one or more containers.

A pod declares its volumes once, in `spec.volumes`. Each container then says where it wants to see them, in `volumeMounts`. The kubelet, the agent on each node, prepares the volume on the node first. Then it asks the container runtime to mount it into the container.

| Data in | Survives a container restart | Survives the pod | Counted as local ephemeral storage |
|---|---|---|---|
| Container writable layer | No | No | Yes |
| `emptyDir` on disk | Yes | No | Yes |
| `emptyDir` in memory | Yes | No | No, it counts as memory |
| `configMap`, `secret`, `downwardAPI`, `projected`, `image` | Yes | No | Only `configMap` volumes |
| `hostPath` | Yes | Yes, on that node | No |
| Generic ephemeral volume | Yes | No, by default | No, it has its own capacity |
| Persistent volume | Yes | Yes | No |

Five facts prevent most mistakes:

- **`emptyDir` lives as long as the pod, not as long as the container.** It is deleted when the pod ends, also when the pod ends by eviction.
- **A disk-backed `sizeLimit` is not a quota.** The kubelet measures now and then and evicts the pod afterwards. A memory-backed `sizeLimit` is a real limit, enforced by the kernel.
- **Files in a memory-backed volume are memory of the container that wrote them.** Too many files can get the container killed.
- **`readOnly: true` protects one mount, not the volume**, and by default it does not cover filesystems mounted below it.
- **`hostPath` gives a pod a piece of the node.** Treat permission to use it like administrator access to the node.

This file describes Kubernetes v1.38.0 on Linux nodes. Storage that outlives the pod is the subject of [[02 - Persistent Volumes, Claims and Storage Classes]].

## Two halves: volume and volume mount

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: web
  namespace: shop
spec:
  containers:
    - name: web
      image: registry.example.com/web:1.4.2
      securityContext:
        readOnlyRootFilesystem: true
      volumeMounts:
        - name: tmp
          mountPath: /tmp
        - name: spool
          mountPath: /var/spool/web
    - name: shipper
      image: registry.example.com/shipper:2.1.0
      volumeMounts:
        - name: spool
          mountPath: /in
          readOnly: true
  volumes:
    - name: tmp
      emptyDir: {}
    - name: spool
      emptyDir:
        sizeLimit: 500Mi
```

- **The volume** (`spec.volumes[]`) has a name and exactly one source, here `emptyDir`. It exists once per pod.
- **The volume mount** (`volumeMounts[]`) refers to that name. It belongs to one container. The same volume can be mounted at different paths, with different options, in different containers. Above, `web` writes to `spool` and `shipper` can only read it.

The split separates two questions (my explanation, not a documented one). What the storage *is* concerns the pod. Where a program expects it, and whether it may write, concerns the container.

### Rules the API server checks

Derived from `ValidateVolumes` and `ValidateVolumeMounts` in `pkg/apis/core/validation/validation.go`:

- Volume names are DNS labels and are unique in the pod. A volume with two sources is rejected with `may not specify more than 1 volume type`.
- Every mount must name an existing volume. Two mounts of one container cannot have the same `mountPath`. One container may mount the same volume twice at two paths.
- `subPath` must be relative and must not contain `..`.
- **A volume with no source at all becomes an `emptyDir`.** This is a default (`SetDefaults_Volume`). If a source is lost while you edit a manifest, the pod can start with an empty directory where you expected data.

The volumes of a running pod cannot normally be changed. Two exceptions exist: the size of memory-backed `emptyDir` volumes, described below, and an alpha feature for adding volumes, described at the end of the volume types.

### A mount hides what is below it

A mount covers the directory at `mountPath`. Files that the image has there are still in the image, but the container cannot see them. This is normal Linux behaviour. If you want to add one file to a directory of the image, you need `subPath`.

The documentation says that volumes cannot mount within other volumes. This means the volumes themselves: you cannot declare one volume inside another. Nested `mountPath` values in a container are possible, for example `/data` and `/data/cache`. containerd sorts the mounts by depth, so that the outer one is made first (`withMounts` in containerd v2.4.4).

## How a volume reaches the container

There are two mounts, made by two programs. The kubelet prepares the volume under its own directory on the node. The container runtime then makes a **bind mount**, which shows an existing directory at a second place, inside the container's mount namespace ([[02 - Containers from First Principles]]).

```mermaid
sequenceDiagram
    participant W as Kubelet pod worker
    participant P as Volume manager populator
    participant R as Volume manager reconciler
    participant N as Node filesystem
    participant C as Container runtime
    W->>N: Create the pod directories
    W->>P: Process this pod (again)
    P->>P: Add each used volume to the desired state
    R->>R: Compare desired and actual state
    R->>N: Set up each volume (create, mount, write files, fsGroup)
    W->>R: Poll until all volumes are mounted
    W->>C: Create the sandbox, then the containers with their mounts
    C->>N: Bind mount the volume directories into the container
```

### The kubelet volume manager

The volume manager (`pkg/kubelet/volumemanager`) is a control loop inside the kubelet. It keeps two lists in memory: which volumes should be mounted for the pods of this node, and which are mounted. The code calls them the desired and the actual state of the world.

1. The **populator** runs every 100 ms. It adds the volumes of pods that should run, and removes those of pods whose containers have all ended. A volume that no container mounts is skipped. It is never created.
2. The **reconciler** also runs every 100 ms. It unmounts what is no longer wanted, and then mounts what is missing. Unmounts come first, so that a volume can move from a finished pod to a new one.
3. The **pod worker**, the goroutine that handles one pod, waits. It checks every 300 ms, for at most 2 minutes and 3 seconds. If that is not enough, it gives up, frees itself for other updates of the pod, and tries again at the next sync.

When the setup of one volume fails, the kubelet records a `FailedMount` event that starts with `MountVolume.SetUp failed for volume`. It retries with a growing delay, from 500 ms up to 2 minutes and 2 seconds (`pkg/util/goroutinemap/exponentialbackoff`).

Three consequences follow:

- **All volumes come before the first container.** One missing ConfigMap blocks the whole pod, including containers that do not mount it. The pod shows `ContainerCreating`, or `Init:0/N` if it has init containers.
- **Volumes come before the sandbox**, so during this wait the pod has no IP address.
- **Setup is repeatable.** The kubelet may call it again after an error or after its own restart. Every plugin must notice existing work and leave it alone. For `emptyDir`, a marker outside the volume says that it is ready, so a restart of the kubelet does not empty it.

A program inside the kubelet can do what the runtime cannot: it knows the pod, its Secrets and its `fsGroup`. The runtime gets only a list of paths and options. This split allows the same volume plugins to work with every runtime. Image volumes are the exception, see below.

### Where it is on the node

For a kubelet with the default root directory:

| Content | Path |
|---|---|
| Volumes of a pod | `/var/lib/kubelet/pods/<pod UID>/volumes/<plugin>/<volume name>` |
| An `emptyDir` named `spool` | `.../volumes/kubernetes.io~empty-dir/spool` |
| `subPath` mounts | `/var/lib/kubelet/pods/<pod UID>/volume-subpaths/...` |
| Container logs | `/var/log/pods/<namespace>_<pod name>_<pod UID>/...` |
| Images and writable layers | In the container runtime's own directory |

### When volumes are removed

When all containers of a pod have ended for good, the volume manager unmounts and deletes its volumes (`SyncTerminatedPod` in `pkg/kubelet/kubelet.go`). This does **not** wait until somebody deletes the Pod object. A finished Job pod, or an evicted pod, is still listed by `kubectl get pods`, and you can often still read its logs. Its `emptyDir` is already gone. Copy results out before the main process exits.

## The container writable layer

Everything that a process writes outside a volume goes to the writable layer. This is the upper directory of the overlay filesystem described in [[02 - Containers from First Principles]].

- **It is private to one container instance.** After a crash, the kubelet creates a new container from the image, with a new empty layer.
- **It is on the runtime's disk**, which may be a different disk from the one that holds `emptyDir` volumes.
- **It counts as ephemeral storage** of the container, together with the container's logs.
- **The first write to a file from the image copies the whole file** into the layer. Changing one byte of a 2 GB file costs 2 GB.

Rule of thumb: set `readOnlyRootFilesystem: true` and give the program an `emptyDir` for each path it writes to. Writes then happen only where you expect them, and each place can have its own limit. To test it, start the container with the setting and look for "Read-only file system" in its output.

## The volume types at a glance

| Group | Types | Covered in |
|---|---|---|
| Scratch space | `emptyDir` | Below |
| Data from the API | `configMap`, `secret`, `downwardAPI`, `projected` | [[09 - ConfigMaps, Secrets and the Downward API]] |
| Files from a registry | `image` | Below |
| The node itself | `hostPath` | Below |
| A volume from a driver, living with the pod | `csi`, `ephemeral` | Below |
| A volume that outlives the pod | `persistentVolumeClaim` | [[02 - Persistent Volumes, Claims and Storage Classes]] |
| Direct network storage | `nfs`, `iscsi`, `fc` | [[05 - Storage Backends Compared - Cloud Block, Ceph, Longhorn and Local]] |

CSI is the Container Storage Interface, the standard through which storage vendors connect their systems to Kubernetes ([[03 - CSI and How Storage Drivers Work]]).

The in-tree cloud types, such as `awsElasticBlockStore`, are removed, and the documentation refers to CSI drivers for them. `gitRepo` is disabled: since v1.36 its feature gate is locked to off, so the volume cannot be mounted. The documented replacement is an init container that clones the repository into an `emptyDir`. The reason is security. The plugin ran Git on the node with the kubelet's rights, and the official CVE feed lists two vulnerabilities in it (CVE-2024-10220, arbitrary command execution, and CVE-2025-1767, access to repositories of other pods on the node).

### The four types that carry API data

`configMap`, `secret`, `downwardAPI` and `projected` volumes are directories that the kubelet fills with files. They are always mounted read-only. How they are written and refreshed, and why a `subPath` mount of them never changes, is explained in [[09 - ConfigMaps, Secrets and the Downward API]]. For this file, one difference matters: `configMap` volumes are on the node's disk and count as ephemeral storage. The other three are in memory and do not.

A `projected` volume combines several sources in one directory. All sources must be in the pod's own namespace. It is also the way to mount short-lived service account tokens ([[04 - Service Accounts and Workload Identity]]).

## emptyDir

An `emptyDir` starts empty when the pod starts on a node, is shared by all containers that mount it, and is deleted with the pod. Typical uses are scratch files, a cache, a checkpoint for a long calculation, and handing files from an init container to the application.

| Field | Meaning | Default |
|---|---|---|
| `medium` | `""` (node disk), `Memory`, `HugePages` or `HugePages-<size>` | `""` |
| `sizeLimit` | Maximum size | None |
| `mode` | Permission bits of the directory, `0000` to `01777` | `0777` |

### What survives what

| Event | `emptyDir` on disk | `emptyDir` in memory |
|---|---|---|
| Container crashes or is restarted by a probe | Kept | Kept |
| Kubelet restarts | Kept | Kept |
| Node reboots and the same pod starts again | Kept | Empty |
| Pod is deleted, evicted, or finishes | Deleted | Deleted |
| Pod is replaced by its controller | New and empty | New and empty |

The reboot row is derived from `SetUpAt` in `pkg/volume/emptydir/empty_dir.go`: the kubelet finds the marker and the directory on disk and keeps them, but a memory filesystem has vanished and is created again. Do not build on it. A node that is away for more than a few minutes loses its pods ([[05 - Node Lifecycle, Heartbeats and Failure Handling]]).

A program that restarts must therefore expect files from its previous run: a stale lock file, or a half-written cache. Since the volume survives the crash, a full or corrupt `emptyDir` can keep a container in a crash loop until the pod itself is replaced.

### On disk

The kubelet creates a plain directory under its root directory. There is no separate filesystem and no kernel limit. The speed is that of the node's disk, shared with all other pods, the logs and possibly the images. The documentation is explicit that you cannot expect any performance guarantee, such as IOPS (input and output operations per second).

If usage goes above `sizeLimit`, nothing happens at that moment. Writes continue to succeed. The kubelet notices later and evicts the pod. The details are in the section on accounting below. If the node's disk fills first, writes fail with "No space left on device", long before the limit.

### In memory

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: render
  namespace: shop
spec:
  containers:
    - name: render
      image: registry.example.com/render:3.0.1
      resources:
        requests:
          memory: 1Gi
        limits:
          memory: 1Gi
      volumeMounts:
        - name: shm
          mountPath: /dev/shm
  volumes:
    - name: shm
      emptyDir:
        medium: Memory
        sizeLimit: 256Mi
```

With `medium: Memory`, the kubelet mounts a `tmpfs`, a Linux filesystem that keeps its files in memory. It is very fast. It also behaves differently in four ways.

**The size is enforced by the kernel.** The kubelet passes a `size=` option to the mount. A write beyond it fails with "No space left on device", and the pod is not evicted. The size is the smallest of three values: the node's allocatable memory, the pod's memory limit, and `sizeLimit` (`calculateEmptyDirMemorySize`). The pod's memory limit exists only if every container has one, or if a limit is set for the whole pod ([[08 - Resource Requests, Limits and Quality of Service]]). KEP-1967 introduced this rule. Before it, the size was the Linux default, half of the node's memory, so the same manifest behaved differently on nodes of different sizes.

**The files are memory of the container.** The kernel charges each page to the control group of the container that wrote it. Files and heap share one memory limit. Unlike cached disk pages, tmpfs pages cannot simply be dropped under pressure. If the sum reaches the limit, a process is killed for lack of memory (OOM, out of memory), even if the volume is below its size.

**The files stay when the container goes.** The volume belongs to the pod, so a restarted container finds the files. KEP-1967 states that the charge then goes to the pod's control group. A container that is killed because of the files it wrote does not get rid of them by restarting.

**The scheduler does not see it.** It counts memory requests only. If you use a memory-backed volume, include its size in the memory request.

> [!warning] A memory-backed volume without any limit
> Documented: without a `sizeLimit` and without a memory limit, the volume can consume all available memory on the node and cause out-of-memory handling by the operating system. Set both.

**Swap.** The content should never reach a disk. The kubelet mounts the tmpfs with the `noswap` option if the kernel supports it. The documentation names Linux 6.3 as the first version, and some distributions have added it to older kernels. On a node with swap and without this option, the content could be swapped out. This matters for Secrets, because `secret` volumes use the same mechanism.

**Resizing.** Since v1.38 you can change `sizeLimit` of a memory-backed volume in a running pod, through the pod's `resize` subresource (feature gate `InPlacePodVerticalScalingMemoryBackedVolumes`, beta, on by default). It needs cgroup v2. The kubelet remounts the filesystem with the new size. If you make it smaller than the data in it, the existing files stay, the resize remains in progress with an error, and the kubelet keeps trying.

`HugePages` is a special case for programs that map large memory pages through files. The volume needs a matching huge page request in the pod.

### Permissions of the directory

By default the directory has mode `0777`, so that a container with any user ID can use it. This has a cost: every process in the pod that mounts the volume can delete the files of the others. Some programs also refuse a `/tmp` that lacks the sticky bit, the permission bit that lets only the owner of a file delete it. KEP-5502 names this as a reason for the field `mode` (feature gate `EmptyDirVolumeMode`, beta, on by default since v1.38):

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: tmp-sticky
spec:
  containers:
    - name: web
      image: registry.example.com/web:1.4.2
      volumeMounts:
        - name: tmp
          mountPath: /tmp
  volumes:
    - name: tmp
      emptyDir:
        mode: 01777
```

The owner is root, so a value such as `0750` is useful only together with `fsGroup`, or for a container that runs as root. The documentation says that the permissions of `fsGroup` override `mode`. In effect, `fsGroup` adds bits: `0700` with an `fsGroup` becomes `2770`.

> [!question] `mode` and `medium: Memory`
> The documentation describes `mode` for `emptyDir` without saying how it combines with a memory-backed volume, and the upstream end-to-end tests for `mode` cover only the disk medium. Verify against current documentation, and check the resulting permissions with `stat` in the container before relying on `mode` there.

## hostPath

A `hostPath` volume shows a file or directory of the node inside the pod. The kubelet creates no mount and copies nothing. It only checks the path and passes it to the runtime.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: log-reader
  namespace: node-agents
spec:
  containers:
    - name: agent
      image: registry.example.com/log-agent:5.2.0
      volumeMounts:
        - name: varlog
          mountPath: /host/var/log
          readOnly: true
          recursiveReadOnly: IfPossible
  volumes:
    - name: varlog
      hostPath:
        path: /var/log
        type: Directory
```

### What `type` does

| `type` | Check before the mount | If the path is missing |
|---|---|---|
| `""` (default) | None | See below |
| `Directory` | Must be a directory | Pod waits, `FailedMount` |
| `DirectoryOrCreate` | Must be a directory | Created with mode `0755`, owned by the kubelet's user |
| `File` | Must be a file | Pod waits, `FailedMount` |
| `FileOrCreate` | Must be a file | Created empty with mode `0644`. The parent directory must exist |
| `Socket`, `CharDevice`, `BlockDevice` | Must be of that type | Pod waits, `FailedMount` |

Always set a type. Without one, a missing path does not lead to a clear error: containerd v2.4.4 creates an empty directory at that place on the node, and CRI-O v1.37.5 does the same. A mistyped path to a socket or a configuration file then becomes a directory, on the node, and stays there after the pod is gone.

The check runs only during the setup. It does not protect against a later change of the path on the node.

### Why it is dangerous

The boundary between a container and its node is the set of things that the container cannot see. `hostPath` removes part of this boundary. The documentation names the main risks:

- **Credentials and privileged APIs.** The node's disk holds the kubelet's credentials and the socket of the container runtime. Whoever can use that socket can start any container on the node.
- **Writes change the node.** A writable mount of a directory from which the node starts programs, such as the static pod directory, lets the pod run code outside of itself ([[06 - Pod Security - Security Contexts and Pod Security Standards]]).
- **Pods with the same manifest behave differently**, because the nodes contain different files.
- **No accounting.** The usage is not counted as ephemeral storage of the pod, although it can fill the disk and cause disk pressure for all.

> [!warning] A path allowlist is only as good as its read-only rule
> Documented: if admission rules restrict `hostPath` to certain directories, the restriction is only effective if the mounts must also be read-only. With a writable mount, the containers may be able to subvert the host mount.

Two more properties surprise people. `fsGroup` has no effect on a `hostPath`, because the plugin never changes ownership. And on nodes with SELinux (Security-Enhanced Linux, a kernel access control based on labels), the kubelet does not ask the runtime to relabel the path, so access can be denied although the file permissions are correct.

**Who should use it.** Node agents such as log collectors, network plugins and storage drivers ([[06 - DaemonSets]]). Applications should not. The Baseline Pod Security Standard forbids `hostPath` completely, also when it is read-only. For local disks as real storage, the documentation recommends a `local` persistent volume, because the scheduler then knows on which node the data is.

## Image volumes

An `image` volume mounts the files of an OCI object, a container image or an artifact from a registry, read-only into a container. OCI is the Open Container Initiative, which defines the image formats. The feature is stable since v1.36 and always on.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: classifier
  namespace: shop
spec:
  containers:
    - name: server
      image: registry.example.com/model-server:4.1.0
      volumeMounts:
        - name: model
          mountPath: /models
          subPath: weights
  volumes:
    - name: model
      image:
        reference: registry.example.com/models/fraud:2026-12-01
        pullPolicy: IfNotPresent
```

**Why it exists.** Some files have a different life than the program: a machine learning model, a set of virus signatures, a web site. Building them into the image couples the two. Downloading them in an init container needs an extra tool, credentials and space in an `emptyDir` for every pod. An image volume uses what the node already has: registry credentials, pull secrets and the image cache (KEP-4639). Unlike a ConfigMap, it has no limit of 1 MiB.

**How it works.** The kubelet's volume plugin for this type does nothing. The kubelet pulls the object through the same code as container images, just before it starts containers, and passes the image, not a path, to the runtime. The runtime unpacks it and mounts it.

- **Pull policy** follows the same defaults as for containers: `Always` for the tag `latest`, otherwise `IfNotPresent`. The pull secrets are the same too, and the `AlwaysPullImages` admission plugin also applies.
- **A failed pull blocks the containers that mount the volume.** The documentation says that failures are retried with a backoff and reported on the pod. The container shows `ErrImagePull` or `ImagePullBackOff`, although its own image may be fine. Look at the volume's reference too.
- **The reference is resolved again when a pod is recreated.** With `Always`, v1.38.0 also pulls again when it starts a container in an existing pod (derived from `getImageVolumes`). After a crash, one container can see newer content than its neighbours. Use a digest or a tag that never moves.
- **`subPath` must name a directory that exists in the image.** The runtime reports an error if it is missing. containerd v2.4.4 accepts directories only, not single files.
- **What can be mounted depends on the runtime.** At a minimum, everything that works as a container image. containerd v2.4.4 unpacks it like an image. CRI-O v1.37.5 tries to mount it as an artifact first, if that support is enabled in its configuration.
- **It does not count as ephemeral storage of the pod.** It uses the image filesystem, like any image.

With the feature gate `ImageVolumeWithDigest` (alpha, off), the kubelet records the resolved digest in the pod status, under `volumeMounts[].volumeStatus.image.imageRef` of the container status.

> [!warning] Image policies must cover volumes
> A policy that checks only `containers[*].image` does not see `spec.volumes[*].image.reference`. KEP-4639 lists this as a compatibility risk. In addition, the documentation of the Restricted Pod Security Standard does not list `image` among the permitted volume types, but the built-in admission check in v1.38.0 permits it. If you want to forbid it, use a policy of your own ([[09 - Image and Supply Chain Security]]).

## Ephemeral volumes from storage drivers

`emptyDir` offers one kind of disk and no guaranteed size. Two other types let a storage driver provide a volume that lives with the pod. Both are stable.

| | CSI ephemeral (`csi`) | Generic ephemeral (`ephemeral`) |
|---|---|---|
| Purpose | Inject data, for example secrets or certificates | Scratch space with a real size and a chosen storage class |
| Works with | Only drivers made for it | Every driver that can provision volumes dynamically |
| Created by | The driver on the node, after scheduling | A claim in the API, then the normal provisioning |
| Objects in the API | None | One PersistentVolumeClaim per volume and pod |
| Influences scheduling by capacity | No | Yes, if the driver supports it |
| Size enforced | Depends on the driver | Yes, the volume has a fixed size |

### CSI ephemeral volumes

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: inline-csi
spec:
  containers:
    - name: web
      image: registry.example.com/web:1.4.2
      volumeMounts:
        - name: identity
          mountPath: /run/identity
          readOnly: true
  volumes:
    - name: identity
      csi:
        driver: identity.csi.example.com
        readOnly: true
        volumeAttributes:
          purpose: web
```

The kubelet calls the driver on the node directly. No claim and no persistent volume exist. The driver must declare `Ephemeral` in `volumeLifecycleModes` of its CSIDriver object. The default is only `Persistent`, and the mount then fails with `volume mode "Ephemeral" not supported by driver`.

Creation happens after the pod has been bound to a node, and there is no way back from there. If the driver fails, the pod waits on that node. The documentation therefore says that creation must be unlikely to fail.

> [!warning] The pod author controls `volumeAttributes`
> Documented: a driver whose attributes are normally reserved for administrators is not suitable as an inline volume. To forbid a driver for this use, remove `Ephemeral` from its CSIDriver object, or use an admission policy.

### Generic ephemeral volumes

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: sorter
  namespace: shop
spec:
  containers:
    - name: sorter
      image: registry.example.com/sorter:1.0.3
      volumeMounts:
        - name: scratch
          mountPath: /scratch
  volumes:
    - name: scratch
      ephemeral:
        volumeClaimTemplate:
          spec:
            accessModes: ["ReadWriteOnce"]
            storageClassName: fast-local
            resources:
              requests:
                storage: 200Gi
```

The steps:

1. The **ephemeral volume controller** in `kube-controller-manager` sees the Pod and creates a PersistentVolumeClaim (PVC, a request for storage). Its name is the pod's name, a hyphen, and the volume's name: `sorter-scratch`. The pod is set as its owner.
2. The scheduler finds no node while the claim is missing. Its message is `waiting for ephemeral volume controller to create the persistentvolumeclaim "sorter-scratch"`.
3. From here on it is an ordinary claim. A storage class with `volumeBindingMode: WaitForFirstConsumer` is recommended, because the scheduler can then choose the node freely.
4. When the Pod object is deleted, the garbage collector deletes the claim. With the usual reclaim policy `Delete`, the volume is deleted too.

Note the difference from `emptyDir` in step 4: a finished pod that still exists as an object keeps its volume, and you may pay for it. Set `ttlSecondsAfterFinished` on Jobs ([[07 - Jobs and CronJobs]]).

**Name conflicts.** Pod `pod-a` with volume `scratch`, and pod `pod` with volume `a-scratch`, both need the claim `pod-a-scratch`. The controller and the kubelet check the owner and refuse a claim that belongs to somebody else. This protects the data, but the pod cannot start. The event has the reason `FailedBinding` and contains `was not created for pod`.

**Security.** Whoever can create pods can create claims this way, even without permission for claims. Quotas for claims and storage still apply ([[11 - Multi-Tenancy]]).

**Why real claims?** KEP-1698 considered handling the volume inside the pod without a separate object. The existing provisioners would not have understood it, and the CSI drivers would have needed changes. With a real claim, all of them work unmodified, and so do snapshots and resizing.

### Adding volumes to a running pod

The feature gate `DynamicNodeLocalEphemeralVolumes` (new in v1.38, alpha, off) allows `emptyDir`, `configMap`, `secret`, `projected` and `image` volumes to be added to and removed from a running pod through its `dynamic` subresource. The mounts of existing containers still cannot change. Only new containers can use such a volume. Progress appears in `status.volumeStatuses`.

## subPath and subPathExpr

`subPath` mounts a part of a volume instead of its root. There are two typical uses: sharing one volume between containers that need separate directories, and placing a single file into a directory without hiding the other files.

`subPathExpr` does the same with variables. The syntax is `$(NAME)`, with round brackets. The two fields exclude each other.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: legacy
  namespace: shop
spec:
  containers:
    - name: legacy
      image: registry.example.com/legacy:9.3.0
      env:
        - name: POD_NAME
          valueFrom:
            fieldRef:
              fieldPath: metadata.name
      volumeMounts:
        - name: logs
          mountPath: /opt/legacy/logs
          subPathExpr: $(POD_NAME)
  volumes:
    - name: logs
      persistentVolumeClaim:
        claimName: legacy-logs
```

Here every pod writes into its own directory of a shared volume. KEP-559 introduced the field for programs that insist on writing log files with fixed names. A variable that is missing or empty is an error (`missing value for POD_NAME`), so that two pods never share the root by accident.

### What the kubelet does

If the subdirectory does not exist, the kubelet creates it, with the permissions of the volume's root. It always creates a **directory**. If you expected a file `nginx.conf` and the volume does not contain it, the container gets a directory with that name.

Then comes the difficult part. The content of a volume is controlled by the pod, and a pod can place a symbolic link in it, for example `door -> /`. If a program with root rights on the node follows that link, the pod gets the node's root directory. This was the vulnerability CVE-2017-1002101. A simple check of the path is not enough, because a container can replace the directory with a link between the check and the mount. This kind of attack is called a race between time of check and time of use, and CVE-2021-25741 was another case of it.

The solution on Linux is in `pkg/volume/util/subpath/subpath_linux.go`:

1. Resolve all links in the path and check that the result is inside the volume.
2. Open the path one component at a time, starting at the volume's root, and refuse to follow links. The result is an open file descriptor, a handle that points to the directory itself and not to its name.
3. Bind mount `/proc/<kubelet PID>/fd/<number>` to a safe place under `volume-subpaths`. The pod cannot change what the handle points to.
4. Give that safe place to the runtime.

The official blog post on the fix (2018-04-04) describes the rejected ideas, including one in which the bind mount is made inside a `chroot`. It was too hard to do on all systems that Kubernetes supports.

Two consequences are worth remembering:

- **The mount points to a file or directory, not to a name.** If a file is replaced by a new one with the same name, the container still sees the old one. This is why ConfigMap updates do not arrive.
- **The error message is short on purpose.** The pod's event says only `failed to create subPath directory for volumeMount` or `failed to prepare subPath for volumeMount`. The code hides the details, because they could reveal information about the node's filesystem. The kubelet's log names the container and the volume mount.

## Mount propagation

A process can mount another filesystem inside a directory that is already mounted into containers. **Mount propagation** decides who sees this new mount.

| `mountPropagation` | New mounts on the node appear in the container | New mounts in the container appear on the node | Linux name |
|---|---|---|---|
| `None` (default) | No | No | `rprivate` |
| `HostToContainer` | Yes | No | `rslave` |
| `Bidirectional` | Yes | Yes, and in all pods that use the volume | `rshared` |

`None` is right for almost everything. The others are for programs that manage mounts. A CSI driver runs in a pod and mounts a disk under the kubelet's directory. Without `Bidirectional`, only the driver's own container would see the disk. A monitoring agent that looks at the node's filesystems needs `HostToContainer` to notice disks that are mounted after it started.

`Bidirectional` is allowed only for privileged containers. The API server rejects others with `Bidirectional mount propagation is available only to privileged containers`. A container that mounts something must also unmount it before it ends. Otherwise the mount stays on the node.

The documentation recommends propagation only for `hostPath` and memory-backed `emptyDir` volumes, because it does not work consistently for other types. The node must also cooperate: the source has to be on a mount that is itself shared. If not, containerd refuses to create the container with `but it is not a shared mount`.

## Read-only mounts

`readOnly: true` on a volume mount means that this container cannot write through this mount. The volume itself is not read-only. Another container of the pod can write to it, and the reader sees the changes. This is a useful pattern: one writer, many readers.

### The gap below the mount

On Linux, a read-only bind mount does not change filesystems that are mounted below it. If a container mounts the node's `/mnt` read-only, and a USB disk is mounted at `/mnt/usb`, the container can write to `/mnt/usb`. The field `recursiveReadOnly` closes the gap:

| Value | Effect |
|---|---|
| `Disabled` (default) | Only the top mount is read-only |
| `IfPossible` | Recursive if the node supports it, otherwise like `Disabled`, without an error |
| `Enabled` | Recursive, or the container does not start |

It requires `readOnly: true`, `mountPropagation` unset or `None`, Linux 5.12 or later, and support in the runtime (documented: containerd 2.0, CRI-O 1.30, runc 1.1, crun 1.8.6). The feature is stable, and in v1.38.0 it has no feature gate any more. The result is in the container status, in `volumeMounts[].recursiveReadOnly`, as `Enabled` or `Disabled`. If you use `IfPossible`, read it there.

KEP-3857 kept the old behaviour as the default for compatibility. For `hostPath` with security in mind, use `Enabled`. For an `emptyDir` with nothing mounted below, it makes no difference.

### noexec, nodev and nosuid

A read-only root filesystem does not stop an attacker from writing a program into an `emptyDir` and running it from there. The field `bindMountOptions` on a volume mount accepts `noexec`, `nodev` and `nosuid` (feature gate `VolumeBindMountOptions`, alpha since v1.37, off). The runtime must support it. Neither containerd v2.4.4 nor CRI-O v1.37.5 reads the new field, so treat it as a preview. Mount options on a persistent volume are not a substitute. According to KEP-5855, runtimes do not reliably carry them over into the container.

## Ownership and fsGroup

A disk has files that belong to certain user and group IDs. A container runs as some user ID. If they do not match, the application gets "Permission denied". The usual answer is `fsGroup`:

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: app
  namespace: shop
spec:
  securityContext:
    runAsUser: 1000
    runAsNonRoot: true
    fsGroup: 2000
    fsGroupChangePolicy: OnRootMismatch
  containers:
    - name: app
      image: registry.example.com/app:7.0.0
      volumeMounts:
        - name: data
          mountPath: /data
  volumes:
    - name: data
      persistentVolumeClaim:
        claimName: app-data
```

It has two effects. Every container process gets the supplementary group 2000. And the kubelet changes the volume before the containers start (`changeFilePermission` in `pkg/volume/volume_linux.go`). For every file and directory:

1. The group becomes 2000. The owner stays the same.
2. Read and write permission for owner and group are **added** (`rw-rw----`). For a volume that the plugin reports as read-only, only read permission is added.
3. Directories also get execute permission for owner and group, and the *setgid* bit. With this bit, new files in the directory inherit the group.

Bits are only added, never removed. A private key with mode `0600` becomes `0660`, and `ssh` refuses to use it.

### Which volumes are changed

| Volume | `fsGroup` applied | `fsGroupChangePolicy` used |
|---|---|---|
| `emptyDir`, `configMap`, `secret`, `downwardAPI`, `projected` | Yes, by the kubelet | No, always changed |
| CSI volumes | By the kubelet or by the driver, or not at all, depending on the driver ([[03 - CSI and How Storage Drivers Work]]) | Only if the kubelet does it |
| `local`, `iscsi`, `fc` | Yes, by the kubelet | Yes |
| `hostPath`, `nfs`, `image` | No | No |

For NFS, set the ownership on the server, or use `supplementalGroups` with the group that the server expects.

### The cost of the change

The kubelet visits every file, one after another. With millions of files this takes minutes, at **every** start of a pod, although nothing has to be changed after the first time. During this time the pod shows `ContainerCreating`. For CSI and `local` volumes, the kubelet reports it after 30 seconds with an event `VolumePermissionChangeInProgress`, and then every 60 seconds with the number of files.

`fsGroupChangePolicy: OnRootMismatch` avoids the repetition. The kubelet looks only at the root directory of the volume. If its group, its permissions and its setgid bit are right, it skips the rest. This is safe against interruptions, because the kubelet changes the root directory **last**. If the walk stops halfway, the root is still wrong, and the next attempt starts again (derived from `walkDeep`). It is not safe against other causes: a file that something later created with a wrong group stays wrong.

The default is `Always`, for compatibility. Rule of thumb: use `OnRootMismatch` for every large volume. To test the difference, compare the time between the events for scheduling and for the first container.

SELinux has the same cost problem, because every file has a label. Since v1.37 Kubernetes mounts eligible volumes with the right label instead of changing each file (`SELinuxMount`, stable, on by default). The consequence is that pods with different labels can no longer share such a volume on one node. Details are in [[03 - CSI and How Storage Drivers Work]].

**User namespaces.** A pod with `hostUsers: false` has its own range of user IDs, and the kernel translates the IDs on its volumes (idmap mounts). The filesystem of every volume must support this. Documented: NFS volumes cannot be used in such pods.

## Local ephemeral storage: requests, limits and accounting

### What is counted

Local ephemeral storage is the node's disk space that disappears with the pod. The resource name is `ephemeral-storage`. The kubelet counts:

- the writable layers of the containers,
- the container logs on the node,
- `emptyDir` volumes on disk and `configMap` volumes,
- the small `/etc/hosts` file that it creates for the pod.

It does not count memory-backed volumes, `hostPath`, images, CSI volumes and persistent volumes (derived from `IsLocalEphemeralVolume` and `calcEphemeralStorage`).

### Requests and scheduling

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: web
  namespace: shop
spec:
  containers:
    - name: web
      image: registry.example.com/web:1.4.2
      resources:
        requests:
          ephemeral-storage: 1Gi
        limits:
          ephemeral-storage: 2Gi
      volumeMounts:
        - name: cache
          mountPath: /cache
  volumes:
    - name: cache
      emptyDir:
        sizeLimit: 1Gi
```

A node reports its capacity from the filesystem that holds the kubelet's root directory. The allocatable amount is smaller, because the kubelet subtracts its reservations and the eviction threshold (10% by default). The scheduler adds up the **requests** and compares them with the allocatable amount. It knows nothing about real usage, and it ignores `sizeLimit`. If a pod needs 50 GiB of scratch space, say so in the request.

A quota for `limits.ephemeral-storage` or `requests.ephemeral-storage` limits the sum in a namespace. Unlike quotas for CPU and memory, it does not force pods to state a value. Documented: without a limit in the pod, the quota is not enforced on its ephemeral storage. Use a LimitRange to set defaults.

### The three checks

Every 10 seconds, the kubelet's eviction manager compares usage with limits, for each pod in this order (`localStorageEviction` in `pkg/kubelet/eviction/eviction_manager.go`):

| Check | Usage | Limit | Message in the pod status |
|---|---|---|---|
| 1. Volume | One `emptyDir` on disk | Its `sizeLimit` | `Usage of EmptyDir volume "cache" exceeds the limit "1Gi".` |
| 2. Pod | Everything counted above | Sum of the containers' limits | `Pod ephemeral local storage usage exceeds the total limit of containers 3Gi.` |
| 3. Container | Writable layer plus logs of one container | Its own limit | `Container web exceeded its local ephemeral storage limit "2Gi".` |

The first check that fails evicts the pod. The grace period is 1 second, whatever the pod asks for. The phase becomes `Failed` and the reason `Evicted`. The node can be perfectly healthy. This differs from eviction under node pressure, which is covered in [[10 - Disruptions, Eviction and Graceful Shutdown]] and [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]].

- **The sum in check 2 includes only containers that have a limit.** A small limit on one sidecar becomes the limit of the whole pod, if the others have none. Set limits on all containers, or on none.
- **Static pods and pods with priority 2,000,000,000 or higher are never evicted.** The kubelet logs `cannot evict a critical pod` and moves on. Their limits are only a wish.
- **You cannot set one limit for the whole pod.** Pod-level resources do not include `ephemeral-storage` in v1.38.0. KEP-6386 plans it.

> [!warning] The container limit with a separate image disk
> The documentation says that a container's writable layer and logs count against its limit. v1.38.0 leaves the writable layer out of check 3 if the runtime stores its data on another filesystem than the kubelet. Only logs count then. The pod's total in check 2 still includes the writable layers. On such nodes, do not rely on the limit of a single container in a pod with several. Watch the image disk itself.

### Why the limit can be overshot

The usage of a volume is not known all the time. The kubelet walks through each volume's directory and adds up the blocks, like the command `du`. It does this in the background, for each pod separately, and stores the result. The pause between two walks is the setting `volumeStatsAggPeriod`, 1 minute by default, plus a random addition of up to 100%. So a value can be more than 2 minutes old when the eviction manager reads it.

The design is a compromise. A walk through a large directory is expensive, so it cannot run every second. The alternative is a counter in the filesystem itself, called a project quota. The kernel then knows the usage at any time, and also sees files that were deleted but are still open, which a walk cannot see. Kubernetes supports this for monitoring only, not for enforcement (feature gate `LocalStorageCapacityIsolationFSQuotaMonitoring`, beta, still off by default). It needs XFS or ext4 with project quotas, and pods in a user namespace.

If you need a hard limit on disk, use a generic ephemeral volume. It is a separate filesystem, and it is full when it is full.

### The node's filesystems

The kubelet uses three names. They can refer to one, two or three real filesystems.

| Name | Holds |
|---|---|
| `nodefs` | The kubelet's directory: `emptyDir`, `configMap` volumes, logs |
| `imagefs` | Images, and the writable layers if there is no separate `containerfs` |
| `containerfs` | The writable layers, if the runtime stores them apart from the images |

Documented layouts are: everything on one filesystem; all data of the runtime on a second one; or only the images on a second one, with the writable layers next to the kubelet's data. The last layout needs the feature gate `KubeletSeparateDiskGC` (beta, on by default) and, according to the documentation, CRI-O 1.29 or later.

Other layouts break the measurement. If you mount a separate disk at `/var/log` or below `/var/lib/kubelet`, the kubelet may report wrong values. If the kubelet cannot measure the root filesystem at all, `localStorageCapacityIsolation: false` in its configuration turns the feature off. Limits and `sizeLimit` on disk then have no effect.

## Choosing a volume

| You need | Use |
|---|---|
| Temporary files, a few GiB | `emptyDir` with a `sizeLimit` |
| Shared memory between processes, or secrets created at run time | `emptyDir` with `medium: Memory` and a `sizeLimit` |
| Large scratch space with a guaranteed size or special speed | Generic ephemeral volume |
| Configuration, credentials, facts about the pod | `configMap`, `secret`, `downwardAPI`, `projected` |
| Large read-only files that are versioned separately | `image` |
| Data that must survive the pod | A PersistentVolumeClaim |
| Access to the node itself, for an agent | `hostPath`, narrow, typed, read-only |

## Worked examples

> [!info] These examples are illustrative
> Nothing here was run on a cluster. Sizes, times and messages were calculated from the defaults, formulas and strings in the v1.38.0 source. Write speeds, file counts and times per file are assumptions.

### Example 1: how big is a memory-backed volume?

The node has 14 GiB of allocatable memory. The pod has two containers.

| Memory limits | `sizeLimit` | Calculation | Size of the tmpfs |
|---|---|---|---|
| 512Mi and 256Mi | None | min(14Gi, 768Mi) | 768Mi |
| 512Mi and 256Mi | 1Gi | min(14Gi, 768Mi, 1Gi) | 768Mi |
| 512Mi and 256Mi | 128Mi | min(14Gi, 768Mi, 128Mi) | 128Mi |
| 512Mi and none | 1Gi | min(14Gi, 1Gi), because the pod has no total limit | 1Gi |
| None | None | 14Gi | 14Gi |

Take the first row. The container with the limit of 512 MiB uses 300 MiB of heap and writes 250 MiB into the volume. The volume has room, because 250 is less than 768. But the container's memory is 300 + 250 = 550 MiB, more than 512. The kernel kills a process in the container. The files are still there after the restart.

The lesson: choose the container's memory limit as heap plus everything that this container writes into memory-backed volumes.

### Example 2: which check evicts the pod?

The pod has the containers `web` (limit 2Gi) and `shipper` (limit 1Gi), and an `emptyDir` with `sizeLimit: 1Gi`. The pod's total limit is 3Gi. All data is on one filesystem.

| | Case A | Case B | Case C |
|---|---|---|---|
| `web`, writable layer | 1.2 | 1.2 | 2.5 |
| `web`, logs | 0.3 | 0.9 | 0.1 |
| `shipper`, layer and logs | 0.2 | 0.2 | 0.1 |
| `emptyDir` | 0.9 | 0.9 | 0.0 |
| Check 1: volume, limit 1.0 | 0.9, passes | 0.9, passes | 0.0, passes |
| Check 2: pod, limit 3.0 | 2.6, passes | **3.2, evicted** | 2.7, passes |
| Check 3: `web`, limit 2.0 | 1.5, passes | Not reached | **2.6, evicted** |

(All values in GiB.) In case B, `web` alone is also above its limit (2.1), but the pod's total is checked first, so the message names the pod and not the container. In case C, on a node whose runtime has its own disk, check 3 would see only 0.1 GiB of logs, and the pod would keep running.

### Example 3: how far can a writer overshoot?

A container writes 20 MiB per second into an `emptyDir` with `sizeLimit: 1Gi`.

1. The volume passes 1 GiB one moment after the kubelet has measured it, when the result was still below the limit.
2. The next walk starts after 60 to 120 seconds.
3. The eviction manager reads the new value at its next pass, up to 10 seconds later.
4. Worst case: 120 + 10 = 130 seconds, plus the duration of the walk. 130 x 20 MiB = 2,600 MiB, about 2.5 GiB **above** the limit.

At 200 MiB per second it would be about 25 GiB. That is enough to bring a small node under disk pressure and to cause the eviction of other pods. The free space on the node must cover such peaks.

### Example 4: the price of fsGroup

A volume contains 3,000,000 files. For each one, the kubelet makes three system calls: read the attributes, change the group, change the mode. That is 9,000,000 calls. If one file takes 100 microseconds in total on network block storage, the walk takes 300 seconds.

- With `Always`, each pod start costs 5 minutes. The kubelet records an event after 30 seconds and then at 90, 150, 210 and 270 seconds. The pod worker stops waiting after 123 seconds and comes back later, while the walk continues.
- With `OnRootMismatch`, the first start costs 5 minutes. Each later start costs one look at the root directory.

What happens to a directory with mode `0755` and a file with mode `0640`, both owned by `0:0`, with `fsGroup: 2000`?

| | Before | Added bits | After |
|---|---|---|---|
| Directory | `0755`, group 0 | `0660`, `0110`, setgid | `2775`, group 2000 |
| File | `0640`, group 0 | `0660` | `0660`, group 2000 |

## Good practice

- **Give every `emptyDir` a `sizeLimit`.** Rule of thumb, because without one a single bug can fill the node's disk. Choose it from the measured peak plus a margin, and watch for evictions.
- **Request the ephemeral storage that you use.** The request is the only value that the scheduler sees.
- **Set `ephemeral-storage` limits on all containers of a pod or on none.** A partial sum becomes the limit of the pod.
- **Count memory-backed volumes in the memory request and limit.** Documented: requests are what the scheduler uses, and usage above them is not considered.
- **Clean up at the start of the program.** An `emptyDir` survives a crash, so delete stale locks and partial files.
- **Use `readOnlyRootFilesystem: true` with small `emptyDir` volumes.** It shows where the program writes, and it removes one place where an attacker can store files.
- **Avoid `hostPath`.** Documented: if you can avoid it, you should. If you cannot, mount the narrowest path, read-only with `recursiveReadOnly: Enabled`, and with a `type`.
- **Refer to image volumes by digest**, and include them in your image policy.
- **Use `OnRootMismatch` for large volumes**, and leave ownership to the driver if it supports that.
- **Do not use `subPath` for configuration that should update.** Mount the whole directory.
- **Log to standard output, and keep log files out of the writable layer.** Rotated container logs have a bounded size. A log file in the writable layer has none ([[01 - Logging]]).

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Pod `Evicted`, message `Usage of EmptyDir volume ... exceeds the limit` | More data than `sizeLimit` | Raise the limit, or make the program delete old files |
| Pod `Evicted`, message `exceeds the total limit of containers`, but no container is above its limit | An `emptyDir` counts for the pod, or only a sidecar has a limit | Set limits on all containers, and include the volumes |
| Container `OOMKilled`, although its heap is small | Files in a memory-backed `emptyDir` | Raise the memory limit, or use the disk |
| "No space left on device" in a memory-backed volume | The tmpfs is as small as the pod's memory limit or its `sizeLimit` | Raise the smaller of the two |
| "No space left on device" in a disk-backed volume below its limit | The node's disk is full, or has no free inodes (file entries) | Find the other consumer. Request the space you need |
| Crash loop that a restart does not cure, but a new pod does | Bad files in an `emptyDir` | Clean up at start |
| Result files missing after a Job has finished | `emptyDir` is deleted when the pod ends | Upload the results before the process exits |
| `ContainerCreating`, event `hostPath type check failed` or `doesn't exist` | Path missing or of another type on this node | Correct the path or the `type` |
| A directory exists where a file was expected | Missing `hostPath` without a `type`, or a missing `subPath` file | Set `type: File`. Check the key and the file name |
| `ImagePullBackOff`, but the container's image is fine | The reference of an image volume | Check `spec.volumes[*].image` and the pull secrets |
| Pending, `waiting for ephemeral volume controller` | The claim is not created yet, or a claim with that name belongs to another owner | Read the `FailedBinding` event. Rename the pod or the volume |
| Pod start takes minutes, event `VolumePermissionChangeInProgress` | Recursive change for `fsGroup` | `OnRootMismatch` |
| "Permission denied" on a new volume | The container's user does not own the files | `fsGroup`. For `hostPath` and NFS, change the ownership at the source |
| "Permission denied" on a `hostPath` with correct file modes | SELinux label | Label the path on the node, or run the agent with a suitable label |
| A container writes below a read-only mount | A separate filesystem is mounted there | `recursiveReadOnly: Enabled` |

## Debugging

### Is it the volume?

Start with the pod. The events name the volume and the plugin's error:

```bash
kubectl describe pod web -n shop
kubectl get events -n shop --field-selector involvedObject.name=web
```

- **Waiting in `ContainerCreating` with `FailedMount`:** the kubelet cannot prepare a volume. The text after `MountVolume.SetUp failed for volume` is the cause.
- **`CreateContainerConfigError`:** the volume is there, but the mount cannot be built, for example because of `subPathExpr`, or because `recursiveReadOnly: Enabled` is not supported.
- **`Pending` without a node:** the scheduler is waiting for a claim ([[02 - Persistent Volumes, Claims and Storage Classes]]).

### What does the container see?

```bash
kubectl exec web -n shop -c web -- cat /proc/self/mountinfo
kubectl exec web -n shop -c web -- df -h /cache /tmp
kubectl exec web -n shop -c web -- stat -c '%a %u:%g' /cache
```

`mountinfo` shows each mount with its options, such as `ro` and the `size=` of a tmpfs. For a disk-backed `emptyDir`, `df` shows the size of the node's whole filesystem. It knows nothing about `sizeLimit`. If the image has no shell, use an ephemeral container ([[04 - Troubleshooting Workloads]]).

### Who uses the disk?

The kubelet's summary API contains the same numbers that the eviction manager uses:

```bash
kubectl get --raw "/api/v1/nodes/worker-1/proxy/stats/summary"
```

In `pods[]`, look at `ephemeral-storage` (the pod's total), `volume[]` (each volume), and `rootfs` and `logs` of each container. This needs the `get` permission on `nodes/proxy`, which the documentation warns is not a read-only permission. Do not hand it out for monitoring. The metric `kubelet_evictions` (alpha) counts evictions by cause. Its label `eviction_signal` has the values `emptydirfs.limit`, `ephemeralpodfs.limit` and `ephemeralcontainerfs.limit` for the three checks above.

If the numbers look too small, think of deleted files that a process still holds open. They use space, but the walk does not find them.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Container limit with a separate runtime disk | Writable layer and logs count against the container's limit ("Local ephemeral storage") | Only logs count, if the runtime's filesystem is separate (`containerEphemeralStorageLimitEviction` in `pkg/kubelet/eviction/eviction_manager.go`) | A container can exceed its limit without eviction. The pod's total still works |
| `emptyDir.mode` and `fsGroup` | The permissions of `fsGroup` override `mode` ("Volume Types") | They are added to it (`changeFilePermission` in `pkg/volume/volume_linux.go`) | Bits for others in `mode` remain in force |
| Failed pull of an image volume | The kubelet sets the pod to `Failed`. The same section says later that failures are retried ("Volume Types") | The container waits and the pull is retried with backoff (`toKubeContainerImageVolumes` in `pkg/kubelet/kuberuntime/kuberuntime_manager.go`) | The pod recovers when the image becomes available |
| Digest of an image volume | The example shows `imageRef` directly in the volume mount status ("Volume Types") | The field is `volumeStatus.image.imageRef` (`staging/src/k8s.io/api/core/v1/types.go`) | Use the full path in scripts |
| Restricted Pod Security Standard | `image` is not in the list of permitted volume types ("Pod Security Standards") | `image` is permitted (`check_restrictedVolumes.go` in `staging/src/k8s.io/pod-security-admission/policy`) | Forbid it with your own policy if you need to |
| Recursive read-only mounts | Enable the feature gate `RecursiveReadOnlyMounts` ("Volumes") | The gate no longer exists (`pkg/features/kube_features.go`) | Do not set it. The feature is always on |
| `noswap` for tmpfs | Assumed from Linux 6.3 ("Swap memory management") | Assumed from 6.4. Older kernels are tested with a trial mount (`pkg/util/kernel/constants.go`, `pkg/kubelet/util/swap/swap_util.go`) | No difference in the result |

## Checklist

- [ ] No data that must survive the pod is in an `emptyDir` or in the writable layer.
- [ ] Every `emptyDir` has a `sizeLimit`.
- [ ] Memory-backed volumes are included in the memory request and limit.
- [ ] `ephemeral-storage` has a request, and limits are on all containers or on none.
- [ ] The program can start with files from its previous run in the volume.
- [ ] Jobs copy their results out before they exit.
- [ ] Applications do not use `hostPath`. Agents use it with a narrow path, a `type` and a recursive read-only mount.
- [ ] Image volumes are pinned and covered by the image policy.
- [ ] Large volumes use `fsGroupChangePolicy: OnRootMismatch`.
- [ ] No `subPath` is used for files that should be updated.
- [ ] You know whether your nodes have one, two or three filesystems for the kubelet and the runtime.

## Try it yourself

You need a throwaway cluster that you can afford to break.

1. **Compare the two kinds of limit.** Create two pods with an `emptyDir` of 100 MiB, one on disk and one in memory. Write 200 MiB into each. Observe which write fails, which pod is evicted, and how long it takes.
2. **Find the owner of the memory.** Give a container a memory limit of 200 MiB and a memory-backed volume with a larger `sizeLimit`. Fill the volume slowly. Observe what happens to the container, and what it finds in the volume after the restart.
3. **Watch the end of an `emptyDir`.** Run a Job that writes a file into an `emptyDir` and exits. Observe on the node when the directory disappears, compared with the Pod object.
4. **See the effect of `fsGroup`.** Create files with different modes in a volume with an init container. Start the pod again with an `fsGroup` and compare the modes and groups.

## Sources

Documentation (kubernetes.io):

- Volumes: `/docs/concepts/storage/volumes/`
- Volume Types: `/docs/reference/storage/volume-types/`
- Ephemeral Volumes: `/docs/concepts/storage/ephemeral-volumes/`
- Projected Volumes: `/docs/concepts/storage/projected-volumes/`
- Local ephemeral storage: `/docs/concepts/storage/ephemeral-storage/`
- Resource Management for Pods and Containers: `/docs/concepts/configuration/manage-resources-containers/`
- Resize CPU and Memory Resources assigned to Containers: `/docs/tasks/configure-pod-container/resize-container-resources/`
- Use an Image Volume With a Pod: `/docs/tasks/configure-pod-container/image-volumes/`
- Set Permissions on an emptyDir Volume: `/docs/tasks/configure-pod-container/configure-emptydir-volume-mode/`
- Set Bind Mount Options on Volume Mounts: `/docs/tasks/configure-pod-container/configure-bind-mount-options/`
- Dynamically Add and Remove Ephemeral Volumes: `/docs/tasks/configure-pod-container/configure-dynamic-volumes/`
- Configure a Security Context for a Pod or Container: `/docs/tasks/configure-pod-container/security-context/`
- Node-pressure Eviction: `/docs/concepts/scheduling-eviction/node-pressure-eviction/`
- Pod Security Standards: `/docs/concepts/security/pod-security-standards/`
- User Namespaces: `/docs/concepts/workloads/pods/user-namespaces/`
- Swap memory management: `/docs/concepts/cluster-administration/swap-memory-management/`
- Manage HugePages: `/docs/tasks/manage-hugepages/scheduling-hugepages/`
- Resource Quotas: `/docs/concepts/policy/resource-quotas/`
- Reserve Compute Resources for System Daemons: `/docs/tasks/administer-cluster/reserve-compute-resources/`
- Official CVE Feed: `/docs/reference/issues-security/official-cve-feed/`
- Blog, "Fixing the Subpath Volume Vulnerability in Kubernetes" (2018-04-04)

Kubernetes Enhancement Proposals (the GitHub repository `kubernetes/enhancements`): KEP-559 (volume subpath expansion), KEP-1029 (quotas for ephemeral storage), KEP-1698 (generic ephemeral volumes), KEP-1967 (size of memory-backed volumes), KEP-3857 (recursive read-only mounts), KEP-4639 (OCI volume source), KEP-5502 (emptyDir volume mode), KEP-5855 (bind mount options), KEP-6386 (pod-level ephemeral storage), KEP-6395 (dynamic node-local ephemeral volumes).

Source code (the GitHub repository `kubernetes/kubernetes` at tag v1.38.0):

- `staging/src/k8s.io/api/core/v1/types.go`, `pkg/apis/core/v1/defaults.go`, `pkg/apis/core/validation/validation.go`
- `pkg/volume/emptydir/empty_dir.go`, `empty_dir_linux.go`, `pkg/volume/hostpath/host_path.go`, `pkg/volume/image/image.go`, `pkg/volume/csi/csi_mounter.go`
- `pkg/volume/volume_linux.go`, `pkg/volume/util/util.go`, `pkg/volume/util/fs/fs.go`, `pkg/volume/util/subpath/subpath_linux.go`
- `pkg/kubelet/volumemanager/`, `pkg/kubelet/kubelet.go`, `pkg/kubelet/kubelet_pods.go`, `pkg/kubelet/kuberuntime/kuberuntime_manager.go`
- `pkg/kubelet/eviction/eviction_manager.go`, `pkg/kubelet/eviction/helpers.go`, `pkg/kubelet/stats/helper.go`, `pkg/kubelet/server/stats/`
- `pkg/controller/volume/ephemeral/controller.go`, `pkg/scheduler/framework/plugins/volumebinding/volume_binding.go`
- `staging/src/k8s.io/component-helpers/resource/helpers.go`, `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`

Other projects: the GitHub repository `containerd/containerd` at tag v2.4.4 (`internal/cri/opts/spec_linux_opts.go`, `internal/cri/server/container_image_mount.go`), `cri-o/cri-o` at tag v1.37.5 (`server/container_create_linux.go`), and `torvalds/linux` at tag v6.12 (`mm/shmem.c`, default mode of a tmpfs).

## Self-check questions

1. A container crashes and restarts. Which of its files are still there: those in the writable layer, in a disk-backed `emptyDir`, and in a memory-backed `emptyDir`?
2. Two pods exceed a `sizeLimit` of 1 GiB, one on disk and one in memory. What happens in each case, and who enforces it?
3. A pod has two containers with memory limits of 1 GiB and no limit. What is the size of a memory-backed `emptyDir` without a `sizeLimit`?
4. Why does the kubelet open a `subPath` step by step and mount a file descriptor, and not simply check the path?
5. A sidecar has an `ephemeral-storage` limit of 500 MiB. The application container has none and writes 2 GiB into an `emptyDir`. What happens?
6. Why is `OnRootMismatch` safe when the kubelet is interrupted in the middle of the ownership change?
7. A pod mounts `/mnt` of the node with `readOnly: true`. How can it still write to the node, and how do you prevent it?
8. A finished Job pod is still listed. Does its `emptyDir` still exist? Does the volume of its generic ephemeral volume?

> [!success]- Answers
> 1. The writable layer is new and empty. Both `emptyDir` volumes keep their files, because they belong to the pod.
> 2. On disk, the writes succeed, and the kubelet evicts the pod after its next measurement and check. In memory, the kernel refuses the write with "No space left on device", and the pod keeps running.
> 3. The pod has no total memory limit, because one container has none. The size is the node's allocatable memory.
> 4. A container could replace the directory with a symbolic link after the check and before the mount. A file descriptor points to the directory itself, so that a later change of the name has no effect.
> 5. The pod's total limit is 500 MiB, the sum of the limits that exist. The `emptyDir` counts for the pod, so the pod is evicted.
> 6. The root directory is changed last. If the walk is interrupted, the root still has the old group or mode, and the next attempt does the whole walk again.
> 7. A filesystem mounted below `/mnt` stays writable. Set `recursiveReadOnly: Enabled`, or do not mount the path at all.
> 8. The `emptyDir` was deleted when the pod ended. The generic ephemeral volume exists until the Pod object is deleted, because its claim is owned by the Pod.

**Next:** [[02 - Persistent Volumes, Claims and Storage Classes]]
