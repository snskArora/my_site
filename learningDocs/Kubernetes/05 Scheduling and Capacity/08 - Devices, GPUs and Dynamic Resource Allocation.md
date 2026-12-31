#kubernetes #scheduling #internals

# Devices, GPUs and Dynamic Resource Allocation

> [!abstract] What you will learn
> - How a device plugin turns hardware into a number on a node, and what happens to that number when the plugin, the kubelet or the device fails.
> - Why a number is not enough, and how Dynamic Resource Allocation (DRA) describes devices, requests and allocations as API objects.
> - Which API version is served in v1.38, and which of the DRA features are stable, beta or alpha, and on or off.
> - The path of one pod from a ResourceClaimTemplate to a running container: claim generation, allocation with a CEL selector, reservation, preparation on the node and injection through CDI.
> - How the scheduler searches for devices, and why the order of names, an incomplete pool or one bad expression changes the result.
> - Device taints, partitions, shared capacity, admin access and extended resource mapping, with the arithmetic.
> - What time-slicing, MPS and MIG really share, and what they do not isolate.
> - How to debug a pod that waits for a device, and how to move from a device plugin to DRA without giving one GPU to two pods.

## Summary

CPU and memory are built into Kubernetes. Everything else that a container may need from the hardware is a **device**: a GPU (graphics processing unit), a fast network card, an FPGA (a chip that can be reprogrammed). Kubernetes knows nothing about such hardware. It offers two interfaces, and vendors write the code.

1. **Device plugins** (stable since v1.26). A program on the node tells the kubelet "I have 8 healthy devices of type `example.com/gpu`". The kubelet publishes the number 8. The scheduler counts it down. The **kubelet** picks the concrete device after the pod has arrived.
2. **Dynamic Resource Allocation**, DRA (stable since v1.34). A driver publishes each device with its properties in the API. A user writes a claim: "one device with at least 40Gi of memory". The **scheduler** picks the concrete device, together with the node, and writes the choice into the claim. The kubelet asks the driver to prepare exactly that device.

The important difference is *who chooses, and with what knowledge*. With a device plugin the scheduler sees only a total. With DRA it sees the devices.

Five facts explain most of the behaviour in this file:

- **The claim is the record.** A device is in use because some ResourceClaim says so in `status.allocation`. No other object counts.
- **First fit wins.** The scheduler takes the first set of devices that satisfies everything. It does not look for the best one.
- **Selection is strict.** A selector that fails with an error stops the scheduling of the pod. It does not just skip the device.
- **The node part needs a living driver.** A pod cannot start, and cannot finish, while the driver on its node is away.
- **The two interfaces do not know each other's allocations.** Never let both hand out the same physical device.

This text describes Kubernetes v1.38.0. Where I combined several places in the code to reach a conclusion, it says "derived".

## Two interfaces side by side

| | Device plugin | DRA |
|---|---|---|
| What the API shows | A number per resource name in the Node's `status` | One entry per device, with attributes and capacity, in ResourceSlices |
| How a pod asks | `resources.limits: {example.com/gpu: 1}` | A ResourceClaim, usually generated from a template |
| Who picks the device | The kubelet, at pod admission | The scheduler, in its Filter step |
| Selection by property | Node labels only. No choice between the devices of one node | An expression per device |
| Sharing | Not between containers. A vendor can advertise one device several times | Between containers and pods through one claim, or by capacity |
| Devices outside a node | No | Yes, a slice can name a set of nodes or all nodes |
| Parameters for the device | No | Yes, opaque to Kubernetes and passed to the driver |
| Cleanup call to the driver | No | Yes, `NodeUnprepareResources` |
| Devices of different vendors placed close together | Topology Manager on the node, after scheduling | Constraints in the claim, before the node is chosen |

DRA does not replace device plugins. KEP-4381 lists that as a non-goal: for devices that fit "a single, linear quantity" the plugin remains a good solution. (A KEP is a Kubernetes Enhancement Proposal, the design document of a feature.)

## Extended resources and device plugins

An **extended resource** is a countable resource with a name outside the `kubernetes.io` domain, such as `example.com/gpu`. The rules are simple and strict: whole numbers only, no overcommitment, and a request must be equal to the limit if both are set. See [[08 - Resource Requests, Limits and Quality of Service]].

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: trainer
  namespace: ml
spec:
  containers:
  - name: main
    image: registry.example.com/trainer:1.0.0
    resources:
      limits:
        example.com/gpu: 1
```

An administrator can also write an extended resource into a Node by hand. Then Kubernetes counts it, but nobody hands anything to the container. A device plugin does both.

### Registration

A device plugin is a gRPC server on the node, usually a pod of a DaemonSet. (gRPC is a remote procedure call protocol. Here it runs over a Unix socket, a file through which two local programs talk.) The directory is fixed: `/var/lib/kubelet/device-plugins/`. It does not follow the kubelet's `--root-dir`.

```mermaid
sequenceDiagram
  participant P as Device plugin
  participant K as Kubelet (device manager)
  participant A as API server
  participant S as Scheduler
  P->>P: "Start own gRPC server on a socket"
  P->>K: "Register(version v1beta1, socket name, example.com/gpu)"
  K->>P: "GetDevicePluginOptions"
  K->>P: "ListAndWatch"
  P-->>K: "stream: gpu-a Healthy, gpu-b Healthy"
  K->>A: "Node status: capacity 2, allocatable 2"
  S->>A: "Bind pod that wants 1"
  K->>P: "Allocate(gpu-a) during pod admission"
  P-->>K: "device nodes, mounts, env, CDI names"
  K->>P: "PreStartContainer (only if the plugin asked for it)"
```

1. The plugin first starts its own server and then calls `Register` on `kubelet.sock`. The order matters, because the kubelet connects back at once.
2. The kubelet checks the API version and the resource name. The only accepted version is `v1beta1`. The feature is stable, but the API kept its beta name.
3. The kubelet calls `ListAndWatch`. This is a stream. The plugin sends the complete list of devices, and sends it again after each change. Each device has an ID, a health value and optionally its NUMA nodes (groups of CPUs with their own near memory).
4. With the next status update the kubelet writes the count into the Node.

### Allocation

The scheduler sees only the count. The plugin `NodeResourcesFit` subtracts the requests of the pods on the node ([[02 - Scheduler Plugins One by One]]). The choice of the device happens later, when the kubelet admits the pod. This is the same moment at which it reserves exclusive CPUs, so the Topology Manager can line them up ([[07 - Node Resource Managers - CPU, Memory and Topology]]).

The device manager chooses in this order (`devicesToAllocate` in `pkg/kubelet/cm/devicemanager/manager.go`):

1. Devices that an earlier init container of the same pod used and has given back. A sidecar (an init container with `restartPolicy: Always`) keeps its devices.
2. Healthy, free devices on the NUMA nodes that the Topology Manager selected. If the plugin implements `GetPreferredAllocation`, it is asked which of them it prefers, for example two GPUs with a direct link.
3. Other healthy, free devices, again after asking for the preference.

Then it calls `Allocate` with the chosen IDs. The answer describes how to change the container: device nodes, mounts, environment variables, annotations or CDI device names. The kubelet stores the answer in its checkpoint file and gives the values to the container runtime when it creates the container.

If `Allocate` fails, the pod is rejected at admission and becomes `Failed`. A controller must create a new one. Kubernetes has no call for the opposite direction: a device plugin is never told that a device was given back.

### Health and failure

`capacity` counts all devices, `allocatable` only the healthy ones. This is what follows from each event:

| Event | What the kubelet does | What you see |
|---|---|---|
| A device becomes unhealthy | Moves it to the unhealthy set. The pod that uses it keeps it | `allocatable` drops by 1, `capacity` stays. The container's `allocatedResourcesStatus` shows `Unhealthy` |
| The plugin disconnects | Marks all its devices unhealthy at once | `allocatable` 0 with the next status update, `capacity` unchanged. Running pods continue |
| The plugin stays away for more than 5 minutes | Removes the resource from its list | `capacity` 0 |
| The kubelet restarts | Deletes all sockets in the directory, reads the checkpoint, waits for plugins to register again | Capacity 0 for a moment. New pods must wait. Running pods continue |
| The node reboots | Admits the pods again, perhaps before the plugin has registered | Pods can fail with `UnexpectedAdmissionError` and a message such as `no healthy devices present; cannot allocate unhealthy devices example.com/gpu` |

The last row is a race that cannot be ordered away, because the plugin is itself a pod. The kubelet handles the plain restart separately: a container that is still running keeps its devices without a new allocation. The code calls these three flows out by name, "steady state", "kubelet restart" and "node reboot".

`allocatedResourcesStatus` in the container status is beta and on by default since v1.36 (gate `ResourceHealthStatus`). Kubernetes only reports the health. It does not restart or move the pod.

### Who uses which device

The kubelet serves a second local API, the **PodResources API**, at `/var/lib/kubelet/pod-resources/kubelet.sock`. `List` and `Get` return the devices of each container, including devices from DRA. Monitoring agents use it to put pod names on GPU metrics. Mount the directory, not the socket file: after a kubelet restart the old file is dead, and only the directory shows the new one.

### Node Feature Discovery in outline

A device plugin says how many devices a node has, not which model. Labels fill the gap. **Node Feature Discovery** (NFD, v0.20.1) runs a worker on every node, which finds hardware and kernel features and writes them into `NodeFeature` objects. A central `nfd-master` turns them into node labels such as `feature.node.kubernetes.io/pci-0302_10de.present` (PCI class 0302, vendor 10de). It can also set taints, if you switch that on. Pods select the labels with node affinity ([[03 - Placement - Affinity, Taints and Topology Spread]]). DaemonSets of drivers use them to run only where the hardware exists.

Labels describe the node as a whole. As soon as one node has two kinds of GPU, a label cannot say which one a pod will get. This is one of the limits that DRA removes.

## Dynamic Resource Allocation: the model

### Why it exists, and why it looks like this

The device plugin interface hides everything except a count. KEP-4381 names what cannot be built on that: devices outside a node, sharing between pods, choosing by property, parameters for the device, and cleanup after use.

The first design (KEP-3063, alpha from v1.26) let each driver decide about its own devices. Scheduler and drivers negotiated through the API, and the parameters were opaque to Kubernetes. It was withdrawn in v1.32, for two reasons that the KEP states. A cluster autoscaler could not simulate a decision that only the driver could make. And the negotiation needed many rounds through the API server.

The current design turned this around. Drivers **publish** their devices in a form that Kubernetes understands, and the scheduler **decides alone**, from data that it already has in memory. The price is also in the KEP: a driver can offer only what the published model can express. That is why DRA gains new fields in every release.

### The objects

All of them are in the API group `resource.k8s.io`.

| Kind | Scope | Written by | Purpose |
|---|---|---|---|
| ResourceSlice | Cluster | The driver | Lists devices of one pool: attributes, capacity, and which nodes can reach them |
| DeviceClass | Cluster | Administrator or driver installation | A named preselection of devices, with optional default configuration |
| ResourceClaim | Namespace | User or controller; `status` by the scheduler and driver | The request in `spec`, the chosen devices in `status.allocation`, the users in `status.reservedFor` |
| ResourceClaimTemplate | Namespace | User | A pattern from which one claim per pod is generated |
| DeviceTaintRule | Cluster | Administrator | Puts a taint on devices without asking the driver |
| ResourcePoolStatusRequest | Cluster | User (alpha) | A one-time question: how many devices are free in this pool? |

If you know storage, this helps: DeviceClass is like StorageClass, ResourceClaim is like PersistentVolumeClaim, and ResourceClaimTemplate is like the volume claim template of a StatefulSet. The comparison ends with the device itself. There is no object per device. A device is an entry in a slice, and its identity is the triple *driver, pool, device name*.

```mermaid
flowchart LR
  D["DRA driver on the node"] -->|publishes| RS["ResourceSlice"]
  T["ResourceClaimTemplate"] -->|copied by the claim controller| C["ResourceClaim"]
  P["Pod"] -->|names the template| T
  C -->|deviceClassName| DC["DeviceClass"]
  S["kube-scheduler"] -->|reads| RS
  S -->|reads| DC
  S -->|"writes status.allocation and reservedFor"| C
  K["kubelet"] -->|reads| C
  K -->|"NodePrepareResources"| D
