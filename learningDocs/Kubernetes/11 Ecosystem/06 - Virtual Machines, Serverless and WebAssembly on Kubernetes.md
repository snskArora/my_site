#kubernetes #ecosystem

# Virtual Machines, Serverless and WebAssembly on Kubernetes

> [!abstract] What you will learn
> - How three projects run something other than an ordinary long-running container, and why each of them still ends in a Pod.
> - KubeVirt: how a virtual machine becomes a pod that runs QEMU, and what that means for scheduling, networking, storage, eviction and live migration.
> - Knative Serving: how a request-driven autoscaler and a buffering proxy take an HTTP service to zero and back, with the arithmetic.
> - WebAssembly: how a RuntimeClass and a containerd shim run a module instead of a Linux program, and which Kubernetes features stop working.
> - What each project adds to the cluster, how each one fails, and which Kubernetes versions it names.
> - How to choose between these models and plain containers.

## Summary

Kubernetes schedules Pods. It does not care much what is inside them. Three families of projects use that freedom:

| Model | Project here | What runs in the pod | Main idea |
|---|---|---|---|
| Virtual machine (VM) | KubeVirt | A QEMU process with its own guest kernel | A controller turns a VM object into a Pod |
| Serverless | Knative Serving | An ordinary container plus a proxy sidecar | An autoscaler driven by requests, and a component that holds requests while there are no Pods |
| WebAssembly (Wasm) | runwasi and SpinKube | A Wasm module inside a runtime process | A different containerd shim, chosen with a RuntimeClass |

Each project replaces a different layer. KubeVirt puts new kinds and controllers *above* the Pod, and a hypervisor *inside* it. Knative adds kinds above the Deployment, and a data path in front of it. Wasm changes nothing above the Pod. It replaces what the runtime starts *below* it.

So most of what you know still applies: requests, taints, probes, Services, NetworkPolicies, quotas and disruption budgets. This chapter shows where it applies unchanged, and where it does not. It is an outline and not a manual for any of the projects.

### Versions described here

All facts come from each project's documentation and repository, read on 2026-12-28.

| Project | Version | Released | Kubernetes versions it names |
|---|---|---|---|
| KubeVirt | v1.10.0 | 2026-11-18 | Built for 1.37, also supports 1.36 and 1.35 |
| Containerized Data Importer (CDI) | v1.67.0 | 2026-12-03 | None found |
| Knative Serving | v1.24.2 | 2026-12-08 | Minimum 1.35. Its end-to-end workflow uses 1.35 and 1.36 |
| Knative Eventing | v1.24.1 | 2026-12-01 | Minimum 1.35 |
| runwasi, Wasmtime shim | v0.6.1 | 2026-06-12 | None found |
| containerd-shim-spin | v0.29.0 | 2026-12-18 | None found |
| Spin Operator | v0.6.1 | 2025-07-09 | None found |
| runtime-class-manager | v0.3.0 | 2026-12-14 | None found |

> [!warning] None of these names Kubernetes 1.38 as supported
> KubeVirt supports the three Kubernetes minor versions that were current at its own release. Its schedule plans v1.11, the first release after Kubernetes 1.38, for 2027-03-24. Check the project before you upgrade a cluster that depends on it ([[06 - Upgrades, Version Skew and API Deprecations]]).

## KubeVirt: virtual machines as pods

### The objects

KubeVirt adds CustomResourceDefinitions (CRDs, see [[01 - Custom Resources and CRDs]]). The main kinds are in `kubevirt.io/v1`.