```

### Which API version is served

| Version | Since | Served by default in v1.38 | Kinds |
|---|---|---|---|
| `resource.k8s.io/v1` | v1.34 | **Yes** | ResourceSlice, ResourceClaim, ResourceClaimTemplate, DeviceClass, and DeviceTaintRule since v1.37 |
| `v1beta2` | v1.33 | No | The same five kinds |
| `v1beta1` | v1.32 | No, and it cannot be switched on: it is no longer served from v1.38 | The four older kinds. A request has no `exactly` level |
| `v1alpha3` | | No | DeviceTaintRule (deprecated) and ResourcePoolStatusRequest |

So `v1` is enough for every stable feature. Old drivers may still need `v1beta2`, which an administrator must switch on with `--runtime-config` on the API server. A driver that knows only `v1beta1` does not work with v1.38: the lifecycle data of that version names 1.38 as its removal release, and `--runtime-config` does not bring it back (`staging/src/k8s.io/api/resource/v1beta1/zz_generated.prerelease-lifecycle.go`). The most frequent error when copying old examples is the shape: in `v1` the details of a simple request sit under `exactly:`.

The local gRPC interface between kubelet and driver has its own versions, `v1` and `v1beta1`. The kubelet supports both and takes the first supported one that the driver lists.

### State of every DRA feature in v1.38.0

The feature gate `DynamicResourceAllocation` itself no longer exists in the code. The base is always on. Setting the gate stops the component. The rest is governed by the gates below, taken from `versioned_feature_list.yaml` at v1.38.0. "Locked" means that you can no longer turn it off.

| Feature (gate) | Stage | On by default | What it adds |
|---|---|---|---|
| Admin access (`DRAAdminAccess`) | Stable since 1.36 | Yes, locked | Access to devices already in use, for monitoring |
| Prioritized list (`DRAPrioritizedList`) | Stable since 1.36 | Yes, locked | `firstAvailable`: alternatives in order of preference |
| Extended resource mapping (`DRAExtendedResource`) | Stable since 1.37 | Yes, locked | `limits: {example.com/gpu: 1}` served by DRA |
| Device status (`DRAResourceClaimDeviceStatus`) | Stable since 1.37 | Yes, locked | `status.devices`: the driver reports conditions and network data |
| Device taints (`DRADeviceTaints`) | Stable since 1.37 | Yes, locked | Taints in slices, tolerations in claims, eviction |
| Taint rules (`DRADeviceTaintRules`) | Stable since 1.37 | Yes, locked | The kind DeviceTaintRule |
| Partitionable devices (`DRAPartitionableDevices`) | Stable since 1.38 | Yes, locked | `sharedCounters`: overlapping devices that share hardware |
| Binding conditions (`DRADeviceBindingConditions`) | Stable since 1.38 | Yes, locked | Bind the pod only after the device is attached |
| Consumable capacity (`DRAConsumableCapacity`) | Stable since 1.38 | Yes | One device for several claims, each with an amount |
| Fractional ranges (`DRAFractionalCapacityRange`) | Stable since 1.38 | Yes | Steps below 1, such as `250m` |
| List attributes (`DRAListTypeAttributes`) | Beta since 1.38 | Yes | An attribute with several values, and `includes()` |
| Optional node operations (`DRAOptionalNodeOperations`) | Beta since 1.38 | Yes | Devices without any driver on the node |
| Status authorization (`DRAResourceClaimGranularStatusAuthorization`) | Beta since 1.36 | Yes | Separate permissions for allocation and device status |
| Filter timeout (`DRASchedulerFilterTimeout`) | Beta since 1.34 | Yes | Limits the search per node |
| Device health (`ResourceHealthStatus`, `ResourceHealthStatusMessage`) | Beta since 1.36 | Yes | Health in the container status |
| Node allocatable resources (`DRANodeAllocatableResources`) | Beta since 1.38 | **No**, unless the minimum compatibility version is 1.38 | A device that consumes or provides CPU and memory |
| Claims for pod groups (`DRAWorkloadResourceClaims`) | Beta since 1.37 | **No** | One generated claim per PodGroup |
| Pool status (`DRAResourcePoolStatus`) | Alpha since 1.36 | No | The kind ResourcePoolStatusRequest |
| Derived attributes (`DRADerivedAttributes`) | Alpha since 1.37 | No | Compare attributes that vendors named differently |
| Compatibility groups (`DRADeviceCompatibilityGroups`) | Alpha since 1.37 | No | Partitions that must not run together |
| Partition type (`DRAPartitionableDevicesType`) | Alpha since 1.37 | No | Free partitions per type in the pool status |
| Shared consumable capacity (`DRASharedConsumableCapacity`) | Alpha since 1.38 | No | Requested amounts from a counter shared by several devices |
| Capacity for extended resources (`DRAExtendedResourceCapacity`) | Alpha since 1.38 | No | An extended resource that is a slice of a device |
| Preemption for devices (`DRAPreemption`) | Alpha since 1.38 | No | Evict lower priority pods to free devices |

Two parts have no gate in Kubernetes: device metadata files in containers (beta since v1.37, switched on in the driver) and the standard attribute names.

## The API piece by piece

### ResourceSlice and pools

```yaml
apiVersion: resource.k8s.io/v1
kind: ResourceSlice
metadata:
  name: 0-gpu.example.com-worker-a-k9x2d
spec:
  driver: gpu.example.com
  nodeName: worker-a
  pool:
    name: worker-a
    generation: 1
    resourceSliceCount: 1
  devices:
  - name: gpu-0
    attributes:
      model:
        string: s24
      resource.kubernetes.io/pcieRoot:
        string: pci0000:00
    capacity:
      memory:
        value: 24Gi
  - name: gpu-1
    attributes:
      model:
        string: x80
      resource.kubernetes.io/pcieRoot:
        string: pci0000:80
    capacity:
      memory:
        value: 80Gi
```

A **pool** is a set of devices that one driver manages together. For devices inside a node, the pool usually has the name of the node. A pool can need several slices, because one slice holds at most 128 devices, or 64 if any of them uses taints, counters or list attributes.

A reader must never act on half a pool. Three fields protect it:

- `generation` goes up when a change of the pool touches more than one slice. The API documentation asks for a new value at every change, but the driver library keeps the value when a single update of one slice is enough (`resourceslicecontroller.go`). Readers use only the highest generation that they see.
- `resourceSliceCount` says how many slices belong to this generation. If fewer are visible, the pool is **incomplete** and the scheduler does not allocate from it.
- Device names must be unique in the pool. If not, the pool is **invalid** and is skipped as well.

*Where* the devices can be used is stated in exactly one of four ways: `nodeName`, `nodeSelector`, `allNodes`, or `perDeviceNodeSelection` with the choice on each device. The last three make devices outside a node possible.

An **attribute** is a typed value: string, integer, boolean or version, and with list attributes also a list of one of these. A **capacity** is a quantity. A name without a domain belongs to the domain of the driver, so `model` above is `gpu.example.com/model`. Names under `resource.kubernetes.io` are shared by all vendors: `pciBusID`, `pcieRoot` and `numaNode`.

### DeviceClass

```yaml
apiVersion: resource.k8s.io/v1
kind: DeviceClass
metadata:
  name: gpu.example.com
spec:
  selectors:
  - cel:
      expression: device.driver == "gpu.example.com"
  extendedResourceName: example.com/gpu
```

Every request names a class, and it cannot get a device that the class does not select. A class can also carry `config`, parameters for the driver that ordinary users cannot remove. The driver receives them marked `FromClass`, and those from the claim marked `FromClaim`. Changing a class affects later allocations only.

### ResourceClaim and ResourceClaimTemplate

```yaml
apiVersion: resource.k8s.io/v1
kind: ResourceClaimTemplate
metadata:
  name: big-gpu
  namespace: ml
spec:
  spec:
    devices:
      requests:
      - name: gpu
        exactly:
          deviceClassName: gpu.example.com
          allocationMode: ExactCount
          count: 1
          selectors:
          - cel:
              expression: device.capacity["gpu.example.com"].memory.compareTo(quantity("40Gi")) >= 0
```

`spec.spec` is not a typing error. The outer `spec` belongs to the template, and the inner one is copied into each claim. Both a claim's `spec` and a template are immutable. `ExactCount` with a count of 1 is the default, so you may leave these two lines out. The other mode, `All`, asks for every matching device, and fails if one of them is taken.

The choice between the two kinds decides about sharing and lifetime:

| | Claim that you create | Claim from a template |
|---|---|---|
| Named in the pod by | `resourceClaimName` | `resourceClaimTemplateName` |
| Pods per claim | Several, at most 256 | One |
| Created and deleted by | You | The claim controller and the garbage collector |
| Use it for | Pods that share one device | Replicas that need one device each |

A Deployment whose pods name one claim directly does not get one GPU per replica. All replicas share the same one, and they all run on nodes that can reach it.

### Selectors in CEL

CEL (Common Expression Language) is the small expression language that Kubernetes also uses for validation. The input is one device:

| Expression | Meaning |
|---|---|
| `device.driver` | The driver name |
| `device.attributes["gpu.example.com"].model` | An attribute, looked up by domain and then by name |
| `device.capacity["gpu.example.com"].memory` | A quantity. Compare it with `compareTo(quantity("40Gi"))` |
| `device.allowMultipleAllocations` | Whether the device can be shared by capacity |

An unknown *domain* gives an empty map. An unknown *name* is an error. If the expression ends in an error, the scheduler stops the attempt for this pod, on all nodes. This is part of the API contract: any result other than true or false "causes allocation of devices to abort". For derived attributes the API comments also give the reason: a mistake that shows at once is better than a match that fails silently.

The order protects you in the normal case. The selectors of the class run first, and a device that the class rejects is not tested further. A class that checks `device.driver` therefore keeps devices of other vendors away from your expression. Inside one driver you must protect yourself, because devices of two generations may have different attributes:

```yaml
selectors:
- cel:
    expression: device.attributes["gpu.example.com"].?model.orValue("") == "x80"
```

An expression may be 10 Ki long, and its cost is limited, both when it is stored and when it runs.

### Several devices that belong together

A claim can hold up to 32 requests, and its result up to 32 devices. `constraints` connect them:

- `matchAttribute`: all devices must have the same value, for example the same PCIe root (the point where a group of PCI devices connects to the processor). With list attributes it is enough that the lists have a common value.
- `distinctAttribute`: all devices must have different values.

```yaml
apiVersion: resource.k8s.io/v1
kind: ResourceClaimTemplate
metadata:
  name: gpu-with-near-nic
  namespace: ml
spec:
  spec:
    devices:
      requests:
      - name: gpu
        exactly:
          deviceClassName: gpu.example.com
      - name: nic
        exactly:
          deviceClassName: rdma.example.com
      constraints:
      - requests: ["gpu", "nic"]
        matchAttribute: resource.kubernetes.io/pcieRoot
```

A device without the attribute never satisfies the constraint. A constraint works only *inside one claim*. Two claims of the same pod cannot be compared. If GPU and network card must be close, put both requests into one claim.

This is the only alignment that DRA offers. The DRA manager of the kubelet is not a hint provider for the Topology Manager in v1.38.0. Exclusive CPUs and DRA devices are therefore not lined up with each other.

### How the pod uses a claim

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: trainer
  namespace: ml
spec:
  resourceClaims:
  - name: gpu
    resourceClaimTemplateName: big-gpu
  containers:
  - name: main
    image: registry.example.com/trainer:1.0.0
    resources:
      claims:
      - name: gpu
  - name: metrics
    image: registry.example.com/metrics:1.0.0
```

There are two steps. `spec.resourceClaims` brings the claim into the pod. `resources.claims` gives it to a container. The container `metrics` does not list the claim and does not see the device. If both listed it, both would use the same GPU. With `claims[].request` a container takes only one request of a larger claim.

## From claim to container: the mechanism

Example 1 below traces one pod with concrete values. This section explains the rules behind each step.

### The claim controller

The `resourceclaim-controller` in kube-controller-manager watches pods. For each entry with a `resourceClaimTemplateName` it creates a ResourceClaim in the pod's namespace:

- The name is `<pod>-<entry>-` plus a random suffix. Long names are shortened. **Do not guess the name.** Read it from `status.resourceClaimStatuses` of the pod.
- The pod is the owner, so the garbage collector removes the claim with the pod.
- The annotation `resource.kubernetes.io/pod-claim-name` records the entry name. If the controller crashes between creating the claim and writing the pod status, it finds the claim again by owner and annotation and does not create a second one.

If the template is missing, the controller records the event `FailedResourceClaimCreation` on the pod and tries again.

### The scheduler: waiting, searching, choosing

All of this is the plugin `DynamicResources`. [[01 - The Scheduler - Queue, Cycle and Framework]] explains the extension points.

**PreEnqueue.** While a claim does not exist yet, or is being deleted, the pod does not enter the active queue. There is no attempt and so no `FailedScheduling` event. The status update of the pod wakes it up.

**PreFilter.** The plugin looks at each claim of the pod.

- A claim that is **already allocated** limits the pod to the nodes in the allocation's `nodeSelector`. Nothing is searched.
- A claim that is **not allocated** needs a search. All named classes must exist.
- For a claim that is just being allocated for another pod, the pod must wait.

Then it collects all devices in use. These are the devices in the allocation of *every* claim in the cluster, plus those that the scheduler has chosen but not yet written.

**Filter.** For each candidate node the allocator searches:

1. It collects the pools that are usable on this node, and leaves out old generations. Incomplete and invalid pools stay in the list but give no devices.
2. It sorts the pools by driver name, then by pool name. Pools with binding conditions go to the end. The slices of a pool are sorted by name. Devices keep their order in the slice.
3. For the first request it takes the first device that is free, matches the class, matches the request, has enough capacity and counters, has no taint that is not tolerated, and does not break a constraint.
4. It continues with the next device or the next request. If a later request finds nothing, it goes back and tries another device for an earlier one.
5. The first complete solution ends the search. It covers all claims of the pod at once, or none.

This is an exhaustive search with an early exit. In a normal cluster it is fast. In the worst case the number of combinations explodes: many requests, many similar devices, and a constraint that nearly nothing satisfies. This is why `filterTimeout` exists (10 s per node by default). [[02 - Scheduler Plugins One by One]] describes what a timeout does to the pod, and where docs and code differ on it.

**Why first fit?** The comments in the API say that scoring of devices may come later. Until then the order is the only influence, and it belongs to the driver author. The library for drivers puts an index at the start of each slice name, so that the order in the driver's list is the order of the search. A user influences the result with selectors only. If a node has a small and a large GPU and your claim fits both, you may get the large one.

**Score.** Only `firstAvailable` gives points. Without it, all nodes are equal for this plugin and the other plugins decide.

**Reserve.** The plugin remembers the choice in memory, as an allocation "in flight". The next pod already sees these devices as taken. Nothing has been written yet.

**PreBind.** Now the plugin writes, in the background of the binding cycle:

1. An update adds the finalizer `resource.kubernetes.io/delete-protection`, so that an allocated claim cannot vanish.
2. An update of the status sets `allocation` and adds the pod to `reservedFor`, both in one request.

**Why two different fields?** `allocation` says which devices the claim holds. `reservedFor` says who may use the claim now. The kubelet refuses a pod that is not in the list, and nobody may take the devices away while the list is not empty. A claim that several pods share is allocated once and reserved many times.