| Kind | Role | Closest thing you know |
|---|---|---|
| `VirtualMachine` (VM) | The lasting definition. Can be started and stopped, and keeps its disks. | A StatefulSet with one replica (the documentation's own comparison) |
| `VirtualMachineInstance` (VMI) | One running instance. | A Pod |
| `VirtualMachineInstanceReplicaSet` | A group of similar, ephemeral VMIs. | A ReplicaSet |
| `VirtualMachineInstanceMigration` | A request to move one VMI to another node. | No equivalent: a Pod never moves |
| `KubeVirt` | The configuration of the installation. | A component configuration file |
| `DataVolume` (`cdi.kubevirt.io/v1beta1`, from CDI) | Creates a PersistentVolumeClaim (PVC) and fills it with a disk image. | A claim with a data source |

`spec.runStrategy` on the VM decides what happens when the guest stops. `Always` starts it again. `RerunOnFailure` does so only after a failure, so a user can shut the machine down from inside. `Once` never restarts it, `Manual` leaves the decision to you, and `Halted` keeps it off. The older boolean `spec.running` is deprecated.

### The components

```mermaid
flowchart LR
  U["User"] --> API["API server"]
  API <--> VA["virt-api: webhooks, start, stop, console"]
  VC["virt-controller"] --> API
  VH["virt-handler (DaemonSet)"] --> API
  subgraph N["Node"]
    VH --> VL
    subgraph POD["virt-launcher pod"]
      VL["virt-launcher"] --> LV["libvirt daemon"] --> Q["QEMU process: the guest"]
    end
    Q --> KVM["/dev/kvm"]
  end
```

- **virt-api** serves defaulting, validation and the actions that are not plain objects, such as start, stop and console access.
- **virt-controller** is the cluster-wide controller. It creates a Pod for each VMI.
- **virt-handler** runs on every node as a privileged DaemonSet. It has the role for VMs that the kubelet has for Pods: it compares the VMI with the running machine, and reports back.
- **virt-launcher** is the main process of the VM's Pod. It uses a local libvirt daemon to start and watch QEMU. QEMU is the program that emulates the machine. KVM (Kernel-based Virtual Machine) is the Linux kernel feature that lets guest code run directly on the CPU.

The Pod is there to provide the cgroups and Linux namespaces in which QEMU runs. The kubelet sees an ordinary pod. It does not know that a guest kernel is inside.

### From VirtualMachine to running guest

1. You create a `VirtualMachine` with `runStrategy: Always`. The controller creates a VMI with the same name.
2. virt-controller sees the VMI and creates a Pod named `virt-launcher-<name>-<suffix>`. The VMI is its owner.
3. The normal scheduler binds the Pod. The Pod requests CPU, memory and the device `devices.kubevirt.io/kvm`. It also selects nodes with the label `kubevirt.io/schedulable: "true"`.
4. The kubelet starts the Pod: volumes, sandbox, network, containers. This is the same path as for any pod ([[02 - Kubelet Pod Startup and Shutdown - From Spec to Processes]]).
5. virt-controller writes the node name into the VMI. Responsibility now passes to the virt-handler on that node.
6. virt-handler passes the VMI definition to virt-launcher, which starts the guest.

**Stopping** goes through the same process. When the Pod is told to end, virt-launcher forwards the signal to the guest and tries to hold the Pod until the guest has shut down. The Pod's grace period is therefore 30 s longer than the VMI's own (derived from `pkg/virt-controller/services/template.go`). **Probes** are written in the VMI and work as in a Pod, with one addition: an `exec` probe runs *inside the guest*, through the QEMU guest agent, which must be installed there.

The `kvm` device is offered by virt-handler through the device plugin interface ([[08 - Devices, GPUs and Dynamic Resource Allocation]]). That is how an unprivileged Pod gets access to `/dev/kvm`. It is not a scarce device: virt-handler advertises 1,000 by default (derived from `cmd/virt-handler/virt-handler.go`). It works as a filter for nodes that can run VMs. Without hardware support the VM fails to start, unless the cluster-wide setting `useEmulation` allows slow software emulation.

### A minimal manifest

```yaml
apiVersion: kubevirt.io/v1
kind: VirtualMachine
metadata:
  name: legacy-db
  namespace: shop
spec:
  runStrategy: Always
  dataVolumeTemplates:
    - metadata:
        name: legacy-db-root
      spec:
        source:
          registry:
            url: docker://registry.example.com/vm-disks/legacy-db:2026-12
        storage:
          accessModes: ["ReadWriteMany"]
          resources:
            requests:
              storage: 40Gi
  template:
    metadata:
      labels:
        app: legacy-db
    spec:
      evictionStrategy: LiveMigrate
      domain:
        cpu:
          cores: 2
        resources:
          requests:
            memory: 4Gi
        devices:
          disks:
            - name: root
              disk:
                bus: virtio
          interfaces:
            - name: default
              masquerade: {}
      networks:
        - name: default
          pod: {}
      volumes:
        - name: root
          dataVolume:
            name: legacy-db-root
```

Every network needs an interface with the same name, and every disk needs a volume with the same name. The first half of each pair is what the guest sees. The second half is what the cluster provides.

### Networking

The Pod gets its address from the normal CNI plugin ([[01 - The Network Model and CNI]]). KubeVirt then connects the guest to the Pod's network. This connection is called the binding.

| Binding | How it works | Consequence |
|---|---|---|
| `masquerade` | The guest gets an internal address. `nftables` rules in the pod translate it to and from the Pod's address. | Works with Services and live migration. The guest does not see its cluster address. |
| `bridge` | The Pod's own IPv4 address is handed to the guest by DHCP. | The pod itself has no address left. Live migration is not allowed when this is used on the pod network. |
| `passtBinding` | A user-space process, `passt`, connects the guest. | Also supported with Istio. |
| `sriov` | A hardware network function is passed to the guest. | Needs SR-IOV (single-root I/O virtualization) hardware and an extra network. |

> [!warning] Set the binding explicitly
> If you leave out `interfaces`, KubeVirt connects the pod network with `bridge`. The documentation itself warns about this type on the pod network, and such a VM cannot be live migrated.

Labels on the VMI are copied to its Pod. So a Service or a NetworkPolicy selects VMs exactly as it selects Pods. A restart or a migration puts the guest in a *different* Pod with a different Pod address. Clients must therefore use a Service ([[04 - Services and EndpointSlices]]).

For a second network, for example an existing VLAN, KubeVirt uses Multus. Multus is a CNI plugin that calls other CNI plugins and so gives a pod several interfaces. Each extra network is described by a `NetworkAttachmentDefinition` object.

### Storage

A disk is a volume of the Pod that QEMU opens.

- **PVC with `volumeMode: Block`:** QEMU uses the raw device.
- **PVC with `volumeMode: Filesystem`:** the volume holds one file, `disk.img`.
- **`containerDisk`:** the disk comes from a container image. It is ephemeral, and all changes are lost when the VMI ends.

A new PVC is empty, and an empty disk does not boot. CDI solves this. A `DataVolume` names a source (a URL, a registry image, another claim or an upload). CDI creates the PVC and a pod that writes the image into it. CDI also provides volume populators, which plug into the claim's own `dataSourceRef` field ([[04 - Volume Snapshots, Clones and Data Sources]]). A DataVolume from `dataVolumeTemplates` is deleted together with the VM, and so is its storage.

### Scheduling and accounting

The scheduler sees only the Pod's requests, so KubeVirt has to translate:

- **CPU:** by default each virtual CPU (vCPU) requests 1/10 of a CPU. The ratio is `cpuAllocationRatio`. There is no CPU limit by default. So a node's vCPUs are overcommitted ten to one unless you change this. `dedicatedCpuPlacement` asks for whole CPUs instead ([[07 - Node Resource Managers - CPU, Memory and Topology]]).
- **Memory:** the guest's memory plus a calculated overhead for QEMU and the helper processes. By default there is no limit.

KubeVirt does not support memory ballooning, the technique that takes unused memory back from a guest. The documentation says that instances cannot give back memory they have allocated. Plan with the full size of the guest.

### Live migration and eviction

Live migration is stable and enabled by default. It moves a running guest between nodes:

1. Somebody creates a `VirtualMachineInstanceMigration`, or an eviction triggers it.
2. A second, target virt-launcher Pod is created and scheduled. The cluster needs room for both.
3. In the default *pre-copy* mode the guest keeps running on the source while its memory is copied. Pages that change are copied again.
4. When little is left, the guest continues on the target. The source Pod ends.

What it needs, from the documentation:

- Volumes with `ReadWriteMany` access, unless the volume is migrated too. For block storage that usually means `ReadWriteMany` with `volumeMode: Block` ([[05 - Storage Backends Compared - Cloud Block, Ceph, Longhorn and Local]]).
- No `bridge` binding on the pod network.
- Ports 49152 and 49153 free in the Pod.
- A guest that does not change its memory faster than the network can copy it.

The result of these checks is the VMI condition `LiveMigratable`. By default at most 5 migrations run in the cluster, and 2 leave any one node.

`evictionStrategy` connects this to `kubectl drain`. With `LiveMigrate`, a KubeVirt webhook answers the eviction request with HTTP 429 and marks the VMI, and virt-controller migrates it. A PodDisruptionBudget for each such VMI protects the Pod meanwhile. `kubectl drain` simply retries until the Pod is gone ([[10 - Disruptions, Eviction and Graceful Shutdown]]). With `LiveMigrate` on a VM that *cannot* migrate, the drain never finishes. `LiveMigrateIfPossible` shuts such a VM down instead.

### What it costs, and where it fits

You pay for a guest kernel and helper processes per VM, for a privileged DaemonSet, for shared storage if you want migration, and for a second set of skills. KubeVirt fits when software needs its own kernel or operating system, when you want to move existing machines next to containers and use one API for both, or when tenants need whole machines. If you only want a stronger boundary around a *container*, use a sandboxed runtime such as Kata Containers ([[07 - Sandboxing and Runtime Security]]).

## Knative: request-driven services

### The objects

Knative Serving adds four main kinds in `serving.knative.dev/v1`.

| Kind | Role |
|---|---|
| `Service` | What you write. Manages the other three. Short name `ksvc`. |
| `Configuration` | The desired state of the code and its settings. Each change creates a Revision. |
| `Revision` | An immutable snapshot of one version. Each one has its own Deployment. |
| `Route` | Maps an address to one or more Revisions, with percentages. |

> [!warning] Two kinds are called Service
> A Knative `Service` is not the core `v1` `Service`. In `kubectl`, write `ksvc` for the Knative one.

A Revision plays the part that a ReplicaSet plays in a Deployment ([[04 - ReplicaSets and Deployments]]). The difference is that old Revisions can keep serving. Traffic between versions is split by percentage in the Route, and not by the number of Pods.

Below the Revision, Knative creates internal objects that you read only for debugging: a `PodAutoscaler` (the scaling settings), a `ServerlessService` (where traffic goes now) and an internal `Ingress` called KIngress (what the networking layer must configure).

### The components and the data path

```mermaid
flowchart LR
  C["Client"] --> G["Ingress gateway"]
  G -- "zero or little spare capacity" --> A["activator"]
  G -- "enough spare capacity" --> QP
  A --> QP
  subgraph P["Pod of the Revision"]
    QP["queue-proxy"] --> APP["app container"]
  end
  A -. "demand" .-> AS["autoscaler"]
  QP -. "concurrency" .-> AS
  AS -. "replica count" .-> D["Deployment"]
```

- **activator:** a shared proxy. It receives requests for Revisions that have no Pods or too little spare capacity. It holds them until a Pod is ready.
- **autoscaler:** collects the metrics and decides the number of Pods every 2 seconds.
- **queue-proxy:** a sidecar in every Pod. It counts concurrent requests, enforces a hard limit if you set one, and handles readiness and draining.
- **controller** and **webhook:** reconcile and validate the objects.

Each Revision has two core Services. The *private* one has a selector and always lists the Revision's Pods. The *public* one has no selector, and Knative writes its endpoints. They are either the Pods (`Serve` mode) or a set of activators (`Proxy` mode). Moving the activator in and out of the path is therefore only a change of endpoints. That is a use of selector-less Services ([[04 - Services and EndpointSlices]]).

### The networking layer

Knative does not include a gateway. It needs an implementation of KIngress:

| Layer | State | When |
|---|---|---|
| Kourier (net-kourier) | GA | You have no gateway yet. It is only Envoy and a small controller. |
| Contour (net-contour), Istio (net-istio) | Supported by the community | You already run one of them. |
| Gateway API (net-gateway-api) v1.24.1 | Beta | You want one gateway for everything. Its test page names Gateway API v1.4.1 with Istio, Contour and Envoy Gateway. |

The Gateway API integration is thus tested against an older version than the one in [[09 - The Gateway API]].

### Autoscaling: KPA and HPA

The annotation `autoscaling.knative.dev/class` selects the autoscaler of a Revision.

| | KPA (Knative Pod Autoscaler) | HPA class |
|---|---|---|
| Part of the core | Yes, and the default | No, a separate installation |
| Metrics | `concurrency` (default), `rps` | CPU, memory, custom |
| Scale to zero | Yes | No |
| Who changes the replicas | Knative's autoscaler | A HorizontalPodAutoscaler that Knative creates |

*Concurrency* is the number of requests in progress at the same moment. Two settings control it:

- The **soft limit** (annotation `autoscaling.knative.dev/target`, default 100) only guides the autoscaler.
- The **hard limit** (`containerConcurrency`, default 0, which means none) is enforced by queue-proxy. Further requests wait.

The autoscaler aims at 70% of the limit by default, so that new Pods start before the limit is reached.

It averages over two windows. The **stable window** is 60 s. The **panic window** is 10% of it, so 6 s. If the demand in the panic window reaches 200% of what the ready Pods can handle, the autoscaler enters panic mode. It then follows the short window and does not scale down. It leaves panic mode after a full stable window without a new reason.

### A minimal manifest

```yaml
apiVersion: serving.knative.dev/v1
kind: Service
metadata:
  name: web
  namespace: shop
spec:
  template:
    metadata:
      annotations:
        autoscaling.knative.dev/max-scale: "20"
    spec:
      containerConcurrency: 10
      containers:
        - image: registry.example.com/web:1.4.2
          ports:
            - containerPort: 8080
          resources:
            requests:
              cpu: 100m
              memory: 128Mi
```

There is no selector, no replica count and no separate core Service. Knative creates them.

### Pods, scheduling and storage

The Pods come from a normal Deployment, so the scheduler, quotas and node autoscaling work as usual. Three differences matter:

- Every Pod also carries queue-proxy, which requests 25m CPU by default.
- Knative resolves image tags to digests when it creates a Revision. The controller must be able to reach the registry.
- `configMap`, `secret`, `projected` and `emptyDir` volumes work. PVCs need a feature flag, and `runtimeClassName` needs one too. Both are off by default. The documentation adds that a PVC does not by itself make a stateful workload safe here.

### Compared with an HPA at zero, and with KEDA

Since Kubernetes v1.37, an HPA can scale to zero with an object or external metric (beta, on by default). KEDA has done the same from event sources for longer ([[05 - Autoscaling Pods - HPA, VPA and KEDA]]). Both fit work that waits in a queue. Neither holds an HTTP request while no Pod exists: a core Service without endpoints cannot buffer. That buffer is what Knative adds.

### Knative Eventing

Eventing is a separate installation and does not need Serving. It delivers events by HTTP POST in the CloudEvents format. A *source* sends events to a `Broker`. A `Trigger` (both `eventing.knative.dev/v1`) filters them and names the target, which can be a Knative Service or a core Service. The default broker keeps events in an in-memory channel. The project says that this channel is best effort and should not be used in production. Choose a broker with a real store behind it, such as Kafka.

### When to choose it

Knative fits HTTP services with uneven or rare traffic, many small services that are mostly idle, and teams that want revisions and traffic splitting without writing several objects. It fits badly when the work is not started by a request, when the process keeps state on local disk, or when the first request must never wait. `min-scale: "1"` removes that wait, and also the saving.

## WebAssembly through a RuntimeClass

### The idea

WebAssembly is a portable binary format for programs. A module cannot make system calls. It can only call functions that its host, the Wasm runtime, gives it. WASI (WebAssembly System Interface) is a standard set of such functions for files, clocks, network and so on. A *component* is the newer packaging of modules with typed interfaces.

Kubernetes has no Wasm feature. It has RuntimeClass, which selects a runtime handler on the node. In containerd a handler names a shim, the small process that manages the containers of a pod ([[04 - Container Runtimes - CRI, containerd and runc]]). Replace the shim, and something else runs.

- **runwasi** is a containerd sub-project: a Rust library for writing such shims, with shims for Wasmtime, WasmEdge, Wasmer and WAMR.
- **containerd-shim-spin** is a shim built on runwasi. It runs applications written with Spin, a framework for Wasm functions.
- **SpinKube** is a CNCF (Cloud Native Computing Foundation) sandbox project around that shim. It adds an operator with the kinds `SpinApp` and `SpinAppExecutor` (`core.spinkube.dev/v1alpha1`), and runtime-class-manager, which installs shims on nodes from a `Shim` object (`runtime.spinkube.dev/v1alpha1`).

### How a module starts

```mermaid
flowchart LR
  K["kubelet"] -- "RunPodSandbox, handler: spin" --> CD["containerd"]
  CD --> SH["containerd-shim-spin-v2"]
  SH --> PA["pause container (Linux)"]
  SH --> CT["container process: Wasm runtime"]
  CT --> M["Wasm module"]
```

1. The Pod names a RuntimeClass, and the kubelet passes its handler to containerd.
2. containerd sets up the sandbox and calls CNI as always. The pod has a normal network namespace and address.
3. For each container, the shim checks what it has been given. If the image has Wasm layers, or the entry point is not an ELF binary or a script, the shim treats it as Wasm. Otherwise it starts a normal Linux container. So the pause container and ordinary sidecars can live in the same pod.
4. For Wasm, the shim uses Youki's `libcontainer` library to create the cgroup and the Linux namespaces. Inside them it runs the Wasm runtime instead of calling `exec` on a program.
5. The shim may compile the module to native code first. It keeps the result in containerd's content store until the image is removed.

### The image

There are two ways to package a module, and both use an ordinary registry:

- **In a normal image:** the `.wasm` file is a file in a filesystem layer.
- **As an OCI (Open Container Initiative) artifact:** the module is itself a layer. The CNCF working group's format has the config type `application/vnd.wasm.config.v0+json` and one layer of type `application/wasm`. Spin uses its own layer types as well.

Wasm layers need containerd 2.0, 1.7.7 or 1.6.25 at least. Because the module is not tied to a CPU type, one artifact can serve both `amd64` and `arm64` nodes, provided that the shim is installed on both.

### The manifests

```yaml
apiVersion: node.k8s.io/v1
kind: RuntimeClass
metadata:
  name: wasmtime-spin-v2
handler: spin
scheduling:
  nodeSelector:
    spin: "true"
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: hello-wasm
  namespace: shop
spec:
  replicas: 2
  selector:
    matchLabels:
      app: hello-wasm
  template:
    metadata:
      labels:
        app: hello-wasm
    spec:
      runtimeClassName: wasmtime-spin-v2
      containers:
        - name: app
          image: registry.example.com/hello-spin:1.0.0
          command: ["/"]
          ports:
            - name: http
              containerPort: 80
          resources:
            requests:
              cpu: 100m
              memory: 128Mi
          readinessProbe:
            httpGet:
              path: /hello
              port: http
```

`handler: spin` must match the runtime's name in containerd's configuration on the node. `scheduling.nodeSelector` keeps the Pods on nodes that have the shim. The label is an example. The `command` is a placeholder, because the project's own examples set it although no program is started. The path `/hello` depends on the application.

With the Spin Operator you write a `SpinApp`, and the operator creates a Deployment much like this one, plus a Service.

### What is isolated, and what is not

| Layer | Linux container | Wasm through runwasi |
|---|---|---|
| Linux namespaces and cgroups | Yes, by runc | Yes, by Youki's library |
| Host kernel | Shared | Shared: the Wasm runtime is a normal process on it |
| System calls by your code | Direct, and filtered only if a seccomp profile is set | None. The module calls the host functions of the runtime |
| Main thing you must trust | The kernel's system call surface | The Wasm runtime, then the kernel behind it |

This table is my summary. Wasm adds a second boundary inside the container. It does not add a second kernel, as gVisor or a VM does ([[07 - Sandboxing and Runtime Security]]). The boundary is also only as narrow as the host makes it. The Wasmtime shim, for instance, gives the module the container's whole root directory (derived from `crates/containerd-shim-wasmtime/src/instance.rs`). So mounted Secrets and the service account token are readable, as in a container.

### What does not work

runwasi's shim answers a request for `exec` with "exec is not supported" (`containerd-shimkit/src/sandbox/shim/local.rs`). Several Kubernetes features depend on it:

| Feature | State | Use instead |
|---|---|---|
| `kubectl exec`, `kubectl cp` | Not possible. A Wasm image has no shell either | Logs, metrics, traces |
| `exec` probes and `exec` lifecycle hooks | Not possible | `httpGet` or `tcpSocket` probes, which only need a port |
| In-place resize | The shim has no `Update` call, which containerd needs (derived from the same file) | Replace the Pod |
| Programs that need threads, sockets or a filesystem in a way that WASI or Spin does not offer | Depends on the runtime | Build against the target runtime. Spin can check an application against a shim version |

Services, HTTP probes, NetworkPolicies, `kubectl logs`, ConfigMaps, Secrets and an HPA on CPU need nothing special.

> [!question] Verify against current documentation
> Neither project publishes a list of the `securityContext` fields that take effect for a Wasm container. Test each one that your policy relies on (user, seccomp profile, capabilities, read-only root filesystem), and look at the resulting process on the node. Test `kubectl debug` with an ephemeral container too.

### Maturity, and when to choose it

Be careful here. The runwasi roadmap says that the project is in active development towards a stable 1.0. The Wasmtime shim's README calls its support for WASI 0.2 components experimental. SpinKube's kinds are `v1alpha1`, its support is best effort, and the last Spin Operator release is from July 2025, although the shim itself is updated often.

Wasm fits small, stateless request handlers in a language that compiles well to it, where many instances must be dense and start quickly, and where you control the nodes. The projects claim smaller artifacts and faster starts than containers. Measure that for your own application. It does not fit existing programs that expect a full Linux environment, or nodes where you cannot install a shim. A Knative Service or a plain Deployment is the safer default.

## Comparison

| | KubeVirt | Knative Serving | Wasm shim |
|---|---|---|---|
| Unit you write | `VirtualMachine` | Knative `Service` | Deployment, or `SpinApp` |
| Unit that is scheduled | One Pod per VM | Pods of a Deployment per Revision | Ordinary Pods |
| Needs on the node | KVM, privileged DaemonSet | Nothing | A shim and containerd configuration |
| Added to the data path | Address translation in the pod | Gateway, activator, queue-proxy | Nothing |
| Kernel | Own guest kernel | Shared | Shared |
| Scale to zero | No, but a VM can be stopped | Yes, on requests | Only with KEDA or an HPA on an external metric |
| Persistent storage | Central | Behind a flag, discouraged | Limited by the runtime |
| Survives a node drain | By live migration | By replicas | By replicas |
| API stage | `v1` | `v1` | RuntimeClass `v1`, SpinKube `v1alpha1` |

### Decision guide

> [!tip] Rule of thumb
> This guide is mine. Test it with one real workload for a few weeks, and compare cost, latency and the number of incidents with a plain Deployment.

```mermaid
flowchart TD
  A{"Does it need its own kernel or another operating system?"} -- "yes" --> KV["KubeVirt"]
  A -- "no" --> B{"Do you only want a stronger wall around a container?"}
  B -- "yes" --> SB["Sandboxed runtime"]
  B -- "no" --> C{"Is it HTTP, and idle for long periods?"}
  C -- "yes, and a slow first request is fine" --> KN["Knative Serving"]
  C -- "no" --> D{"Does it work from a queue?"}
  D -- "yes" --> KE["KEDA, or an HPA with an external metric"]
  D -- "no" --> E{"Small stateless handler, built for Wasm, on your own nodes?"}
  E -- "yes, and alpha APIs are acceptable" --> WA["Wasm shim"]
  E -- "no" --> DE["Plain Deployment"]
```

## Worked examples

> [!info] These examples are illustrative
> They are calculated from the documentation and source of the versions named above. Nothing was run on a cluster.

### Example 1: what a VM asks of the scheduler

The VM `legacy-db` has 2 vCPUs and 4 GiB of memory, on `amd64` with default settings.

**CPU:** 2 vCPUs / 10 = 0.2, so the Pod requests 200m.

**Memory:** the overhead in v1.10.0, derived from `pkg/hypervisor/kvm/hypervisorbackend.go`:

| Part | Amount |
|---|---|
| Page tables, memory / 512 | 8 MiB |
| virt-launcher and its monitor, libvirt and log daemons, QEMU itself (100 + 2 + 40 + 25 + 50) | 217 MiB |
| 8 MiB for each vCPU | 16 MiB |
| I/O thread | 8 MiB |
| Graphics device, attached by default | 32 MiB |
| **Sum** | **281 MiB** |

The request is about 4,096 + 281 = 4,377 MiB. During a live migration the target Pod needs the same again, so about 8,754 MiB for a while. The namespace's quota must leave room for it. If it does not, the migration object gets the condition `migrationRejectedByResourceQuota`.

### Example 2: draining the VM's node

1. `kubectl drain` posts an eviction for the virt-launcher Pod.
2. The API server calls KubeVirt's webhook. It marks the VMI for evacuation and answers 429.
3. virt-controller creates a migration object, and then the target Pod. The scheduler picks a node.
4. The virt-handlers on both nodes copy the memory and switch the guest over.
5. Meanwhile `kubectl drain` retries, and the VMI's disruption budget answers 429 each time.
6. The source Pod ends, and the next retry succeeds.

A Deployment replaces a drained Pod by a new one. Here the *guest* survives, and only its Pod is replaced. If no other node has 4,377 MiB free, the target Pod stays `Pending`, and the drain waits with it.

### Example 3: a burst on a Knative Service

`web` has `containerConcurrency: 10`, so the target is 10 x 70% = 7 requests per Pod. There are 4 ready Pods.

1. **Before.** 25 concurrent requests on average: `ceil(25 / 7)` = 4 Pods. Stable.
2. **Burst.** After some seconds the 6-second average is 60, and the 60-second average is 30.
3. **Panic check.** `ceil(60 / 7)` = 9 desired Pods. 9 / 4 = 2.25, which is at least 2.0. The autoscaler enters panic mode.
4. **Decision.** Stable window: `ceil(30 / 7)` = 5. Panic window: 9. The larger one wins, so the Deployment goes to 9 replicas. The scale-up limit (1,000 times the ready Pods) does not matter.
5. **After.** The count does not fall during panic mode. The mode ends when the threshold has not been reached for 60 s.

**Is the activator in the path?** It stays there while the spare capacity is below `target-burst-capacity`, by default 211. With 9 Pods the capacity is 90. 90 - 60 = 30, and 30 < 211, so yes. For 60 concurrent requests it would leave only at (211 + 60) / 10 = 27.1, so 28 Pods. With a small hard limit, the activator is practically always in the path. That is intended, but it makes the activator part of your capacity planning.

### Example 4: to zero and back

**Down:**

| Time | What happens |
|---|---|
| 0 s | The last request ends. |
| About 60 s | The whole stable window is empty. The autoscaler wants 0. |
| Then | The public Service switches to the activators. Knative probes until the activator answers. |
| At most 30 s later | `scale-to-zero-grace-period` is the upper limit for this step. It can be almost nothing if the activator was already in the path. The Deployment is set to 0 replicas. |

**Up,** with the first new request:

1. The gateway sends the request to an activator, because the Service's endpoints are activators.
2. The activator holds the request and reports the demand to the autoscaler, which calculates at once.
3. The autoscaler sets the Deployment to at least 1 replica.
4. The normal chain runs: ReplicaSet, Pod, scheduler, kubelet, image pull, sandbox, containers.
5. queue-proxy probes the application more often than the kubelet can, which saves up to a second.
6. The activator sees the new address in the private Service, probes it, and forwards the request.

The time of the first request is the sum of steps 2 to 6. Steps 4 and 5 dominate. If the image is not on the node, or if a new node is needed, the wait is much longer. The default limit for a request is 300 s.

## Good practice

**All three:** check the supported Kubernetes versions before each cluster upgrade, and give each project an owner who watches its webhooks and controllers ([[04 - Cluster Add-ons - cert-manager, external-dns and Friends]]). Rule of thumb: to test it, upgrade a copy of the cluster first.

**KubeVirt**

- **Use `masquerade` on the pod network.** Documented: `bridge` there prevents live migration and can confuse other software.
- **Decide on eviction for each VM.** Documented: the strategies differ in whether a drain waits, migrates or stops the VM. To test it, drain a node.
- **Disable beta feature gates in production unless you have tested them.** Documented: beta gates are on by default since v1.9, and the user guide recommends turning them off.
- **Lower the CPU ratio for busy guests.** Rule of thumb: ten vCPUs on one CPU suits idle machines only. To test it, look at the guests' CPU steal time.

**Knative**

- **Run at least 3 activators.** Documented: the default minimum is 1, and a single one is a single point of failure for every service at zero.
- **Run at least 2 replicas of the other control components.** Documented: high availability is off by default.
- **Set `max-scale`.** Rule of thumb: the default is unlimited, so a traffic peak can fill the cluster.
- **Set a hard concurrency limit only when the application needs it.** Documented: a low limit costs throughput and causes more cold starts.

**Wasm**

- **Always set `scheduling.nodeSelector` in the RuntimeClass.** Documented by the shim's README: otherwise Pods land on nodes without the shim.
- **Set `SystemdCgroup = true` for the handler on systemd nodes.** Documented by SpinKube: the default is cgroupfs, and the wrong driver can give wrong pod metrics. An HPA on CPU would then be wrong too.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| virt-launcher Pod is `Pending`, `Insufficient devices.kubevirt.io/kvm` | No node offers the device: no hardware virtualization, or virt-handler is not running | Check `/dev/kvm` and virt-handler on the nodes |
| Drain never ends, HTTP 429 repeated | `LiveMigrate` on a VM that cannot migrate, or no node has room for the target | Read the condition `LiveMigratable`. Add capacity or stop the VM |
| Migration does not finish | The guest changes memory faster than it is copied | More bandwidth, or allow auto-converge. Post-copy also works, but a failure during it loses the guest's state |
| VM is not restarted after its node died | The old VMI still exists, because its Pod is stuck terminating. KubeVirt never starts a second instance before the first is gone | Make sure that the node is really off, then follow [[05 - Node Lifecycle, Heartbeats and Failure Handling]] |
| `kubectl apply` of the KubeVirt operator is refused | The CRD is too large for the client-side apply annotation (v1.10 release notes) | `kubectl apply --server-side` |
| Knative Service never becomes ready | Image tag cannot be resolved, the container fails, or no networking layer is installed | Walk the conditions from Service to Revision |
| First requests time out | The cold start takes longer than the client waits | Smaller image, `min-scale: "1"`, a longer client timeout |
| All services at zero fail together | The activator is down | More activator replicas, spread over nodes |
| Wasm Pod: `FailedCreatePodSandBox`, `no runtime for "spin" is configured` | The handler is missing in containerd on that node | Install the shim, fix the node selector |
| Wasm Pod restarts, `exec` probe fails | The shim has no `exec` | Use an HTTP or TCP probe |

> [!warning] Installing a shim changes the node
> runtime-class-manager installs a shim with a Job on each selected node. The Job edits containerd's configuration and restarts containerd (derived from `cmd/node-installer/install.go`). Try it on one node first. Read what a restart means in [[04 - Container Runtimes - CRI, containerd and runc]].

## Debugging

The method is the same for all three: walk from the object that you wrote down to the Pod, and stop at the first one that is unhappy. From the Pod downwards, use [[04 - Troubleshooting Workloads]].

| | Object chain | Evidence |
|---|---|---|
| KubeVirt | VM, DataVolume, VMI, virt-launcher Pod, guest | `status.printableStatus` of the VM, conditions of the VMI, logs of the container `compute`, logs of virt-handler on that node, then the guest's console |
| Knative | Service, Configuration, Revision, PodAutoscaler, Deployment, Pod; and Route, KIngress | Conditions on each object. The documentation warns that the status of the Deployment does not reflect what Knative sees |
| Wasm | Deployment, Pod, RuntimeClass, node | Pod events, containerd's log on the node. runwasi adds the container ID and pod ID to each line |

Read-only commands to start with:

```bash
kubectl -n shop get vm,vmi,datavolume
kubectl -n shop get pod -l kubevirt.io=virt-launcher -o wide
kubectl -n shop get ksvc,configuration,revision,route
kubectl -n shop get podautoscaler,serverlessservice
kubectl get runtimeclass
```

`serverlessservice` shows the mode `Proxy` or `Serve`, and so whether the activator is in the path.

### Where the docs and the code differ

| Topic | What the docs say | What the code or another page says | What it means for you |
|---|---|---|---|
| KubeVirt memory overhead | "Resources requests and limits" (user guide): the default overhead is 32Mi | v1.10.0 adds about 281 MiB in example 1 (`pkg/hypervisor/kvm/hypervisorbackend.go`) | Plan with several hundred MiB per VM. Read the real request from the Pod |
| KubeVirt support matrix | The matrix in `kubevirt/sig-release` ends at KubeVirt 1.9 | The v1.10 release notes name Kubernetes 1.37 and the two versions before it | Use the release notes |
| Knative, waking from zero | `docs/scaling/SYSTEM.md`: the public Service is put in `Serve` mode | "HTTP Request Flows" and v1.24.2 (`pkg/reconciler/autoscaling/kpa/kpa.go`): it stays in `Proxy` mode until the spare capacity covers the burst target | Expect the activator in the path for small services, not only at zero |
| Knative networking layers | "Architecture" lists three layers | "Configure Knative networking" also describes the Gateway API layer, which is beta | Four exist, three are listed as supported by the community |
| Missing runtime handler | "Runtime Class" (kubernetes.io): the pod enters the `Failed` phase | runwasi's troubleshooting page shows repeated `FailedCreatePodSandBox` events. See also [[07 - Sandboxing and Runtime Security]] | Look at events, do not wait for `Failed` |
| Name of the Spin handler | The shim's README uses `handler: spin` | The runtime-class-manager sample uses `handler: spin-v2` | The name is free, but it must match the node's configuration |

## Checklist

- [ ] The project's supported Kubernetes versions include mine, or I have tested the combination.
- [ ] I know which Pod each VM, Revision or Wasm workload becomes, and what it requests.
- [ ] VMs: the binding, the eviction strategy and the access mode of each disk are chosen on purpose.
- [ ] VMs: there is room for a second copy during migration, in the nodes and in the quota.
- [ ] Knative: at least 3 activators, `max-scale` set, cold start measured from a node without the image.
- [ ] Knative: every service at zero has a client that can wait.
- [ ] Wasm: the RuntimeClass selects only nodes with the shim, and no probe or hook uses `exec`.
- [ ] Wasm: the `securityContext` fields that my policy needs were tested.

## Sources

All read on 2026-12-28.

KubeVirt and CDI:

- The GitHub repository `kubevirt/user-guide` at commit 396729d (2026-12-27): "Architecture", "Installation", "Live Migration", "Run Strategies", "Interfaces and Networks", "Service objects", "NetworkPolicy", "Istio service mesh", "Disks and Volumes", "Containerized Data Importer", "Resources requests and limits", "Node overcommit", "Node maintenance", "Unresponsive nodes", "Activating feature gates", "Release notes"
- The GitHub repository `kubevirt/kubevirt` at tag v1.10.0: `docs/components.md`, `docs/software-emulation.md`, `docs/handling-eviction-requests.md`, `docs/kubernetes-compatibility.md`, `staging/src/kubevirt.io/api/core/v1/types.go`, `pkg/hypervisor/kvm/hypervisorbackend.go`, `pkg/virt-controller/services/template.go`, `renderresources.go` and `nodeselectorrenderer.go`, `cmd/virt-handler/virt-handler.go`; and the release page of v1.10.0
- The GitHub repository `kubevirt/sig-release`: `releases/k8s-support-matrix.md`, `releases/v1.11/schedule.md`
- The GitHub repository `kubevirt/containerized-data-importer` at tag v1.67.0: `README.md`, `doc/cdi-populators.md`, the `v1beta1` API types

Knative:

- The GitHub repository `knative/docs` at commit af13350 (2026-12-26): "Knative Serving Architecture", "HTTP Request Flows", "Supported Autoscaler types", "Additional autoscaling configuration for Knative Pod Autoscaler", "Configuring scale to zero", "Configuring concurrency", "Configuring scale bounds", "Request buffering and Activator capacity", "Configure Knative networking", "Configuring Probing", "Volume Support for Knative services", "Converting a Kubernetes Deployment to a Knative Service", "Configuring high-availability components", "Tag resolution", the Eventing overview, broker and channel pages
- The GitHub repository `knative/serving` at tag knative-v1.24.2: `docs/scaling/SYSTEM.md`, `config/core/configmaps/`, `config/core/300-resources/`, `pkg/autoscaler/scaling/autoscaler.go`, `pkg/reconciler/autoscaling/kpa/kpa.go` and `scaler.go`
- The GitHub repositories `knative/eventing` at tag knative-v1.24.1, `knative-extensions/net-kourier` at tag knative-v1.24.2, `knative-extensions/net-gateway-api` at tag knative-v1.24.1 (`README.md`, `docs/test-version.md`)
- The GitHub repository `knative/community`: `mechanics/RELEASE-SCHEDULE.md`

WebAssembly:

- The GitHub repository `containerd/runwasi` at tag containerd-shim-wasmtime/v0.6.1: `docs/src/developer/architecture.md`, `docs/src/developer/roadmap.md`, `docs/src/oci-decision-flow.md`, `docs/src/getting-started/`, `docs/src/resources/troubleshooting.md`, `crates/containerd-shimkit/src/sandbox/shim/local.rs`, `crates/containerd-shim-wasm/src/sys/unix/container/`, `crates/containerd-shim-wasmtime/`
- The GitHub repositories `spinframework/containerd-shim-spin` at tag v0.29.0, `spinframework/spin-operator` at tag v0.6.1, `spinframework/runtime-class-manager` at tag v0.3.0, and `spinframework/documentation` at commit ede219a (2026-12-16)
- CNCF TAG Runtime, Wasm working group: "Wasm OCI Artifact layout", `tag-runtime.cncf.io/wgs/wasm/deliverables/wasm-oci-artifact/`

Kubernetes (kubernetes.io, repository state of 2026-12-27):

- Runtime Class: `/docs/concepts/containers/runtime-class/`
- The GitHub repository `containerd/containerd` at tag v2.4.4: `internal/cri/server/container_update_resources.go`

## Self-check questions

1. A VM and a container are both Pods to the kubelet. What inside the KubeVirt Pod is different, and which device makes it fast?
2. Why can a VM with the `bridge` binding on the pod network not be moved by `kubectl drain` with `evictionStrategy: LiveMigrate`, and what will you see?
3. A Revision has `containerConcurrency: 20` and the default utilization. The stable average is 100 concurrent requests. How many Pods does the KPA want?
4. A core Service with an HPA at zero replicas receives an HTTP request. A Knative Service at zero receives one too. What happens in each case?
5. Which object change moves the activator in and out of the data path?
6. Why does `kubectl exec` fail for a Wasm workload, and which probes still work?
7. Does running a module as Wasm give it a separate kernel? What does it add?
8. You drain a node with a migratable 4 GiB VM, and the namespace quota has 1 GiB of memory left. What happens?

> [!success]- Answers
> 1. The main process starts QEMU, which runs a complete guest with its own kernel. `/dev/kvm`, requested as `devices.kubevirt.io/kvm`, lets guest code run directly on the CPU.
> 2. That combination is not live-migratable. The webhook denies every eviction with 429 and starts no migration, so the drain keeps retrying. The VMI condition `LiveMigratable` is `False`.
> 3. The target is 20 x 0.7 = 14. `ceil(100 / 14)` = 8.
> 4. The core Service has no endpoints, so the connection fails. The Knative Service's endpoints are activators, which hold the request until a Pod is ready.
> 5. The endpoints of the Revision's public Service, which has no selector. The ServerlessService controls them.
> 6. The shim does not support `exec`, and the image normally has no shell. `httpGet` and `tcpSocket` probes work, because they need only an open port.
> 7. No. The Wasm runtime is a process on the host's kernel, inside normal Linux namespaces and cgroups. It adds a boundary in which the module can call only the functions that the runtime offers.
> 8. The target Pod needs about 4.3 GiB of requests and is rejected by the quota. The migration cannot start, and the drain waits. Raise the quota, or stop the VM.

**Next:** [[07 - Windows Nodes and Mixed-OS Clusters]]