The update carries the resource version, so a write based on an old version of the claim fails with a conflict. That protects a single claim. As a rule of thumb, let only one scheduler allocate the devices of a pool, just as only one scheduler should place pods on a node.

**PostFilter.** If no node fits, and one of the pod's claims is allocated to a place where the pod cannot run, the plugin removes that allocation, provided that nobody else has it reserved. The next attempt is free to choose again. This repairs the situation after a failed binding, which leaves the claim allocated but not reserved.

By default the scheduler does **not** evict pods to free devices. A pod with a high priority waits until a device becomes free ([[04 - Priority and Preemption]]). `DRAPreemption` (alpha, off) changes this for claims that belong to one pod and use devices of one node.

### The kubelet and the driver

A DRA driver on a node is called a **kubelet plugin**. It uses the general registration directory `/var/lib/kubelet/plugins_registry`, not the one of the device plugins. The kubelet calls two functions:

- `NodePrepareResources(claims)` before the pod sandbox is created
- `NodeUnprepareResources(claims)` after all containers have stopped

The order when a pod starts is: volumes mounted, then devices prepared, then the sandbox with its network, then images and containers. The kubelet does this:

1. It reads each claim **from the API server** and not from a cache. It checks that the claim belongs to the pod and is reserved for it.
2. It looks up the driver of each allocated device. If a driver is not registered, it stops here, before it has recorded anything. Such a pod can still be deleted without the driver.
3. It writes the claim and the pod into its checkpoint file `dra_manager_state`. From here on, somebody has to clean up.
4. It calls `NodePrepareResources` once per driver, with all claims of the pod for that driver. The request contains only namespace, name and UID. The driver reads the claim itself. The time limit is 45 seconds.
5. The driver returns, per claim, the devices with their CDI names. The kubelet stores them.

If a second pod on the node uses the same claim, step 4 is skipped. The devices are prepared already.

On failure the pod stays `Pending` and gets the event `FailedPrepareDynamicResources`. The kubelet tries again later. `NodePrepareResources` can therefore run several times for one claim, and drivers must make it idempotent, which means that repeating it does no harm.

**CDI**, the Container Device Interface, is how a device gets into the container. It is a specification for JSON files, usually in `/etc/cdi` or `/var/run/cdi`. A file describes what the container runtime must add for a named device: device nodes, mounts, environment variables, hooks, and since version 1.1.0 network interfaces. The kubelet passes only the *name* to the runtime, in the CRI field `CDI_devices`. (CRI is the Container Runtime Interface, the API between kubelet and runtime.) The runtime finds the file and edits the container configuration. The kubelet never needs to know what a GPU container looks like, and the same file works for other tools.

The runtime must have CDI switched on. According to the documentation of the NVIDIA DRA driver, this is the default in containerd from v2.0 and in CRI-O from v1.27.

### Cleanup, and the order that protects the hardware

When the pod ends, the kubelet waits until all containers have stopped, calls `NodeUnprepareResources`, and only **then** reports the final status. The comment in the kubelet says why: otherwise the control plane could give the device to the next pod while the driver is still working on it.

The claim controller sees that the pod has ended. It removes the pod from `reservedFor`. If the list is now empty, it also clears `allocation`, removes the finalizer, and deletes a generated claim. The pod object does not have to be deleted first: a finished Job pod frees its GPU even though you can still read its logs.

> [!warning] Force deletion breaks this order
> `kubectl delete pod --force --grace-period=0` removes the Pod object at once. The controller then frees the device, although the old container may still be running, and a new pod can receive the same device. The driver library calls the driver "the last line of defense" for this case. Check that your driver refuses a device that is still prepared for another claim. Do not force-delete pods with devices unless the node is really off.

### When the driver is away

| What happens | Effect |
|---|---|
| Driver process ends | Running containers continue. New pods on the node fail to prepare. Ended pods stay in `Terminating` or without a final status, because unprepare is not possible |
| No connection for 30 seconds | The kubelet deletes the ResourceSlices of this driver for its node. The scheduler stops sending pods there. Existing allocations stay |
| Driver comes back earlier | Nothing is deleted |
| The kubelet starts | It deletes all ResourceSlices of its node at once, because no driver has registered yet. The drivers publish them again |

The last row means that every restart of a kubelet takes its devices out of the scheduler's view for a short time. The driver library waits 30 seconds after a change before it publishes again (`DefaultSyncDelay`), so plan for about that long. This is derived from `dra_plugin_manager.go` and `resourceslicecontroller.go`. Slices without a `nodeName` are not touched.

Since Kubernetes v1.33 two instances of a driver can overlap on a node, so that an update has no gap. The driver must support it, and its DaemonSet needs `maxSurge` above 0 ([[06 - DaemonSets]]).

### Pods that skip the scheduler

A pod that is created with `spec.nodeName` never passes the scheduler. Its claim stays unallocated and the kubelet cannot start it. The claim controller helps in one case only: if the claim is already allocated, it adds the pod to `reservedFor`. Use a `nodeSelector` with the host name instead of `nodeName`.

## The features on top, one by one

### Prioritized list: "this, or else that"

`firstAvailable` replaces `exactly` and holds up to 8 alternatives. The search tries them in order and takes the first that works on the node.

```yaml
apiVersion: resource.k8s.io/v1
kind: ResourceClaimTemplate
metadata:
  name: one-big-or-two-small
  namespace: ml
spec:
  spec:
    devices:
      requests:
      - name: gpu
        firstAvailable:
        - name: big
          deviceClassName: gpu.example.com
          selectors:
          - cel:
              expression: device.capacity["gpu.example.com"].memory.compareTo(quantity("80Gi")) >= 0
        - name: small
          deviceClassName: gpu.example.com
          count: 2
```

The preference holds *per node*. Between nodes it is only a score, which other plugins can outweigh. Replicas of one Deployment can therefore end up with different alternatives, and the program must cope with that. The result names the choice as `gpu/small`, and a container still refers to `gpu`. `adminAccess` is not possible here.

ResourceQuota counts the worst case: for each class, the largest number that any alternative could take.

### Admin access: look at a device that is in use

A monitoring agent must see every GPU, although all of them are allocated. `adminAccess: true` in a request allows exactly this. Such an allocation ignores other claims, and other claims ignore it.

```yaml
apiVersion: resource.k8s.io/v1
kind: ResourceClaimTemplate
metadata:
  name: watch-all-gpus
  namespace: gpu-monitoring
spec:
  spec:
    devices:
      requests:
      - name: all
        exactly:
          deviceClassName: gpu.example.com
          allocationMode: All
          adminAccess: true
```

The guard is a label on the namespace: `resource.kubernetes.io/admin-access: "true"`. The API server rejects the claim or template without it, with the message ``admin access to devices requires the `resource.kubernetes.io/admin-access: true` label on the containing namespace``. Whoever may create claims in such a namespace has this access. So the permissions to label namespaces, and to create claims there, belong to administrators. What the driver allows with admin access is defined by the driver.

Admin access does not bypass taints. The request needs its own tolerations.

### Device taints: take a device out of service

A taint on a device works like a taint on a node, but it hits only the pods that use this device.

| Effect | New allocations | Pods that use the device |
|---|---|---|
| `None` | Not affected | Not affected. Useful as information, and as a dry run |
| `NoSchedule` | Prevented | Continue |
| `NoExecute` | Prevented | Deleted |

A taint comes from one of two sources. The **driver** writes it into the slice, for example when a health check fails. The **administrator** writes a DeviceTaintRule:

```yaml
apiVersion: resource.k8s.io/v1
kind: DeviceTaintRule
metadata:
  name: worker-a-gpu-1-repair
spec:
  deviceSelector:
    driver: gpu.example.com
    pool: worker-a
    device: gpu-1
  taint:
    key: example.com/repair
    value: planned
    effect: NoExecute
```

All parts of the selector must match. Leave out `device` and the rule covers the pool. Leave out the whole `deviceSelector` and it covers nothing. An *empty* selector `{}` covers every device in the cluster. For that intention write `all: true`, because the empty form gives a warning and may be rejected in future.

The **device taint eviction controller** in kube-controller-manager acts on `NoExecute`. It deletes the pod with a plain DELETE. This has two consequences:

- A PodDisruptionBudget does not stop it.
- The pod gets the condition `DisruptionTarget` with the reason `DeletionByDeviceTaintManager`, which a Job can use in its failure policy ([[07 - Jobs and CronJobs]]).

A claim can carry tolerations in its request. `tolerationSeconds` delays the eviction. The time counts from `timeAdded` in the taint, not from the start of the pod.

Before you set `NoExecute`, create the rule with `effect: None`. The controller then writes once into the rule's status how many devices the rule selects, and how many pods it would evict. If the number is right, change the effect.

### Partitionable devices: overlapping offers

Some hardware can be used whole or in parts. The driver wants to offer "the whole GPU", "half of it" and "a seventh of it" at the same time, but not all of them can be in use together.

The solution is a budget. A slice publishes **shared counters**, the stock of the physical device. Each logical device says how much it takes from the stock. The scheduler allocates a device only if every counter has enough left. The counters and the devices must be in different slices of the same pool.

```yaml
apiVersion: resource.k8s.io/v1
kind: ResourceSlice
metadata:
  name: 0-gpu.example.com-worker-c-counters
spec:
  driver: gpu.example.com
  nodeName: worker-c
  pool:
    name: worker-c
    generation: 1
    resourceSliceCount: 2
  sharedCounters:
  - name: gpu-0
    counters:
      memory:
        value: 80Gi
      engines:
        value: "7"
---
apiVersion: resource.k8s.io/v1
kind: ResourceSlice
metadata:
  name: 1-gpu.example.com-worker-c-devices
spec:
  driver: gpu.example.com
  nodeName: worker-c
  pool:
    name: worker-c
    generation: 1
    resourceSliceCount: 2
  devices:
  - name: gpu-0-small-0
    consumesCounters:
    - counterSet: gpu-0
      counters:
        memory:
          value: 10Gi
        engines:
          value: "1"
  - name: gpu-0-half-0
    consumesCounters:
    - counterSet: gpu-0
      counters:
        memory:
          value: 40Gi
        engines:
          value: "3"
  - name: gpu-0-full
    consumesCounters:
    - counterSet: gpu-0
      counters:
        memory:
          value: 80Gi
        engines:
          value: "7"
```

The user asks for a device as usual and does not see the counters. The partition does not have to exist yet. The driver can create it when it prepares the claim.

**Compatibility groups** (alpha, off) add a rule that counters cannot express: two partitions fit by size, but the hardware cannot run their modes together. Note the effect of a gate that is off: a pool whose devices declare groups counts as incomplete, and the scheduler allocates *nothing* from it. Shared consumable capacity behaves in the same way.

### Consumable capacity: one device for many claims

Here one device is allocated several times. The driver sets `allowMultipleAllocations: true`, and each claim takes an amount.

```yaml
apiVersion: resource.k8s.io/v1
kind: ResourceSlice
metadata:
  name: 0-nic.example.com-worker-a-7hq4c
spec:
  driver: nic.example.com
  nodeName: worker-a
  pool:
    name: worker-a
    generation: 1
    resourceSliceCount: 1
  devices:
  - name: eth1
    allowMultipleAllocations: true
    capacity:
      bandwidth:
        value: 10G
        requestPolicy:
          default: 1G
          validRange:
            min: 1G
            step: 1G
---
apiVersion: resource.k8s.io/v1
kind: ResourceClaimTemplate
metadata:
  name: three-gigabit
  namespace: ml
spec:
  spec:
    devices:
      requests:
      - name: net
        exactly:
          deviceClassName: nic.example.com
          capacity:
            requests:
              bandwidth: 3G
```

The rules for the amount:

- A request below `min` is raised to `min`. With `step`, it is rounded **up** to the next `min + n × step`.
- Without a request, the claim takes `default`. If there is no default, it takes the **whole** capacity.
- The result shows the real amount in `consumedCapacity`, and a `shareID` that tells the shares of one device apart.
- `capacity` does not require a shareable device. A device that cannot be shared and is large enough also fits, and is then taken as a whole. Add `device.allowMultipleAllocations == true` to the selector to prevent that.

> [!warning] A number in the API limits nothing by itself
> Kubernetes adds up the amounts and stops at the total. It does not enforce the 3G on the wire, or the memory on the GPU. Whether a pod can use more than its share depends on the driver. Ask for the mechanism before you rely on it.

The two features differ in who decides the size:

| | Partitionable devices | Consumable capacity |
|---|---|---|
| Sizes | Fixed by the driver, one device per possible part | Free, chosen in the claim within a policy |
| Entries in the slice | Many | One |
| Allocation | Each logical device once | The same device many times |
| Typical use | MIG, multi-host topologies | Network bandwidth, memory shares |

**Shared consumable capacity** (alpha, off) joins them. Several devices, for example the virtual functions of one network card, draw freely chosen amounts from one common counter.

### Binding conditions: wait until the device is there

Some devices must first be connected, for example a GPU in a separate box that a switch attaches to the chosen node. If the pod were bound at once, the kubelet would wait for a device that may never come.

The driver lists condition names in `bindingConditions` and `bindingFailureConditions` of the device, and usually sets `bindsToNode: true`. The scheduler allocates, writes the claim, and then waits in PreBind. It looks every 5 seconds whether all conditions in `status.devices[].conditions` are `True`. An external controller sets them after it has attached the device.

If a failure condition becomes `True`, or after 600 seconds (`bindingTimeout`), the attempt ends with an error. The next attempt finds the failed claim, removes the allocation and can choose another device. While the scheduler waits, the pod has the event `BindingConditionsPending`. Pools with such devices come last in the search, so a local device is preferred.

### Extended resource mapping: DRA for unchanged manifests

`extendedResourceName: example.com/gpu` in a DeviceClass lets old manifests use DRA. The pod still says `limits: {example.com/gpu: 1}`. Without that field the name `deviceclass.resource.kubernetes.io/<class>` works for every class.

The scheduler decides **per node**:

- If the node's `allocatable` for this name is above 0, a device plugin is responsible, and `NodeResourcesFit` counts as always.
- If it is 0 or absent and a class has the name, DRA is responsible. The scheduler builds a claim in memory and searches as usual. In PreBind it creates the claim `<pod>-extended-resources-<suffix>` and writes the mapping from containers to requests into `status.extendedResourceClaimStatus`. The kubelet uses the mapping.

If two classes have the same name, the newer one wins. Sharing, selectors and alternatives are not available this way, since the pod can only state a number.

> [!warning] Drain the node before you replace a device plugin with a DRA driver
> When a device plugin stops, `allocatable` falls to 0 with the next node status update, but its pods continue to use their devices. From that moment the DRA path is open for the same name, and DRA knows nothing about those pods. A new pod can receive a GPU that is in use. This follows from `extendeddynamicresources.go` and the device manager, and a test with the v1.38.0 scheduler and the kubelet's device and DRA managers reproduced it with a made-up device (see [[02 - Writing Device Plugins and DRA Drivers]]). Drain the node, replace the plugin, then allow pods again. For the same reason never run both for the same physical devices.

### The rest in short

| Feature | In one paragraph |
|---|---|
| Optional node operations (beta, on) | `skipNodeOperations: ["*"]` in a slice tells the kubelet not to call a driver. For devices that need no work on the node, you do not have to run an empty driver everywhere. The scheduler only uses nodes whose kubelet declares support. The setting is copied into the claim at allocation, so a later change does not affect running pods. |
| Node allocatable resources (beta, off) | A device can say that it also needs host memory (`overhead`), or that it *is* CPU or memory (`mapping`). The scheduler adds this to the pod's requests and writes it to `status.extraNodeAllocatableResources`. The kubelet uses it for cgroups. Without this feature, a CPU driver and the normal CPU accounting do not know of each other. |
| Derived attributes (alpha, off) | A request computes a new attribute with CEL, so that `matchAttribute` can compare two vendors that use different names. |
| Claims for PodGroups (beta, off) | One claim is generated for a group of pods and reserved for the group. This goes beyond 256 pods per claim. It also needs `GenericWorkload`. See [[09 - Batch and AI Workloads - Kueue, JobSet and Friends]]. |
| Device health (beta, on) | The driver streams the health of its devices to the kubelet, which writes it to `allocatedResourcesStatus`. Without an update for 30 seconds (or the driver's own limit) the state becomes `Unknown`. |
| Device metadata (beta, in the driver) | The driver mounts a JSON file with the attributes of the allocated devices under `/var/run/kubernetes.io/dra-device-attributes`. The program can read which GPU or which network interface it got. |
| Pool status (alpha, off) | A ResourcePoolStatusRequest is answered once with total, allocated, available and unavailable devices per pool. Before that, you must compare slices and claims yourself. |

## Sharing one GPU

A GPU that runs one small inference service is mostly idle. NVIDIA hardware and software offer three ways to share it. The facts here are from the device plugin v0.20.2 and the DRA driver v0.5.1. The DRA driver lives at `kubernetes-sigs/dra-driver-nvidia-gpu`. Its version numbers restarted with v0.4.0 in May 2026, so v25.12.0 is *older* than v0.5.1.

| | Time-slicing | MPS | MIG |
|---|---|---|---|
| Idea | Programs take turns | A control process lets programs run at the same time | The GPU is divided in hardware |
| Memory | Shared, no limit per program | A limit per client | Own memory per part |
| Compute | Equal time per process, no guarantee per pod | Limited share per client | Own units per part |
| A crash of one program | Affects all | Not stated in the two repositories | Isolated |
| Hardware | All NVIDIA GPUs | Multi-user mode needs the Volta generation or newer | Data centre models from the Ampere generation on |

MPS means Multi-Process Service. MIG means Multi-Instance GPU.

**With the device plugin**, sharing is a configuration of the whole node, and the same method applies to all its GPUs. The plugin just multiplies the number:

```yaml
version: v1
sharing:
  timeSlicing:
    resources:
    - name: nvidia.com/gpu
      replicas: 10
```

A node with 8 GPUs now advertises 80. A pod that asks for 2 does **not** get twice the power. It gets two tickets, perhaps for the same GPU. The README recommends `failRequestsGreaterThanOne: true` for this reason. `renameByDefault: true` changes the name to `nvidia.com/gpu.shared`, so that nobody gets a shared GPU by mistake. MPS with 10 replicas gives each client a tenth of memory and compute. The project calls MPS support experimental, and it does not work on GPUs with MIG.

For MIG, the option `MIG_STRATEGY` decides about the names. `mixed` advertises each part under its profile, such as `nvidia.com/mig-1g.10gb`. `single` advertises the parts as `nvidia.com/gpu`, which fits nodes where all parts are equal. The default is `none`.

**With the DRA driver**, sharing belongs to the claim. Two containers or pods that use one claim share the GPU, and the claim's `config` selects how. Dynamic MIG uses partitionable devices: the driver advertises every possible part, and creates it when a claim is prepared. Before that, somebody had to cut the GPU by hand and guess the sizes.

> [!info] State of the NVIDIA DRA driver at v0.5.1
> The README says that GPU allocation can be tried but is "not yet officially supported". Its second function, ComputeDomains for multi-node NVLink, is supported. The Helm chart installs the GPU part only with `gpuResourcesEnabledOverride=true`. The driver's own gates `TimeSlicingSettings`, `MPSSupport`, `DynamicMIG` and `ConsumableShares` are all alpha and off. DRA in Kubernetes is stable. That does not make every driver stable.

**Rule of thumb** for a choice: use MIG where tenants do not trust each other or need steady latency. Use time-slicing for development and tests, where nobody minds a neighbour. Test a shared setup with one program that allocates all GPU memory, and look at what happens to the others.

## Network devices in outline

DRA is not only for accelerators. A second network interface for a pod is a device as well: a physical card, or a *virtual function*, one of the many small cards into which SR-IOV (Single Root I/O Virtualization) hardware can split itself. The CNI plugin continues to create the normal pod network ([[01 - The Network Model and CNI]]). DRA adds interfaces beside it, and it brings two advantages: the scheduler knows how many are left, and `matchAttribute` can place the card near the GPU.

There is one difference in timing. `NodePrepareResources` runs *before* the sandbox exists, so the driver cannot yet move an interface into the pod's network namespace (a Linux namespace). Drivers solve this in one of two ways. The CDI file can name the interface (`netDevices`, since CDI 1.1.0), and a runtime that supports the field moves it. Or the driver also connects to the container runtime through NRI (Node Resource Interface, a plugin interface of the runtime) and acts when the sandbox is created. DRANET (v1.6.0), a driver under `kubernetes-sigs`, uses NRI. It publishes interfaces with attributes such as `dra.net/ifName` and `dra.net/rdma`.

A driver can report the result in the claim. `status.devices[].networkData` has fields for the interface name, the addresses and the hardware address. For packets that bypass the kernel, see [[20 - Kernel Bypass and Programmable Data Planes]].

## Worked examples

> [!info] These examples are illustrative
> They are derived from the documentation and the v1.38.0 source. Nothing was run on a cluster. The driver `gpu.example.com`, the names, the suffixes and the times are invented.

### Example 1: one pod from the template to the running container

**Starting point.** The DeviceClass `gpu.example.com` and the template `big-gpu` from above exist. The template asks for one device with at least 40Gi. Two nodes have GPUs:

| Pool (node) | Device | Memory | State |
|---|---|---|---|
| `worker-a` | `gpu-0` | 24Gi | Free |
| `worker-a` | `gpu-1` | 80Gi | Free |
| `worker-b` | `gpu-0` | 80Gi | Allocated to another claim |
| `worker-b` | `gpu-1` | 24Gi | Free |

A user creates the pod `trainer` with the entry `gpu`.

```mermaid
sequenceDiagram
  participant A as API server
  participant C as Claim controller
  participant S as Scheduler
  participant K as Kubelet on worker-a
  participant D as DRA driver on worker-a
  participant R as Container runtime
  C->>A: "1. create ResourceClaim trainer-gpu-x7k2p"
  C->>A: "2. apply pod status.resourceClaimStatuses"
  S->>S: "3. Filter: search devices per node"
  S->>S: "4. Reserve: remember gpu-1 as in flight"
  S->>A: "5. update claim: add finalizer"
  S->>A: "6. update claim status: allocation and reservedFor"
  S->>A: "7. bind pod to worker-a"
  K->>A: "8. get claim, check reservation"
  K->>D: "9. NodePrepareResources(claim UID)"
  D->>A: "10. get claim, read allocation"
  D-->>K: "CDI name example.com/gpu=c1f0-gpu-1"
  K->>R: "11. create sandbox, then container with CDI_devices"
  R->>R: "12. read the CDI file, edit the container configuration"
```

**Steps 1 and 2: claim generation.** Until step 2, PreEnqueue keeps the pod out of the active queue. The pod status then contains:

```yaml
status:
  resourceClaimStatuses:
  - name: gpu
    resourceClaimName: trainer-gpu-x7k2p
```

**Step 3: the search on each node.**

| Node | Device | Free | Class selector | Request selector | Result |
|---|---|---|---|---|---|
| `worker-a` | `gpu-0` | yes | true | 24Gi ≥ 40Gi: false | Next device |
| `worker-a` | `gpu-1` | yes | true | 80Gi ≥ 40Gi: true | **Solution found** |
| `worker-b` | `gpu-0` | **no** | not evaluated | not evaluated | Next device |
| `worker-b` | `gpu-1` | yes | true | 24Gi ≥ 40Gi: false | End of the pool |

The test for "in use" comes before the selectors because it is cheap. On `worker-b` the plugin rejects with `cannot allocate all claims`. Only `worker-a` is left.

**Steps 5 and 6: the write.** The claim now looks like this:

```yaml
apiVersion: resource.k8s.io/v1
kind: ResourceClaim
metadata:
  name: trainer-gpu-x7k2p
  namespace: ml
  annotations:
    resource.kubernetes.io/pod-claim-name: gpu
  finalizers:
  - resource.kubernetes.io/delete-protection
  ownerReferences:
  - apiVersion: v1
    kind: Pod
    name: trainer
    uid: 5b0c5c0e-6a3e-4a39-9f0e-2f7d2b1f0a11
    controller: true
spec:
  devices:
    requests:
    - name: gpu
      exactly:
        deviceClassName: gpu.example.com
        allocationMode: ExactCount
        count: 1
        selectors:
        - cel:
            expression: device.capacity["gpu.example.com"].memory.compareTo(quantity("40Gi")) >= 0
status:
  allocation:
    allocationTimestamp: "2026-12-28T10:00:00Z"
    devices:
      results:
      - request: gpu
        driver: gpu.example.com
        pool: worker-a
        device: gpu-1
    nodeSelector:
      nodeSelectorTerms:
      - matchFields:
        - key: metadata.name
          operator: In
          values:
          - worker-a
  reservedFor:
  - resource: pods
    name: trainer
    uid: 5b0c5c0e-6a3e-4a39-9f0e-2f7d2b1f0a11
```

The `nodeSelector` comes from the slice. Because the slice has a `nodeName`, the claim is now tied to `worker-a`.

**Steps 9 to 12: the device enters the container.** The driver writes a CDI file and returns its device name. This is a minimal example of such a file:

```json
{
  "cdiVersion": "0.6.0",
  "kind": "example.com/gpu",
  "devices": [
    {
      "name": "c1f0-gpu-1",
      "containerEdits": {
        "deviceNodes": [{ "path": "/dev/examplegpu1" }],
        "env": ["EXAMPLE_VISIBLE_DEVICES=gpu-1"]
      }
    }
  ]
}
```

The name contains part of the claim UID. The driver library recommends names that are never used twice, because runtimes may cache the files. Only the container `main` gets the device, since only `main` lists the claim.

**The end.** `main` finishes with success. The kubelet stops the pod, calls `NodeUnprepareResources`, and reports `Succeeded`. The claim controller clears `allocation` and `reservedFor`, removes the finalizer and deletes the claim. `gpu-1` is free.

**The price.** I counted the API requests for the claim on the way in and out (derived from the code of the claim controller, the scheduler plugin, the kubelet and the driver library):

| Phase | Requests | Count |
|---|---|---|
| Generate | Create claim, apply pod status | 2 |
| Allocate | Update claim, update claim status | 2 |
| Prepare | Get by the kubelet, get by the driver | 2 |
| Release | Update status, update (finalizer), delete | 3 |
| **Sum** | | **9** |

Nine more requests per pod is why the documentation has a page about tuning the controller manager and the scheduler for clusters with many short DRA pods.

### Example 2: a constraint and a step back

A pod uses the template `gpu-with-near-nic`. The node has two GPUs and one free network card:

| Device | `pcieRoot` |
|---|---|
| `gpu-0` | `pci0000:00` |
| `gpu-1` | `pci0000:80` |
| `nic-0` | `pci0000:80` |

1. Request `gpu`: take `gpu-0`. The constraint remembers `pci0000:00`.
2. Request `nic`: `nic-0` has `pci0000:80`. This does not match. No other card exists.
3. Step back: give up `gpu-0`, take `gpu-1`. The constraint remembers `pci0000:80`.
4. Request `nic`: `nic-0` matches. Solution: `gpu-1` and `nic-0`.

With two separate claims there would be no constraint. The pod would get `gpu-0` with `nic-0`, on two sides of the machine, and nothing would report it.

### Example 3: counters

The pool `worker-c` from the section about partitions has a stock of 80Gi and 7 engines. Assume that the driver also offers `gpu-0-half-1` (40Gi, 3 engines) and `gpu-0-small-1` (10Gi, 1 engine).

| Step | Device | Memory left | Engines left | Result |
|---|---|---|---|---|
| Start | | 80Gi | 7 | |
| 1 | `gpu-0-small-0` | 70Gi | 6 | Allocated |
| 2 | `gpu-0-half-0` | 30Gi | 3 | Allocated |
| 3 | `gpu-0-half-1` | needs 40Gi, 30Gi left | needs 3, 3 left | **Rejected**, one counter is enough |
| 4 | `gpu-0-full` | needs 80Gi | needs 7 | Rejected |
| 5 | `gpu-0-small-1` | 20Gi | 2 | Allocated |

One small partition at the start prevents two halves. This is fragmentation, and first fit does nothing against it. A driver author can influence it with the order of the devices. An administrator can keep small and large requests on different nodes.

### Example 4: shares of a network card

The device `eth1` has 10G, `min` 1G, `step` 1G, `default` 1G. Claims arrive in this order:

| Claim asks for | Calculation | Consumed | Total | Result |
|---|---|---|---|---|
| `3G` | 1G + 2 × 1G | 3G | 3G | Yes |
| nothing | `default` | 1G | 4G | Yes |
| `2500M` | (2.5 − 1) / 1 = 1.5, rounded up to 2 steps, 1G + 2G | 3G | 7G | Yes |
| `4G` | 7G + 4G = 11G, more than 10G | | 7G | No |
| `3G` | 7G + 3G | 3G | 10G | Yes, exactly full |

If the driver had set no `requestPolicy`, the second claim would have needed the full 10G. It would not have fitted.

### Example 5: a taint and its clock

A driver finds an error on `gpu-1` at 10:00:00 and sets a taint with `NoExecute`. The claim of the pod tolerates the key with `tolerationSeconds: 300`. The pod has a grace period of 30 seconds.

- 10:00:00: `timeAdded` of the taint. No new claim without a toleration gets the device.
- 10:05:00: 10:00:00 + 300 s. The controller deletes the pod. The program gets SIGTERM.
- At the latest at 10:05:30: SIGKILL. Then unprepare, and the device is free.

Now a controller creates a new pod from the same template at 10:06:00. The claim still tolerates the taint. The allocator only asks *whether* a toleration matches and does not look at `tolerationSeconds`, so it can choose `gpu-1` again. The eviction time is still 10:05:00, which has passed. The pod is deleted at once. This repeats until the taint is gone or another device comes first in the search. It is derived from `taintTolerated` in the allocator and `claimEvictionTime` in the eviction controller. Use a timed toleration only if other devices exist, or if a repair will remove the taint.

### Example 6: points for a preference

The template `one-big-or-two-small` meets two nodes. On node A the alternative `big` works. On node B only `small` works.

| Node | Chosen index | Points: 8 − index | Scaled: 100 × points / highest | Weight 2 |
|---|---|---|---|---|
| A | 0 | 8 | 100 | 200 |
| B | 1 | 7 | 87 | 174 |

The difference is 26 points in the final sum. `NodeResourcesFit` or a topology spread can easily turn that around. If "big" is a must, do not list "small".

## Good practice

- **Documented:** separate the permissions. DeviceClasses, ResourceSlices and DeviceTaintRules belong to administrators and drivers. Users need claims and templates only. The default role `edit` may write claims and templates, `view` may read them, and neither can read classes or slices. Tell your users which classes exist.
- **Documented:** give each driver only the permission `associated-node:update` and `associated-node:patch` on `resourceclaims/driver`, limited to its own driver name. The check is on by default since v1.36 (beta).
- **Documented:** drain the driver last. It must unprepare the devices of the other pods. `kubectl drain --ignore-daemonsets` leaves a DaemonSet driver in place.
- **Documented:** use a driver that supports overlapping updates, and connect its health check to a liveness probe.
- **Rule of thumb:** start with extended resource names on DRA and use claims where you need a property, a constraint or sharing. This keeps manifests simple. Test it by asking whether the pod would run equally well on *any* device of the class.
- **Rule of thumb:** write selectors for what the program needs (memory, architecture), not for one model name. New hardware then fits without a change. Test the expression against a dump of your slices.
- **Rule of thumb:** guard every attribute that is not on all devices of the class, with `.?name.orValue(...)`.
- **Rule of thumb:** put a taint on GPU nodes, so that ordinary pods do not fill their CPU and leave the GPUs idle ([[03 - Placement - Affinity, Taints and Topology Spread]]).
- **Documented:** limit devices per namespace with a ResourceQuota, for example `gpu.example.com.deviceclass.resource.k8s.io/devices: 4`. A request with `allocationMode: All` counts as 32 devices, the maximum of a claim, whatever the node really has (`resource_claims.go`).
- **Rule of thumb:** one owner per device. One driver, one interface (plugin or DRA) and one scheduler for each physical device.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Pod `Pending`, no `FailedScheduling` event | The claim does not exist. The template is missing, or a directly named claim is | Look for the event `FailedResourceClaimCreation`. Create the template or claim in the pod's namespace |
| `cannot allocate all claims` on all nodes | No free device matches: too strict a selector, all in use, a taint, an incomplete pool | Compare slices with the claim, as described below |
| `device class ... does not exist` | A typing error, or the driver is not installed | Create the class. The pod is tried again without further action |
| `CEL runtime error: no such key: ...` | The selector reads an attribute that one device does not have | Use optional access. The template is immutable, so create a new one |
| `resourceclaim not available on the node` | The claim is already allocated for another node | Normal for a shared claim. Other pods must be able to run on that node |
| Pod is bound but `Pending`, event `FailedPrepareDynamicResources` with `DRA driver ... is not registered` | The driver on the node is not running | Repair the driver. The kubelet tries again |
| The same event with `is not allowed to use ResourceClaim` | The pod is not in `reservedFor`, usually because it was created with `nodeName` | Let the scheduler place the pod |
| Pod hangs in `Terminating` | Unprepare fails or the driver is gone | Bring the driver back. Deleting by force can lead to double use |
| `invalid resource pools were encountered` | Duplicate device names, or counters that do not exist, in some pool on the node | Repair the driver that publishes the pool |
| No GPUs for a short time after a kubelet restart | Sockets and slices were deleted and must be published again | Wait. Avoid restarting the kubelets of all GPU nodes together |
| Pods fail with `UnexpectedAdmissionError` after a reboot | The pod was admitted before the device plugin registered | A controller replaces them. Clean up the failed pods |
| Two pods use one GPU | Device plugin and DRA run side by side, force deletion, or time-slicing under the normal name | See the warnings above |
| A Deployment with 5 replicas uses only one GPU | `resourceClaimName` instead of a template | Use `resourceClaimTemplateName` |
| A high-priority pod waits although low-priority pods hold GPUs | No preemption for DRA devices by default | Free a device by hand, or test `DRAPreemption` (alpha) |

## Debugging

Follow the objects in the order in which they are created.

1. **Pod.** `kubectl describe pod`. No claim name in `status.resourceClaimStatuses` means that the claim controller has not finished.
2. **Claim.** `kubectl get resourceclaims -n ml`. The column STATE says where you are:

| STATE | Meaning |
|---|---|
| `pending` | Not allocated. The question is for the scheduler |
| `allocated,reserved` | Scheduler finished. The question is for the kubelet and driver |
| `allocated` | Nobody uses it now. Normal for a moment. If it stays, a binding failed or a consumer has not come |
| `deleted,allocated,reserved` | Deletion waits for the last user |

3. **Slices.** `kubectl get resourceslices` lists node, driver and pool. No slices for a node: the driver is not running, or the kubelet has just started. Then look at the content with `-o yaml`. Compare the number of slices in each pool with `resourceSliceCount`, and check that all have the same `generation`.
4. **Who holds the devices?** List the allocations of all namespaces, for example `kubectl get resourceclaims -A -o yaml`, and look for the driver, pool and device. Remember DeviceTaintRules.
5. **Node.** Events of the pod, the log of the driver, then the log of the kubelet. The checkpoint `dra_manager_state` in the kubelet's root directory shows which claims it believes to be prepared.
6. **Container.** If the pod runs but the program finds no device, check that the *container* lists the claim, that the CDI file exists, and that CDI is enabled in the runtime.

The scheduler shows its search at log level 5, and the result for each device and expression at level 7. Raise the level only for a short time.

Useful metrics, all alpha in v1.38:

| Metric | Component | Use |
|---|---|---|
| `dynamic_resource_allocation_resource_claims` | kube-controller-manager | Number of claims by `allocated`, `admin_access` and `source` |
| `dra_operations_duration_seconds` | kubelet | Prepare and unprepare per pod, with `is_error` |
| `dra_grpc_operations_duration_seconds` | kubelet | The same per driver call |
| `dra_resource_claims_in_use` | kubelet | Claims on the node per driver |
| `scheduler_dra_bindingconditions_wait_duration_seconds` | kube-scheduler | Time spent waiting for attachment |

### Where the docs and the code differ

| Topic | What the docs say (page) | What v1.38.0 does (path) | What it means for you |
|---|---|---|---|
| Selecting devices in a DeviceTaintRule | By DeviceClass, driver, pool, device or CEL selector (Device Taints and Tolerations) | Only `driver`, `pool`, `device` and `all`. The fields for class and CEL were removed in v1.35 (`staging/src/k8s.io/api/resource/v1/types.go`) | You cannot taint by a hardware ID attribute. Name the device, or let the driver set the taint |
| Empty toleration | "Matches all taints" (same page) | The operator defaults to `Equal`, so `{}` matches only taints with an *empty value* (`zz_generated.defaults.go`, `devicetoleration.go`) | Write `operator: Exists` to tolerate everything |
| Order of the search | By the names of pools and slices (DRA API Objects) | By **driver name** first, then pool, then slice (`pools_incubating.go`) | Matters if one class matches several drivers |
| Binding conditions | An administrator must enable two feature gates (How DRA Works) | Both are stable and locked on (`versioned_feature_list.yaml`) | Nothing to enable |
| `DynamicResourceAllocation` gate | Check that it is not turned off (Set Up DRA in a Cluster) | The gate is not in the code | Do not set it |
| `DRASchedulerFilterTimeout` | Alpha, off (feature gate page) | Beta, on since v1.34 (`versioned_feature_list.yaml`) | The 10 s limit applies |
| Parallel work of the claim controller | "Hardcoded" (Good practices for DRA as a Cluster Admin) | The flag `--concurrent-resourceclaim-syncs`, default 50 (`cmd/kube-controller-manager/app/options/resourceclaimcontroller.go`) | You can raise it if the work queue grows |
| PodResources `Get` | Beta (Device Plugins) | Stable and locked on since v1.36 (`versioned_feature_list.yaml`) | Safe to use |
| Health message for device plugins | An entry can have a `message` (Device Plugins) | The device plugin API has no field for it. Only DRA drivers can send one (`deviceplugin/v1beta1/api.proto`) | Look in the plugin's log for the reason |

## Checklist

- [ ] I can say for each GPU workload whether a number is enough or whether it needs a property, a constraint or sharing.
- [ ] Every physical device has exactly one owner: one driver, one interface, one scheduler.
- [ ] My manifests use `resource.k8s.io/v1`, with `exactly:` or `firstAvailable:`.
- [ ] Pods that need their own device use a template. Pods that share one use a named claim.
- [ ] GPU and network card that must be close are requests in one claim with `matchAttribute`.
- [ ] Every selector is safe for devices that lack the attribute.
- [ ] CDI is enabled in the container runtime of all device nodes.
- [ ] The driver has a liveness probe, and I know what happens during its update.
- [ ] A drain removes the workloads first and the driver last.
- [ ] Only administrators can label namespaces for admin access.
- [ ] I know what my sharing method isolates, and what it does not.
- [ ] I checked the stage of the driver itself, not only that of DRA.

## Try it yourself

You need a throwaway cluster that you can afford to break. A driver that only simulates devices is enough.

1. **Watch the hand-over.** Create a pod with a template and watch pod, claim and slices at the same time. Observe which component writes which field, and in which order.
2. **Break the driver.** Stop the driver on one node. Observe the slices for one minute, start a new pod, and delete an old one. Explain the state of all three.
3. **Dry run of an eviction.** Create a DeviceTaintRule with `effect: None`, read its status, then change the effect. Observe the condition on the evicted pod and where its replacement goes.
4. **Share and separate.** Run a Deployment with three replicas, first with a named claim and then with a template. Compare the number of claims, the entries in `reservedFor` and the nodes.

## Sources

Documentation, kubernetes.io, version of 2026-12-27:

- Device Plugins: `/docs/concepts/extend-kubernetes/compute-storage-net/device-plugins/`
- Schedule GPUs: `/docs/tasks/manage-gpus/scheduling-gpus/`
- Dynamic Resource Allocation, with the pages DRA API Objects, How DRA Works, Observability of Dynamic Resources, DRA Features, Device Capacity Sharing and Partitioning, Device Taints and Tolerations: `/docs/concepts/resource-management/dynamic-resource-allocation/`
- Set Up DRA in a Cluster, Allocate Devices to Workloads with DRA, Access DRA Device Metadata: `/docs/tasks/configure-pod-container/assign-resources/`
- Good practices for Dynamic Resource Allocation as a Cluster Admin: `/docs/concepts/cluster-administration/dra/`
- Hardening Guide - Dynamic Resource Allocation: `/docs/concepts/security/hardening-guide/dynamic-resource-allocation/`
- Standard Device Attributes for Dynamic Resource Allocation: `/docs/reference/node/dra-standard-device-attributes/`
- Resource Quotas: `/docs/concepts/policy/resource-quotas/`

KEPs: 3573 Device Plugins, 4009 Add CDI devices to device plugin API, 3063 dynamic resource allocation (withdrawn), 4381 DRA Structured Parameters, 4815 DRA Partitionable Devices, 4816 DRA Prioritized List, 4817 Resource Claim Status With Possible Standardized Network Interface Data, 5004 DRA Extended Resource, 5007 DRA Device Binding Conditions, 5018 DRA Admin Access, 5055 device taints and tolerations, 5075 DRA Consumable Capacity, 5304 DRA Device Attributes Downward API, 5517 DRA Node Allocatable Resources, 5690 DRA Preemption.

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `staging/src/k8s.io/api/resource/v1/types.go`, `pkg/controlplane/instance.go` (versions served), `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`
- `pkg/kubelet/cm/devicemanager/manager.go` and `types.go`, `staging/src/k8s.io/kubelet/pkg/apis/deviceplugin/v1beta1/`
- `pkg/controller/resourceclaim/controller.go`, `pkg/controller/devicetainteviction/device_taint_eviction.go`
- `pkg/scheduler/framework/plugins/dynamicresources/`, `staging/src/k8s.io/dynamic-resource-allocation/structured/internal/incubating/` (the allocator that the default feature gates select)
- `pkg/kubelet/cm/dra/manager.go`, `pkg/kubelet/cm/dra/plugin/dra_plugin_manager.go`, `pkg/kubelet/kubelet.go`, `staging/src/k8s.io/kubelet/pkg/apis/dra/v1/api.proto`
- `staging/src/k8s.io/dynamic-resource-allocation/kubeletplugin/` and `resourceslice/`
- `pkg/registry/resource/utils.go`, `pkg/quota/v1/evaluator/core/resource_claims.go`, `plugin/pkg/auth/authorizer/rbac/bootstrappolicy/policy.go`

Other projects:

- The GitHub repository `NVIDIA/k8s-device-plugin` at tag v0.20.2, `README.md`
- The GitHub repository `kubernetes-sigs/dra-driver-nvidia-gpu` at tag v0.5.1, `README.md`, `site/content/docs/`, `pkg/featuregates/featuregates.go`
- The GitHub repository `cncf-tags/container-device-interface` at tag v1.1.2, `SPEC.md`
- The GitHub repository `kubernetes-sigs/node-feature-discovery` at tag v0.20.1, `docs/usage/`
- The GitHub repository `kubernetes-sigs/dranet` at tag v1.6.0, `README.md`, `pkg/apis/attributes.go`

## Self-check questions

1. A device plugin crashes. What happens to `capacity`, to `allocatable` and to the running pods, at once and after 6 minutes?
2. Why does the scheduler write `allocation` and `reservedFor` as two fields? Give one situation in which the first is set and the second is empty.
3. A pod with a claim template is `Pending`, and there is no `FailedScheduling` event. Where do you look, and why?
4. Your node has a 24Gi and an 80Gi GPU. A claim without selectors gets the 80Gi GPU. Is this a mistake? What can the user do, and what the driver author?
5. Why does the kubelet call `NodeUnprepareResources` before it reports the final pod status?
6. A pod needs a GPU and a network card on the same PCIe root. A colleague uses two templates. What goes wrong?
7. You stop the NVIDIA device plugin on a node with running GPU pods and start a DRA driver whose class has `extendedResourceName: nvidia.com/gpu`. What can happen?
8. When do you choose partitionable devices, and when consumable capacity?

> [!success]- Answers
> 1. `allocatable` becomes 0 with the next status update of the node, because all devices are marked unhealthy at once. `capacity` stays. After more than 5 minutes the resource is removed and `capacity` is 0 as well. Running pods continue the whole time. New pods cannot be scheduled there.
> 2. `allocation` says which devices the claim holds, `reservedFor` who may use it now. A claim can be shared, so one allocation can have many users. After a failed binding the claim is allocated, but the reservation has been taken back.
> 3. The claim probably does not exist, so PreEnqueue holds the pod back and no attempt takes place. Look at `status.resourceClaimStatuses`, at the event `FailedResourceClaimCreation`, and at whether the template exists in the same namespace.
> 4. No. The scheduler takes the first device that fits. The user can add a selector that excludes large devices, or put the small one first in `firstAvailable`. The driver author can list small devices first.
> 5. When the final status is visible, the claim controller frees the device, and the scheduler can give it to another pod. The driver must be finished by then.
> 6. A constraint works only inside one claim. With two claims nothing connects the devices, and the pod can get a pair on two different roots. Nothing reports this. Both requests belong in one template with `matchAttribute`.
> 7. `allocatable` for `nvidia.com/gpu` falls to 0, so the scheduler uses the DRA path for this name. DRA does not know of the old pods, because they have no claims. A new pod can get a GPU that is in use. Drain the node first.
> 8. Partitionable devices if the hardware has fixed parts that exclude each other, such as MIG. Consumable capacity if one device serves many claims with freely chosen amounts, such as bandwidth.

**Next:** [[09 - Batch and AI Workloads - Kueue, JobSet and Friends]]
