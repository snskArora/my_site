#kubernetes #internals

# Container Runtimes - CRI, containerd and runc

> [!abstract] What you will learn
> - What the Container Runtime Interface contains, call by call, and why it is a list of small commands and not "run this pod".
> - How the kubelet uses it: the two connections, the deadline of every call, list streaming and cgroup driver detection.
> - How containerd is built: plugins, content store, snapshotters, metadata database, leases, tasks, shims and sandbox controllers.
> - What `RunPodSandbox`, `CreateContainer` and `StartContainer` do inside containerd, and why a missing program is reported by the third call and not by the second.
> - How runc turns a `config.json` into a process, and what the systemd cgroup driver changes.
> - What survives when containerd restarts, when a shim dies and when the kubelet restarts.
> - How CRI-O differs, what lazy pulling is, and what `crictl` and `ctr` talk to.
> - Why dockershim existed and why it was removed.

## Summary

The kubelet does not start processes. It sends requests to a **container runtime** on the same machine, over a local socket, in a protocol called the **CRI** (Container Runtime Interface). With containerd, three more programs stand between that request and your application:

| Layer | Process | Lifetime | Job |
|---|---|---|---|
| Kubelet | `kubelet` | Long-running | Decides what should run, and calls the CRI |
| High-level runtime | `containerd` | Long-running, one per node | Images, filesystems, metadata, networking through CNI plugins, supervision |
| Shim | `containerd-shim-runc-v2` | One per pod, as long as the pod's sandbox | Parent of the pod's containers. Holds their output, collects their exit codes |
| Low-level (OCI) runtime | `runc` | Fractions of a second per call | Creates the Linux namespaces and cgroups, and executes your program |
| Your program | For example `web` | As long as the container | The application |

Three ideas explain most of the design.

1. **The CRI is imperative and small.** It has calls such as "create a sandbox" and "start this container". The kubelet keeps the desired state and the retry logic. The runtime only does what each call says.
2. **The daemon is not the parent of your containers.** The shim is. This is why you can restart or upgrade containerd while the containers keep running.
3. **The low-level runtime leaves.** After `runc` has started your program, no `runc` process remains. Your program is the process that `runc` prepared.

```mermaid
flowchart TB
  K["kubelet"] -- "CRI (gRPC on a Unix socket)" --> CD["containerd, with the CRI plugin"]
  CD -- "executes" --> CNI["CNI plugins"]
  CD -- "ttrpc on a Unix socket" --> S["containerd-shim-runc-v2, one per pod"]
  S -- "executes: create, start, delete" --> R["runc"]
  S -. "parent of" .-> P["pause"]
  S -. "parent of" .-> A["your container's process"]
  R -. "prepares, then exits" .-> A
```

What a container is made of (Linux namespaces, cgroups, overlay filesystems, images) is in [[02 - Containers from First Principles]]. How the kubelet decides which calls to make is in [[02 - Kubelet Pod Startup and Shutdown - From Spec to Processes]]. This file covers everything below those calls.

> [!info] Versions used in this file
> Kubernetes v1.38.0 with its CRI definition, containerd v2.4.4, runc v1.6.1 (the version that the containerd v2.4.4 repository names in `script/setup/runc-version`), OCI runtime specification v1.3.0, CRI-O v1.37.5 (the newest release on 2026-12-28), conmon v2.2.1, conmon-rs v1.2.3, cri-tools v1.38.0, stargz-snapshotter v0.19.1, SOCI snapshotter v0.16.1, nydus-snapshotter v0.16.2. Only Linux nodes are described.

> [!info] A support gap on the day of writing
> containerd's own table of recommended versions ends at Kubernetes 1.37 (containerd 2.4.0+ or 2.3.0+). CRI-O 1.38 has not been released yet. containerd v2.4.4 and CRI-O v1.37.5 are both built against the CRI library of Kubernetes 1.37, so they do not have the CRI additions of 1.38. The new fields and calls belong to alpha features that are off by default.

## The Container Runtime Interface

### What kind of API it is

The CRI is a set of **gRPC** services. gRPC is a remote procedure call protocol: the calls and messages are defined in a `.proto` file, and libraries for many languages are generated from it. The definition is part of the Kubernetes source, in `staging/src/k8s.io/cri-api/pkg/apis/runtime/v1/api.proto`. The runtime is the server and the kubelet is the client. The connection uses a Unix domain socket (a socket that is a file on the same machine), without encryption.

The only version is `v1`. The kubelet has required it since Kubernetes v1.26. If the runtime does not serve it, the kubelet does not register the node. The v1 API itself has been stable since v1.23.

There are two services:

- **RuntimeService**: sandboxes, containers, command execution, statistics, runtime status.
- **ImageService**: pulling, listing and removing images.

They are separate so that they can be served by two programs. The kubelet setting `containerRuntimeEndpoint` (default `unix:///run/containerd/containerd.sock`) names the first. `imageServiceEndpoint` names the second, and if it is empty the kubelet uses the first address for both.

### Why it is not a pod API

One could imagine a CRI with a single call, "make this pod so". The designers considered that and rejected it. The announcement of the CRI (2016) gives two reasons. Every runtime would have had to implement pod-level logic again, such as the restart backoff. And the Pod specification changes quickly, so every new feature would have needed a change in every runtime. With a container-level API, init containers needed no change in any runtime, because their order is the kubelet's business.

The invariant is: **the runtime has no opinion about what should run.** It never restarts a container on its own, and it does not know what a Deployment, a probe or a restart policy is. The kubelet is the level-triggered side ([[01 - The Kubelet - Architecture and the Sync Loop]]).

### Sandbox and container

The CRI knows two kinds of thing.

A **pod sandbox** is the environment that the containers of one pod share. The interface leaves open what it is. With runc it is a set of Linux namespaces and a cgroup parent. With Kata Containers it is a virtual machine. A sandbox has only two states, `SANDBOX_READY` and `SANDBOX_NOTREADY`.

A **container** is created inside one sandbox. It has four states: `CONTAINER_CREATED`, `CONTAINER_RUNNING`, `CONTAINER_EXITED` and `CONTAINER_UNKNOWN`. There is no way back from `EXITED`. When the kubelet "restarts" a container, it creates a new one with a new ID and a higher `attempt` number, in the same sandbox. That is why the pod keeps its IP address and the new container starts with an empty writable layer.

### All the calls, by purpose

This is the complete list in v1.38.0.

| Purpose | RuntimeService calls |
|---|---|
| Handshake and configuration | `Version`, `Status`, `RuntimeConfig`, `UpdateRuntimeConfig` |
| Sandbox lifecycle | `RunPodSandbox`, `StopPodSandbox`, `RemovePodSandbox`, `PodSandboxStatus`, `ListPodSandbox`, `StreamPodSandboxes`, `UpdatePodSandboxResources` |
| Container lifecycle | `CreateContainer`, `StartContainer`, `StopContainer`, `RemoveContainer`, `ContainerStatus`, `ListContainers`, `StreamContainers`, `UpdateContainerResources`, `ReopenContainerLog` |
| Commands and connections | `ExecSync`, `Exec`, `Attach`, `PortForward` |
| Statistics and metrics | `ContainerStats`, `ListContainerStats`, `StreamContainerStats`, `PodSandboxStats`, `ListPodSandboxStats`, `StreamPodSandboxStats`, `ListMetricDescriptors`, `ListPodSandboxMetrics`, `StreamPodSandboxMetrics` |
| Events | `GetContainerEvents` |
| Checkpoint and restore | `CheckpointContainer`, `CheckpointPod`, `RestorePod` |

| Purpose | ImageService calls |
|---|---|
| Images | `PullImage`, `ImageStatus`, `ListImages`, `StreamImages`, `RemoveImage`, `ImageFsInfo` |
| Security profiles from a registry | `PullSecurityProfile`, `ListSecurityProfiles`, `RemoveSecurityProfile` |

Some contracts from the comments in the definition matter in practice:

- `StopPodSandbox`, `RemovePodSandbox`, `StopContainer`, `RemoveContainer` and `RemoveImage` are **idempotent**. Calling them again for something that is already gone must succeed. The kubelet depends on this, because it repeats calls after an error or a restart.
- `StopPodSandbox` and `RemovePodSandbox` must forcibly end containers that still run.
- `ImageStatus` for an image that is not present is not an error. It returns an empty image.
- `RemoveImage` removes the image with **all** its tags. The disk space may be freed later.
- `UpdatePodSandboxResources` is best effort. A failure does not stop a resize.

### What the messages carry

`RunPodSandbox` carries a `PodSandboxConfig` and the name of a runtime handler. `CreateContainer` carries the sandbox ID, a `ContainerConfig` and the same `PodSandboxConfig` again. The important fields:

| `PodSandboxConfig` | Meaning |
|---|---|
| `metadata` | Pod name, UID, namespace and `attempt`. Together they identify the sandbox |
| `hostname`, `dns_config`, `port_mappings` | Input for the shared environment and for CNI |
| `log_directory` | `/var/log/pods/<namespace>_<name>_<uid>/` |
| `linux.cgroup_parent` | The pod's cgroup, which the kubelet has already created |
| `linux.security_context.namespace_options` | For network, PID, IPC and user namespaces: own (`POD`), shared with the node (`NODE`), or one per container (`CONTAINER`, for PID) |
| `linux.sysctls`, `linux.overhead`, `linux.resources` | Kernel parameters, and sums that a VM-based runtime can use to size the machine |

| `ContainerConfig` | Meaning |
|---|---|
| `metadata` | Container name and `attempt` |
| `image` | The image **ID** that was resolved after the pull, plus the reference that the user wrote |
| `command`, `args`, `working_dir`, `envs` | The process |
| `mounts`, `devices`, `CDI_devices` | Volumes as plain host paths, and devices |
| `log_path` | Relative to the sandbox's log directory, for example `web/0.log` |
| `linux.resources` | CPU shares, quota and period, memory limit, `oom_score_adj`, cpuset, and a map `unified` with raw cgroup v2 values |
| `linux.security_context` | User, groups, capabilities, `no_new_privs`, seccomp, AppArmor, SELinux, masked and read-only paths, privileged mode |
| `stop_signal` | The signal for a polite stop, if the pod sets one |

By the time a request reaches the runtime, all Kubernetes concepts have been resolved. A Secret volume is a directory on the host. A Service account token is a file. A `configMapKeyRef` is a string in `envs`. The runtime needs no access to the API server.

The definition says that annotations should not change what the runtime does, "in order to preserve a well-defined interface". Runtimes use them for experiments anyway, but containerd passes on only the pod annotations that the administrator has listed for a runtime (`pod_annotations`).

### Status, conditions, handlers and features

`Status` is how the runtime says "I am ready". The kubelet asks for it regularly. The answer has three parts:

- **Conditions.** Two are required: `RuntimeReady` and `NetworkReady`. If one is false, the kubelet reports the node as not ready. A runtime may add its own. containerd adds `ContainerdHasNoDeprecationWarnings`, which becomes false when the configuration uses something that a later version will remove. It is worth checking before an upgrade.
- **`runtime_handlers`.** One entry per configured handler, with what it supports: `recursive_read_only_mounts`, `user_namespaces` and `cgroup_namespaces`. An empty name stands for the default handler.
- **`features`.** Abilities of the runtime as a whole: `supplemental_groups_policy`, `user_namespaces_host_network`, `mount_options`, `cgroup_mount_mode`, `seccomp_profile_oci`, `pod_network_isolated` and `container_ulimits`.

The kubelet copies handlers and features into the Node object, as `status.runtimeHandlers` and `status.features`. So the API shows which nodes can run a pod with a user namespace.

containerd v2.4.4 finds out what a handler supports by asking it: it runs the shim with `-info`, which asks `runc features`. It reports two runtime-wide features, `supplemental_groups_policy` and `user_namespaces_host_network`.

### Exec, attach and port-forward: only a URL

These three calls do not carry data. The runtime answers with a URL, and the client connects there.

```mermaid
sequenceDiagram
  participant A as "API server"
  participant K as kubelet
  participant R as "containerd"
  participant S as "shim and runc"
  A->>K: "exec request (upgraded connection)"
  K->>R: "CRI Exec(container, command)"
  R-->>K: "URL on 127.0.0.1 with a random token"
  K->>R: "connects to the URL, proxies both sides"
  R->>S: "exec in the container"
  S-->>A: "stdin, stdout, stderr through all hops"
```

containerd runs this **streaming server** inside the daemon, by default on `127.0.0.1` with a random port. The project blog explains the choice (2024): native gRPC streams were considered, but each runtime should be free to implement the data path in its own way. `ExecSync` is different. It runs a command and returns the output in one answer. The kubelet uses it for `exec` probes and hooks.

One consequence: a `kubectl exec` session passes through containerd. If containerd restarts, the session ends, although the container does not notice.

### What changed recently

| Change | State in v1.38 |
|---|---|
| **List streaming**: `Stream...` variants of every list call (KEP-5825) | Beta, on by default since 1.38 (`CRIListStreaming`) |
| Cgroup driver detection with `RuntimeConfig` (KEP-4033) | Stable since 1.34, cannot be turned off (`KubeletCgroupDriverFromCRI`) |
| Image volumes: a mount whose source is an image (KEP-4639) | Stable since 1.36 (`ImageVolume`) |
| `stop_signal` set from the pod | Beta, on by default since 1.38 (`ContainerStopSignals`) |
| Pod events pushed by the runtime, `GetContainerEvents` | Still alpha, off (`EventedPLEG`) |
| Statistics from the CRI instead of cAdvisor (KEP-2371) | Beta, off (`PodAndContainerStatsFromCRI`) |
| `CheckpointContainer` (KEP-2008) | Beta, on (`ContainerCheckpoint`) |
| `CheckpointPod` and `RestorePod` (KEP-5823) | Defined in the CRI. The kubelet in v1.38.0 only has client wrappers for them that nothing calls, and the feature gate that the KEP names is not in the release |
| Seccomp profiles from a registry (KEP-6061), isolated pods (KEP-6313), cgroup namespace choice (KEP-5714) | New alpha in 1.38, off. Not supported by containerd v2.4.4 |
| `runtime_handler` in `PullImage` (KEP-4216) | Alpha since 1.29, off (`RuntimeClassInImageCriApi`) |

**Why list streaming.** A gRPC answer is one message, and the kubelet's client accepts at most 16 MiB. A node with very many containers, most of them already finished, can exceed this. The list call then fails every time, and the kubelet can no longer compare the observed state with the desired state. The streaming calls divide the same list over several messages. The kubelet collects all parts and continues only when the list is complete, because it needs one consistent view. So streaming removes the size limit, but it does not save memory. The fourth worked example has the numbers.

## How the kubelet calls the runtime

### Deadlines

The kubelet setting `runtimeRequestTimeout` (default 2 minutes) is the base for all deadlines. The client library in `staging/src/k8s.io/cri-client/pkg` applies it like this:

| Call | Deadline with the default |
|---|---|
| `RunPodSandbox` | 2 x 2 min = **4 min**, because it includes the network setup |
| `CreateContainer`, `StartContainer`, `StopPodSandbox`, all list and status calls | 2 min each |
| `StopContainer` | 2 min plus the grace period |
| `ExecSync` | 2 min plus the command's own timeout. No deadline if that timeout is 0 |
| `PullImage` | **None.** The runtime must notice a stalled download |
| `GetContainerEvents` | None (a long-lived stream) |

A deadline is not only a limit for waiting. gRPC passes the cancellation to the server, and containerd then stops the work and cleans up. On a node with a very slow disk, this leads to a loop: each attempt is cancelled shortly before it would have finished.

### The connection

When the kubelet starts, it connects and calls `Version`. If that fails, the kubelet exits. Later losses are different: the gRPC client reconnects by itself, with a growing wait that starts at 100 ms and ends at about 3 s. Calls fail in the meantime, and the kubelet keeps running.

### Who decides the cgroup driver

Two programs create cgroups: the kubelet for the pod level, and the runtime for the container level. They must use the same method, or **cgroup driver**. With `cgroupfs` a program writes directly to `/sys/fs/cgroup`. With `systemd` it asks systemd to create the cgroup as a unit.

The kubelet calls `RuntimeConfig` once at start (up to three attempts, 2 seconds apart after an error) and **takes the driver that the runtime reports**. Its own `cgroupDriver` setting is then ignored. The setting counts only if the runtime answers `Unimplemented`, which is the case for containerd 1.x. The kubelet then sets the metric `kubelet_cri_losing_support` with the label `version="1.39.0"`: according to the code, this fallback ends with v1.39.

> [!warning] containerd's default can silently undo `cgroupDriver: systemd`
> containerd v2.4.4 reports the driver of its default handler. For `runc` that is the option `SystemdCgroup`, and its built-in default is **false**. With an unchanged containerd configuration, the kubelet therefore uses `cgroupfs`, whatever its own configuration says. On a machine that systemd manages, the documentation recommends the `systemd` driver, because two managers of one cgroup tree can make the node unstable under resource pressure. Set `SystemdCgroup = true` before the node joins. The kubelet logs its choice as `Using cgroup driver setting received from the CRI runtime`. The first part is derived from `internal/cri/config/config_unix.go` and `runtime_config_linux.go` in containerd, and from `cmd/kubelet/app/server.go`.

The documentation also warns against changing the driver on a node that already runs pods. Replace the node instead.

## containerd: the architecture

### A daemon made of plugins

containerd is one process, but inside it is a set of **plugins** that are connected at start. Each has a type and an ID, for example `io.containerd.snapshotter.v1.overlayfs`. The same names appear in the configuration file and in the directory names on disk. Even the CRI is a plugin. If it is switched off (some packages ship with `disabled_plugins = ["cri"]`), containerd works, but the kubelet gets the gRPC error `Unimplemented`.

```mermaid
flowchart TB
  K["kubelet"] --> CRI
  CTR["ctr, nerdctl"] --> API
  subgraph D["containerd daemon"]
    CRI["CRI plugin (internal/cri)"]
    API["native gRPC API"]
    T["transfer service: pulls images"]
    META[("metadata database (bbolt)")]
    CS["content store: blobs by digest"]
    SN["snapshotter: overlayfs"]
    TM["task manager and shim manager"]
    SC["sandbox controllers: podsandbox, shim"]
    EV["event exchange"]
    CRI --> T
    CRI --> SC
    CRI --> TM
    API --> META
    CRI --> META
    META --> CS
    META --> SN
    T --> CS
    T --> SN
    SC --> TM
  end
  TM --> SH["shims"]
  CRI --> CNI["CNI plugins"]
```

| Part | Plugin | What it keeps or does |
|---|---|---|
| CRI | `io.containerd.grpc.v1.cri`, with `io.containerd.cri.v1.runtime` and `io.containerd.cri.v1.images` | Translates CRI calls. Keeps an in-memory index of sandboxes, containers and images, and rebuilds it at start |
| Content store | `io.containerd.content.v1.content` | Image indexes, manifests, configs and **compressed layers**, as files named after their digest |
| Snapshotter | `io.containerd.snapshotter.v1.overlayfs` (default) | The **unpacked** layers and the writable layer of every container |
| Metadata | `io.containerd.metadata.v1.bolt` | One bbolt file (an embedded key-value database) with the records of images, containers, sandboxes, leases and namespaces. It also wraps the content store and the snapshotters |
| Garbage collector | `io.containerd.gc.v1.scheduler` | Deletes content and snapshots that nothing refers to |
| Tasks and shims | `io.containerd.runtime.v2.task`, `io.containerd.shim.v1.manager` | Starts shims, and reconnects to them |
| Transfer | `io.containerd.transfer.v1.local` | Moves images: pull, push, import, export |
| NRI (Node Resource Interface) | `io.containerd.nri.v1.nri` | Lets node-local plugins adjust containers before they start |

In containerd's own words, a **container** is only a record: an ID, a runtime name, a snapshot and an OCI specification. A **task** is the running thing, a set of processes. This split is the key to the three CRI calls below.

### Images on disk: content, snapshots and leases

A pull produces two copies of an image in two forms. The compressed layers go to the content store. Then each layer is unpacked into a **committed snapshot** on top of its parent. A container gets an **active snapshot**, a new writable directory, on top of the last one. The layer model is explained in [[02 - Containers from First Principles]].

By default both copies stay (`discard_unpacked_layers = false`). So an image needs more disk space than either its download size or its unpacked size suggests. The setting saves space, but the blobs must be downloaded again if they are needed later. It also switches the pull to the older code path (see below).

The **overlayfs snapshotter** keeps each snapshot in a numbered directory with `fs` (the files) and `work`. It mounts nothing itself. `Prepare` returns a *description* of a mount, with `lowerdir`, `upperdir` and `workdir`, and the shim executes it. So the filesystem of a container is mounted when its task is created, not earlier.

Clients do not delete content themselves. A **garbage collector** walks from the roots (images, containers, leases) through labels to content and snapshots, and removes what it cannot reach. A **lease** is a temporary root. A pull holds a lease, because its layers belong to no image until the end. The collector is also why disk space returns with a delay after an image was removed.

### Namespaces, in containerd's own sense

containerd has its own **namespaces**: a prefix that separates the records of different clients. They have nothing to do with Kubernetes namespaces or Linux namespaces. The CRI plugin always uses the namespace `k8s.io`. `ctr` uses `default` unless you tell it otherwise. Docker uses `moby`. Content is shared between them by digest, but names are not. The project says clearly that this is an administrative construct and not a security feature: any client can switch.

### The configuration file

The file is `/etc/containerd/config.toml`. It starts with a version number, and the version decides how plugins are named:

| `version` | Needs at least | Notes |
|---|---|---|
| 1 | v1.0 | Short plugin names. A file without a version counts as this one |
| 2 | v1.3 | CRI settings under `io.containerd.grpc.v1.cri` |
| 3 | v2.0 | CRI settings split into `io.containerd.cri.v1.runtime` and `io.containerd.cri.v1.images` |
| 4 | v2.3 | Listener settings (`[grpc]`, `[ttrpc]`, `[debug]`, `[metrics]`) also become plugins |

An older file is converted in memory at every start, and the file itself is not changed. A setting under the wrong name for the declared version is a common reason why "the option has no effect". `containerd config dump` prints what is really in force.

```toml
version = 3

[plugins.'io.containerd.cri.v1.runtime'.containerd]
  default_runtime_name = 'runc'

[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.runc]
  runtime_type = 'io.containerd.runc.v2'
  [plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.runc.options]
    SystemdCgroup = true

[plugins.'io.containerd.cri.v1.images'.pinned_images]
  sandbox = 'registry.k8s.io/pause:3.10.2'

[plugins.'io.containerd.cri.v1.images'.registry]
  config_path = '/etc/containerd/certs.d'
```

| Setting | Default in v2.4.4 | Meaning |
|---|---|---|
| `SystemdCgroup` | `false` | Which cgroup driver runc uses. Also reported to the kubelet, see the warning above |
| `pinned_images.sandbox` | `registry.k8s.io/pause:3.10.2` | The pause image. "Pinned" means that the kubelet does not remove it when it cleans up images |
| `runtimes.<name>` | Only `runc` | One entry per handler. The name is what a RuntimeClass refers to |
| `runtime_type` | `io.containerd.runc.v2` | Selects the **shim** program. The last two parts become `containerd-shim-runc-v2` |
| `options.BinaryName` | Empty, so `runc` from the `PATH` | Selects the **OCI runtime** that this shim executes, for example `crun` |
| `snapshotter` | `overlayfs` | Can also be set for a single handler |
| `registry.config_path` | On Linux `/etc/containerd/certs.d:/etc/docker/certs.d` | Mirrors and certificates, in one `hosts.toml` per registry. Changes there need no restart |
| `image_pull_progress_timeout` | `5m0s` | A pull that receives no data for this long is cancelled |

### Shims: why there is one more process

A **shim** is a small server between containerd and the containers. It exists because somebody has to do the parent's work for a process:

- **Wait for it.** On Linux only the parent can collect the exit status of a process. If containerd were the parent, stopping containerd would lose it.
- **Hold its output.** The other end of stdout and stderr must stay open, or the program receives an error when it writes.
- **Collect orphans.** The shim makes itself a *child subreaper* (a process that inherits orphaned descendants). So when `runc` exits, the container's first process becomes the child of the shim.

containerd talks to a shim over a Unix socket under `/run/containerd/s`, in **ttrpc**, a lighter version of gRPC for programs that must stay small. The main service is the **task API**: `Create`, `Start`, `Kill`, `Exec`, `Wait`, `Update`, `Delete`, `State`, `Pids`, `Stats`, `Shutdown`. This contract is called *runtime v2*, or the *shim v2 API*. gVisor and Kata Containers plug in here: they supply their own shim, and containerd does not need to know what happens behind it.

How a shim starts:

1. containerd creates a **bundle** directory, `/run/containerd/io.containerd.runtime.v2.task/k8s.io/<id>/`, and writes `config.json` to it.
2. It executes the shim program with the argument `start` in that directory.
3. That process looks for the annotation `io.kubernetes.cri.sandbox-id` in `config.json` and derives the socket address from it. If a shim already answers there, it returns that address. If not, it starts a copy of itself as the real server, returns the new address, and exits.
4. containerd stores the address in the bundle, as `bootstrap.json`. This file is what makes reconnecting possible after a restart.

**One shim per pod.** The grouping by sandbox ID means that the pause container and all containers of a pod share one shim. containerd itself does not demand this. The basic model is one shim for each container, and grouping is the shim's own decision. A shared shim saves a process for every extra container. It also fits virtual machines, where one shim must manage the one machine of the pod. The price is a shared fate, which is described further below. For the second and later containers, containerd v2 does not execute the shim program at all. It reads the stored address of the sandbox's shim and connects.

A shim stays in containerd's own service cgroup by default (`ShimCgroup` is empty), so its memory is not part of the pod's limit. It gives itself an OOM score one higher than containerd's. With the unit file that the project ships (`OOMScoreAdjust=-999`), a shim has -998. The kernel then almost always chooses another victim.

### Sandbox controllers

The question "what is a sandbox?" is answered by a **sandbox controller**. There are two:

- **`podsandbox`**, the default for `runc`: a sandbox is a container that runs the **pause** program. Its purpose is to exist: it keeps the shared Linux namespaces alive, and if the pod shares its PID namespace, it is PID 1 and collects zombies.
- **`shim`**: the shim itself implements a sandbox service. This is meant for runtimes that have a natural sandbox, such as a virtual machine, and need no pause container.

The setting is `sandboxer` for each handler. The Sandbox API has been stable since containerd 2.0. Before it, the pause container was a fixed assumption inside the CRI plugin.

### Pulling an image

Since containerd v2.1 the CRI plugin pulls through the **transfer service**, inside the daemon. The older way, the *local pull*, runs the client library's pull code. The order of work is the same:

1. Resolve the reference at the registry to a digest.
2. Ask the configured image verifiers, if there are any ([[09 - Image and Supply Chain Security]] describes them and what to check).
3. Fetch the index, the manifest for this platform, the config and the missing layers. At most 3 downloads run at once, and **all pulls of the daemon share this limit** (derived from `core/transfer/local`). Parallel pulls in the kubelet do not lift it.
4. Unpack the layers into snapshots. By default one at a time.
5. Store three names for the image: its ID, its tag and its digest. The CRI answer contains the **image ID**, which is the digest of the config.

containerd falls back to the local pull by itself, with a warning in its log, if the CRI configuration contains something that the transfer service does not support. The list is: `disable_snapshot_annotations = false`, `discard_unpacked_layers = true`, `registry.mirrors`, `registry.configs`, `registry.auths`, a `max_concurrent_downloads` other than 3, and `image_pull_with_sync_fs = true`. Each of these has another place or no equivalent in the new path. So a copied old configuration can change *how* images are pulled, without any visible sign.

> [!warning] A pull can be refused because of where the registry sends it
> containerd v2.4.4 checks every address that a registry redirects to. By default, a registry that answers on a public address may not redirect to a private one, and an `https` registry may not redirect to `http`. This protects the node's network from malicious registries. It also breaks some honest setups, for example a registry on a public address whose blob storage is internal. The error contains `destination policy:`. containerd's document "Destination Policy" lists the affected setups and the report-only mode.

## The three calls inside containerd

The CRI has three steps to a running container. The following is derived from `internal/cri/server` and `core/runtime/v2` in containerd v2.4.4, for the `runc` handler.

### RunPodSandbox

| Step | What happens | On failure |
|---|---|---|
| 1 | Generate an ID. Reserve the name `<pod>_<namespace>_<uid>_<attempt>`, so that two requests cannot create the same sandbox. Take a lease | The call ends |
| 2 | Find the handler in the configuration | `no runtime for "..." is configured` |
| 3 | Store the sandbox record | |
| 4 | Create a Linux network namespace, kept alive by a mount under `/var/run/netns`. Not for host-network pods | |
| 5 | Call the CNI plugins with `ADD` | `failed to setup network for sandbox` |
| 6 | Make sure that the pause image is present, and pull it if not | `failed to pull image "registry.k8s.io/pause:..."` |
| 7 | The `podsandbox` controller builds the specification of the pause container, creates its snapshot, and writes `hostname`, `hosts`, `resolv.conf` and the shared `/dev/shm` | |
| 8 | Create the task: this starts the **shim** and runs `runc create`. Then start it | `failed to start sandbox` |
| 9 | Tell the NRI plugins. Mark the sandbox as ready, and watch for its exit | |

Two details are useful. The network comes before any process, so a CNI problem means that no container exists yet, not even pause. [[01 - The Network Model and CNI]] covers this step. And an error in a later step undoes the earlier ones in reverse order, including a CNI `DEL`. If the cleanup itself fails, containerd keeps the sandbox as not ready, so that the kubelet's next `StopPodSandbox` can finish the work.

### CreateContainer: only preparation

`CreateContainer` **does not run runc**. It does this:

1. Check that the sandbox is ready. Reserve the container's name.
2. Find the image locally. The kubelet has pulled it before, and this call never pulls.
3. Build the OCI specification from three sources: containerd's defaults, the image config, and the `ContainerConfig`. The Linux namespaces for network, IPC and UTS point to the pause process, as `/proc/<pause pid>/ns/net` and so on.
4. Create the active snapshot, which will hold the container's writes. If the image is present but not unpacked for this snapshotter, unpack it now.
5. Create the named pipes (FIFOs) for the output.
6. Let NRI plugins change the specification. Then store the container record.

The result is a record and some directories. There is no process, no cgroup and no mount.

### StartContainer: two steps in one

`StartContainer` creates the **task** and starts it:

1. Mark the container as starting, so that a parallel request cannot start it again.
2. Open the log file, and connect it to the FIFOs.
3. **`Task.Create`**: write the bundle, connect to the pod's shim, and call `Create`. The shim mounts the root filesystem and executes `runc create`. Now a process exists, but it waits.
4. Register for the exit **before** the start, so that even a program that ends at once is noticed.
5. **`Task.Start`**: the shim executes `runc start`. Your program runs.
6. Save the process ID and the start time.

> [!tip] What this means for error messages
> With containerd, everything that runc can complain about appears in the *start* step: a missing program, a wrong working directory, a bad mount, a memory limit that is too small for start-up. The kubelet therefore shows `RunContainerError`. `CreateContainerError` points to the image, the snapshot or the specification. CRI-O runs the OCI runtime's `create` already in the CRI call `CreateContainer`, so the same mistake shows up one step earlier there. (Derived from the code of both.)

If the start fails, containerd marks the container as exited with exit code **128** and the reason `StartError`.

### Where the log comes from

The program writes to a pipe. The shim copies the pipe to a FIFO. containerd reads the FIFO, adds a timestamp, the stream name and a flag for partial lines, and writes to `/var/log/pods/...`. Lines longer than 16 KiB are split (`max_container_log_line_size`). When the kubelet rotates a log file, it calls `ReopenContainerLog`, so that containerd opens the new one ([[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]]).

## runc: from config.json to a process

### What the bundle contains

The OCI runtime specification defines the input: a directory with a root filesystem and `config.json`. With containerd, the file holds the complete translation of your container:

| Part of `config.json` | Filled from |
|---|---|
| `process.args`, `env`, `cwd` | `command` and `args` of the container, or the image config |
| `process.user`, `capabilities`, `noNewPrivileges`, `apparmorProfile`, `oomScoreAdj` | The security context, and the QoS class |
| `root` | `rootfs` in the bundle, optionally read-only |
| `mounts` | `/proc`, `/dev`, `/sys` and others, plus volumes, `/etc/hosts`, `/etc/resolv.conf` |
| `linux.namespaces` | Joined by path: network, IPC, UTS. New: mount, PID, and cgroup unless privileged |
| `linux.cgroupsPath`, `linux.resources` | The pod's cgroup and the container's limits |
| `linux.seccomp`, `maskedPaths`, `readonlyPaths`, `devices` | The security context and defaults |
| `annotations` | Pod name, container name and sandbox ID, among others |

This is the most precise answer to "what did my YAML really become?". `crictl inspect` shows it.

### runc create

`runc create` starts two generations of helper processes. Derived from `libcontainer/container_linux.go`, `process_linux.go` and `standard_init_linux.go` in v1.6.1:

1. runc reads and checks `config.json`. It creates the state directory `/run/containerd/runc/k8s.io/<id>/` with a FIFO in it, `exec.fifo`.
2. It makes a protected copy of its own program file, and executes that as **`runc init`**. The copy is a lesson from CVE-2019-5736, in which a container overwrote the host's `runc`.
3. **The parent puts the child into the container's cgroup before it lets it continue.** No later process can be outside the limits.
4. The child first runs C code (`nsexec`), because joining Linux namespaces does not work reliably in a program with many threads, and every Go program has them. It joins the existing namespaces with `setns`, creates the new ones, and forks. The fork is needed because a process enters a new PID namespace only through its children.
5. The final `runc init` prepares the root filesystem. During this step the parent writes the resource limits to the cgroup. Then the child calls `pivot_root`, and sets hostname, AppArmor profile, kernel parameters and masked paths.
6. It reports "ready" to the parent. The parent sets the limits for open files and similar, writes `state.json`, and lets the child go on.
7. The child reduces its capabilities, changes to the configured user, and looks for the program. **A missing program is an error here**, at create time. It loads the seccomp filter as late as possible.
8. The child closes its connection to the parent, and blocks while it opens `exec.fifo` for writing. `runc create` exits with success.

The exact order of the security steps, and why it matters for seccomp profiles, is in [[07 - Sandboxing and Runtime Security]].

### runc start

`runc start` opens `exec.fifo` for reading. That unblocks the waiting child. The child writes one byte, closes everything that it should not pass on, and calls `execve`. Your program **replaces** `runc init` in the same process, with the same process ID and in the same cgroup. `runc start` sees the byte, deletes the FIFO and exits.

So the FIFO is the gate between "prepared" and "running". Its presence is also how runc can tell the state *created* from *running*.

### Cgroups and the systemd driver

The value of `cgroupsPath` depends on the driver:

| Driver | `cgroupsPath` | Result on cgroup v2 |
|---|---|---|
| `cgroupfs` | `/kubepods/burstable/pod<uid>/<id>` | runc creates the directory and writes to the files itself |
| `systemd` | `kubepods-burstable-pod<uid>.slice:cri-containerd:<id>` | runc asks systemd over D-Bus (the system's message bus) for a **transient scope** with the name `cri-containerd-<id>.scope`, inside the pod's slice |

With the systemd driver, runc translates limits to unit properties, for example `linux.resources.memory.limit` to `MemoryMax`, CPU shares to `CPUWeight` and the CPU quota to `CPUQuotaPerSecUSec`. Some limits have no systemd property, or need a newer systemd version. So runc also writes the cgroup files afterwards. The scope is created with `Delegate=true`, which tells systemd that somebody else manages what is below.

Which form containerd writes depends only on the parent that the kubelet sent: if it ends in `.slice`, containerd uses the systemd form. If runc is configured differently, two things can happen (derived from `libcontainer/specconv/spec_linux.go`):

- runc expects systemd but gets a path: it fails with `expected cgroupsPath to be of format "slice:prefix:name" for systemd cgroups, got ... instead`. The container does not start.
- runc expects cgroupfs but gets the systemd form: runc reports no error. KEP-4033 describes the results of such a mismatch as failures that are hard to understand, or "inconsistent resource allocation on the node".

The kubelet asks about the default handler only. So the second case is possible when a node has several `runc`-type handlers with different `SystemdCgroup` values. containerd's documentation says that all of them should have the same value.

How the kubelet builds the pod level, and how requests and limits become cgroup values, is in [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]] and [[08 - Resource Requests, Limits and Quality of Service]].

## What survives a restart or a crash

### The table

| Event | Running containers | Exit codes during the outage | Logs | `kubectl exec` sessions | Node condition |
|---|---|---|---|---|---|
| **Kubelet** restarts | Continue | Kept by containerd | Continue | End, because they pass through the kubelet | Not ready for a short time |
| **containerd** restarts | Continue | Kept by the shim, and read after the restart | Pause, then continue. Can block the program, see below | End | Not ready until it is back |
| A **shim** dies | All containers of that pod are killed | Lost. Reported as 255 | End | End | Unchanged. The kubelet replaces the sandbox |
| **pause** dies | Continue at first. Then the kubelet stops them, because the sandbox is not ready | Kept | Continue until then | Continue until then | Unchanged |
| **Node** reboots | All gone | Lost. Reported as 255 with the reason `Unknown` | Files stay on disk | End | Not ready until all is back |

The documentation is more careful about the second row: Kubernetes does not define what a runtime restart does to containers, and says that most runtimes are configured so that containers continue.

### containerd restarts

Three things make it work.

1. **The unit file.** With `KillMode=process`, systemd stops only the daemon, and not the shims in the same cgroup. `Delegate=yes` lets containerd manage its own sub-cgroups. A unit file without `KillMode=process` turns every containerd restart into an outage of the whole node.
2. **State on disk.** Records are in the metadata database. Socket addresses are in `bootstrap.json` in each bundle.
3. **Recovery.** At start, the task manager walks through all bundles and connects to each shim. Then the CRI plugin rebuilds its index. For each container it asks for the real state:

| State that it finds | What containerd does |
|---|---|
| Task running | Connects to the FIFOs again and waits for the exit |
| Task stopped | Takes exit code and time from the shim. Deletes the task |
| Task created, not started | Kills it. The restart had interrupted `StartContainer` |
| No task, but the last known state was running | Exit code 255, reason `Unknown`. This is the case after a reboot, because `/run` is empty then |

Three edge cases:

- **Output can block the program.** While containerd is away, nobody empties the FIFO. The shim keeps both ends open, so the program gets no error. But a pipe has a limited size (64 KiB by default on Linux). When it is full, the shim stops copying, then the program's own pipe fills, and then **the next write to stdout waits**. A program that logs a lot can stand still until containerd is back, and its probes can fail. (Derived from `process/io.go` in the shim.)
- **A shim that does not answer within 5 seconds is treated as dead**, and its containers are killed. On a badly overloaded node, a containerd restart is therefore not free of risk. (Derived from `core/runtime/v2/shim_load.go`.)
- **An OOM kill can lose its name.** The shim retries an event only five times, over about 15 seconds. If the outage is longer, the container shows exit code 137 with the reason `Error`, and not `OOMKilled`. (Derived from `pkg/shim/publisher.go` and `internal/cri/server/restart.go`.)

### A shim dies

A shim can be killed by an administrator, by a bug, or by the kernel in an extreme memory shortage. containerd notices at once, because the socket closes. It does not try to adopt the containers. Nobody could collect their exit codes any more, and their output has no reader. So it runs the shim program with the argument `delete` for each container of the pod. That executes `runc delete --force`, which kills the processes, and unmounts the root filesystem.

From above, it looks as if all containers of one pod had failed at the same moment with exit code 255. The pause container is among them, so the sandbox is not ready. The kubelet creates a new sandbox, and **the pod gets a new IP address** although it is the same Pod object. If containerd is not running when a shim dies, the containers continue without a parent until containerd starts and cleans them up.

### The kubelet restarts

The runtime sees only a closed connection. Containers, sandboxes and shims are not touched. The kubelet lists everything through the CRI and finds its pods by labels that it had set. Calls in progress are cancelled, including image pulls. [[01 - The Kubelet - Architecture and the Sync Loop]] has the details.

### Upgrades follow from this

- A new **containerd** takes over existing pods, but their **shims are the old program** until the pod is replaced.
- A new **runc** is used from the next `runc` call on. A process that already runs is not changed.
- A security fix in the shim or in the way containers are set up reaches a pod only when the pod is created again. Drain the node for such an upgrade ([[10 - Disruptions, Eviction and Graceful Shutdown]]).

## CRI-O in outline

CRI-O is a runtime that does only what the CRI needs. Its version number follows Kubernetes (CRI-O 1.37 for Kubernetes 1.37). It has no general client API, and its project does not provide a command-line tool for users.

| | containerd v2.4.4 | CRI-O v1.37.5 |
|---|---|---|
| Scope | General runtime. Kubernetes is one client | Kubernetes only |
| Socket | `/run/containerd/containerd.sock` | `/var/run/crio/crio.sock` |
| Process per container or pod | One shim per pod | One **`conmon`** per container, or one `conmonrs` per pod (`runtime_type = "pod"`) |
| Who writes the log file | containerd, from the shim's FIFO | `conmon`, directly |
| Default OCI runtime | `runc` | `crun` |
| Default cgroup driver | `cgroupfs` | `systemd` |
| Pause container | Always, with the default controller | Dropped if the pod does not share a PID namespace (`drop_infra_ctr = true`). The Linux namespaces are then held by mounts |
| Images | Content store and snapshotters | The libraries `containers/image` and `containers/storage`, in `/var/lib/containers/storage` |
| Signature rules | External verifier programs | `policy.json` |
| Default capabilities | 14 | 9, without `NET_RAW`, among others |
| VM-based runtimes | A shim v2 for each handler | The same shims, with `runtime_type = "vm"` |

`conmon` does the same work as a shim: it is the parent of the container, holds its output, and records the exit code in a file. Because it writes the log itself, a stopped CRI-O daemon does not block a program that logs.

The different defaults have visible effects. An image that needs raw sockets can work on containerd and fail on CRI-O. A mixed cluster needs explicit security contexts.

## Other snapshotters and lazy pulling

The snapshotter interface is small, so other storage methods can be plugged in. Built into containerd are, among others, `native` (plain copies), `btrfs`, `zfs`, `devmapper` and `blockfile` (block devices, useful for virtual machines) and `erofs` (each layer is one read-only filesystem image instead of many files). External ones run as a separate process and are added as a **proxy plugin**.

**Lazy pulling** starts the container before the image has been downloaded. The motivation comes from a study that the projects cite (Harter et al., FAST 2016): pulling took 76% of the container start time, but on average only 6.4% of the data was needed to begin useful work.

The mechanism uses a gap in the normal pull. Before containerd downloads a layer, it asks the snapshotter to prepare it, and gives it the name of the finished result. A *remote snapshotter* can answer "that exists already". containerd then skips the download. The snapshotter has mounted a filesystem, usually with FUSE (filesystems implemented by a normal process), that fetches parts of the layer when somebody reads them.

A normal layer is one compressed stream, and nobody can read from the middle of it. The projects solve this in different ways:

| Project | Approach | Change to the image |
|---|---|---|
| Stargz Snapshotter | eStargz: a layer format with an index, still readable by every runtime | Convert it. New digests |
| SOCI Snapshotter | A separate index next to the original image | None with index version 1. Version 2, which the project introduced with production use in mind, adds a conversion step |
| Nydus Snapshotter | Its own format RAFS with chunks. It can also read eStargz and, with an index, plain OCI layers | Depends on the mode |

The trade-offs, in my summary:

- The start is faster, but the first read of each file is a network request. A program that reads most of its files at start gains little.
- The registry becomes a **runtime dependency**. With a normal pull, a registry outage affects only new pods. With lazy pulling, it can affect a running container that opens a file for the first time.
- A layer is checked piece by piece, and not once at the beginning. Follow the project's instructions for verification exactly. For example, Stargz Snapshotter since v0.19.0 asks you to point the kubelet's `imageServiceEndpoint` to its own socket for this reason.
- The snapshotter is one more daemon that all containers of the node depend on.

Try the simple measures first: smaller images, a registry close to the nodes, and shared base layers.

## Handlers and sandboxed runtimes

A **runtime handler** is a name for one runtime configuration. A RuntimeClass object connects a name in the API with it:

1. The pod sets `runtimeClassName: gvisor`.
2. The kubelet reads the RuntimeClass, and passes its `handler` in `RunPodSandbox`.
3. containerd looks for `runtimes.<handler>` and starts the shim named there.
4. Every container of the pod uses the same handler, because the handler belongs to the sandbox.

The same method can select `crun` or another set of options, and not only a stronger sandbox. gVisor, Kata Containers and the question of when they are worth their cost are covered in [[07 - Sandboxing and Runtime Security]].

## The tools: crictl and ctr

Both connect to the same socket, but they speak different APIs.

| | `crictl` | `ctr` |
|---|---|---|
| Speaks | The CRI, like the kubelet | containerd's native API |
| Works with | Every CRI runtime | containerd only |
| Knows pods | Yes | No. It sees containers and tasks |
| Sees | What the CRI plugin manages | Everything in one containerd namespace. For Kubernetes add `-n k8s.io` |
| Uses the CRI settings, such as registry mirrors | Yes, because the CRI plugin does the work | No. For example, it needs `--hosts-dir` for mirrors |
| Status | Stable. Use the same minor version as Kubernetes | A debug tool. The project calls it unsupported and may change it |

Rule of thumb: use `crictl` to answer "what does the kubelet see?", and `ctr` only when you suspect the layer below. The classic mistake is `ctr images ls` without a namespace, which shows an empty list. The second one is to test a registry mirror with `ctr`, which does not read the CRI configuration.

Set the endpoint in `/etc/crictl.yaml`. The documentation of `crictl` calls guessing the endpoint deprecated:

```text
runtime-endpoint: unix:///run/containerd/containerd.sock
image-endpoint: unix:///run/containerd/containerd.sock
```

> [!warning] Both tools bypass Kubernetes
> Access to the runtime socket is equal to root on the node. `crictl stop` and `crictl rm` act without a grace period from the Pod, without hooks and without an event that explains the change. The kubelet then sees a dead container and creates a new one. Use the reading commands for diagnosis, and change things through the API.

## Dockershim: a short history

- **Before the CRI.** The first versions of Kubernetes supported one runtime, Docker Engine, with code inside the kubelet.
- **Kubernetes 1.5 (December 2016).** The CRI appeared as an alpha API. Docker Engine did not implement it, so the kubelet got an adapter, **dockershim**, that translated CRI calls to the Docker API.
- **Kubernetes 1.20 (December 2020).** Dockershim was declared deprecated. KEP-2221 gives the reasons: Docker should be a runtime like any other, the adapter was tied to the kubelet's own code and releases, some integrations worked only for Docker, and a built-in solution gave nobody a reason to move.
- **Kubernetes 1.24 (2022).** Dockershim was removed.

Docker Engine itself uses containerd. So the old chain was kubelet, dockershim, Docker Engine, containerd, shim, runc. The new chain leaves out the two in the middle.

What did not change: **images built with `docker build` run on every CRI runtime**, because they follow the OCI image specification. What did change: tools that used `/var/run/docker.sock` on the node stopped working, and `docker ps` no longer shows the pods. If you still need Docker Engine as the runtime, the separate project `cri-dockerd` provides the adapter.

## Worked examples

> [!info] These examples are illustrative
> They are derived from the source code of Kubernetes v1.38.0, containerd v2.4.4 and runc v1.6.1, and from the cited documents. Nothing was run on a cluster. IDs, times and sizes are examples.

### Example 1: one container start, hop by hop

The pod `web` in the namespace `shop` has a ready sandbox `S` with the pause process 4100. Its image has been pulled. The kubelet now starts the container `web`. The node uses the systemd driver.

| # | Component | Function or RPC | What happens |
|---|---|---|---|
| 1 | Kubelet | `startContainer` in `kuberuntime_container.go` | Builds the `ContainerConfig`: image ID, command, mounts, limits, `log_path: web/0.log` |
| 2 | Kubelet, CRI client | `remoteRuntimeService.CreateContainer` | gRPC `runtime.v1.RuntimeService/CreateContainer` with a deadline of 2 minutes |
| 3 | containerd, CRI plugin | `criService.CreateContainer` | Sandbox `S` is ready. Reserves a name, generates the ID `C`, finds the image |
| 4 | containerd, CRI plugin | `createContainer`, `buildLinuxSpec` | Builds the specification. Network, IPC and UTS point to `/proc/4100/ns/...`. `cgroupsPath` is `kubepods-burstable-pod<uid>.slice:cri-containerd:C` |
| 5 | containerd, snapshotter | `Prepare` | New snapshot directory for the writable layer. Not mounted yet |
| 6 | containerd, metadata | `NewContainer` | Container record in bbolt. `C` goes back to the kubelet. **State: created. No process** |
| 7 | Kubelet | `recordContainerEvent` | Event `Created`, "Container created" |
| 8 | Kubelet, CRI client | `remoteRuntimeService.StartContainer` | gRPC `StartContainer(C)`, new deadline of 2 minutes |
| 9 | containerd, CRI plugin | `criService.StartContainer` | Opens `/var/log/pods/shop_web_<uid>/web/0.log`, connects it to the FIFOs |
| 10 | containerd, tasks | `TaskManager.Create`, `NewBundle` | Writes `config.json` to the bundle of `C` |
| 11 | containerd, shims | `ShimManager.Start` | Reads the address of the shim of `S`, and connects. No new shim |
| 12 | Shim | ttrpc `Task.Create`, `runc.NewContainer` | Mounts the overlay on `rootfs`. Creates pipes for the output |
| 13 | runc | `runc create`, `Container.start` | Starts `runc init`. `manager.Apply` asks systemd for the scope `cri-containerd-C.scope` with this process in it |
| 14 | runc init | `nsexec`, `linuxStandardInit.Init` | Joins and creates Linux namespaces, `pivot_root`, privileges, seccomp. Blocks on `exec.fifo` |
| 15 | runc | | `runc create` exits. `runc init` is now a child of the shim |
| 16 | containerd, CRI plugin | `task.Wait` | Registers for the exit |
| 17 | Shim | ttrpc `Task.Start`, then `runc start` | Reads from `exec.fifo` |
| 18 | runc init | `linux.Exec` | `execve`: the process **is** now `/bin/web` |
| 19 | containerd, CRI plugin | `startContainerExitMonitor` | Saves process ID and start time. Answers the kubelet. **State: running** |
| 20 | Kubelet | `recordContainerEvent` | Event `Started`, "Container started". Then the `postStart` hook and the probes |

Count the processes. Between step 12 and step 18, `runc` was executed twice, and both have ended. What stays is the shim (which was there before) and `/bin/web`.

Now change one thing: the command is `/bin/wbe`, a typing error. Steps 1 to 13 are the same. In step 14 `runc init` looks for the program, does not find it, and reports this through its pipe. `runc create` fails, the shim passes the error on, and each layer adds its own prefix. From the code, the event message has this form:

```text
Error: failed to create containerd task: failed to create shim task: OCI runtime create failed: runc create failed: unable to start container process: error during container init: exec: "/bin/wbe": ...
```

Read such a chain **from the right**. The last part is the cause, and the other parts tell you which layers it passed.

### Example 2: containerd is upgraded while pods run

A node runs 30 pods with 45 containers. An administrator replaces the containerd package.

1. systemd stops the daemon. `KillMode=process` protects the 30 shims. Processes on the node: 30 shims, 30 pause processes and 45 application processes, all still there.
2. The kubelet's calls fail. The node becomes not ready. `exec` probes fail, while HTTP probes do not need the runtime.
3. A container `job-7` finishes with exit code 3. Its shim collects the code, and keeps it.
4. A container `chatty` writes 20 KiB of logs per second. Its pipe and the FIFO hold 64 KiB each. After (64 + 64) / 20 = 6.4 seconds, the next write waits.
5. The new daemon starts. It finds 75 bundles (30 + 45) and connects to the shims. `job-7` is found as stopped: exit code 3 and the correct time are saved. `chatty` continues to write.
6. The kubelet connects again, within a few seconds, because its reconnect wait is limited to about 3 seconds. The next list shows `job-7` as exited, and the kubelet acts on its restart policy.

The outage was invisible for most containers. If it had lasted 5 minutes, `chatty` would have stood still for almost 5 minutes, and might have been restarted by its liveness probe.

### Example 3: the time budget of a slow start

A node with an overloaded disk needs 100 s for the network plugin, 90 s to pull the pause image, and 40 s to create the sandbox task.

- `RunPodSandbox` has 2 x 120 = 240 s. The sum is 100 + 90 + 40 = 230 s. It works, with 10 s to spare.
- The next pod finds the pause image on the node: 100 + 40 = 140 s.
- With `runtimeRequestTimeout: 1m`, the limit is 120 s. Both pods fail. Each failure also undoes the network setup, so the next attempt starts at zero. The node never gets a pod running.

Pre-loading the pause image, and pinning it so that image cleanup keeps it, removes a large and unnecessary part from this budget.

### Example 4: when does a container list become too large?

The client accepts 16 MiB = 16,777,216 bytes per message. KEP-5825 estimates 1.5 KB for one container in the list.

- Without streaming: 16,777,216 / 1,500 = 11,184 containers, running and finished together.
- With streaming, containerd sends 5,000 entries per message: 5,000 x 1,500 = 7.5 MB. This is below the limit for any number of containers.
- The batch has a fixed count and not a fixed size. It would reach the limit at 16,777,216 / 5,000 = 3,355 bytes per entry. Labels and annotations are part of each entry, so very large annotations could still cause a problem. (My derivation from `internal/cri/util/stream.go`.)

A normal node with 110 pods is far from all of this. The limit concerns nodes with a high turnover of short-lived containers.

## Good practice

- **Set `SystemdCgroup = true` on systemd machines, for every `runc`-type handler, before the node joins.** Documented by Kubernetes and containerd. To test it, look at the kubelet's log line about the driver, and at the path in `/proc/<pid>/cgroup` of a container: it should end in `.scope`.
- **Drain the node before you upgrade the runtime.** Rule of thumb: a restart is designed to be safe, but shims and set-up fixes reach only new pods, and rare interruptions leave broken state. To test it, compare the start time of the shim processes with that of the daemon after an upgrade.
- **Keep the project's unit file settings `KillMode=process` and `Delegate=yes`.** Documented by containerd. Check with `systemctl show containerd -p KillMode -p Delegate`.
- **Choose a supported pair of versions.** Documented: containerd publishes a table of recommended versions for each Kubernetes release, and CRI-O uses the same minor version. containerd 2.4 is a regular release with support until 2027-05-16. containerd 2.3 is a long-term release, supported until 2028-04-30.
- **Install patch releases of containerd and runc quickly.** Rule of thumb: both v2.4.4 and v1.6.1 contain security fixes, and these programs form the boundary between a container and the node. To test your process, measure how many days pass from a release to the last node that runs it.
- **Clear deprecation warnings before an upgrade.** Documented by containerd. The condition `ContainerdHasNoDeprecationWarnings` in `crictl info` lists them.
- **Write the pause image and the registry settings into the node image.** Rule of thumb: every new sandbox needs the pause image, so a registry problem must not stop it. To test it, block the registry on a test node and start a pod whose image is present.
- **Do not give pods access to the runtime socket.** Rule of thumb, and a common finding in security reviews: it is equal to root on the node. Search for `hostPath` volumes with `containerd.sock` or `crio.sock` ([[06 - Pod Security - Security Contexts and Pod Security Standards]]).
- **Prefer `config_path` with `hosts.toml` to the old `registry.mirrors`.** Documented: the old form is deprecated, needs a restart for every change, and changes the pull method.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| The kubelet does not start: `validate CRI v1 runtime API for endpoint ...` | containerd is not running, the socket path is wrong, or the CRI plugin is disabled | Start the runtime, correct `containerRuntimeEndpoint`, remove `cri` from `disabled_plugins` |
| Node `NotReady`, message about the container network | `NetworkReady` is false: no CNI configuration yet | Install or repair the network plugin ([[01 - The Network Model and CNI]]) |
| `FailedCreatePodSandBox`, `failed to setup network for sandbox` | A CNI plugin failed | Read the text after it. It comes from the plugin |
| `FailedCreatePodSandBox`, `no runtime for "gvisor" is configured` | The RuntimeClass handler does not exist on this node | Configure it, or limit the RuntimeClass to the right nodes with `scheduling` |
| No pod starts on one node, the message names `pause` | The pause image cannot be pulled | Set `pinned_images.sandbox` to a reachable registry, or load the image |
| `CreateContainerError`, `failed to reserve container name ... is reserved for` | An earlier `CreateContainer` for the same attempt is still at work, usually because the disk is very slow | Find the reason for the slowness. Restarting containerd only hides it |
| `RunContainerError`, `executable file not found in $PATH` | Wrong command, or a program that is not in the image | Correct the command or the image |
| `RunContainerError`, `container init was OOM-killed (memory limit too low?)` | The memory limit is smaller than runc itself needs for the set-up | Raise the limit |
| `expected cgroupsPath to be of format "slice:prefix:name" for systemd cgroups` | Kubelet and handler use different cgroup drivers | Use the same `SystemdCgroup` value for all handlers. Replace the node |
| Resource figures of some containers do not fit their pod | The opposite mismatch: a handler with a different driver | Compare `/proc/<pid>/cgroup` with the pod's cgroup. Then as above |
| All containers of one pod end together with exit code 255, and the pod gets a new IP | The shim died | Look in the kernel log for an OOM kill, and in the containerd log for `shim disconnected` |
| Exit code 255, reason `Unknown`, for all containers of a node | The node was rebooted, or the state directory `/run/containerd` was deleted | Find the reason for the reboot |
| Containers die whenever containerd restarts | The unit file has no `KillMode=process` | Use the project's unit file |
| A program hangs during a runtime outage and continues after it | Its output pipe was full | Shorten the outage. Log less, or do not block on writing logs |
| Pull fails with `destination policy:` | The registry redirects to an address class or scheme that is not allowed | Correct the registry's URLs. See containerd's "Destination Policy" document |
| `kubectl exec` ends when containerd restarts | The session passes through the daemon | Expected. Connect again |
| The disk is full, although few images are present | Compressed and unpacked layers, writable layers and logs all count | `crictl imagefsinfo`, then [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]] |

## Debugging

### Find the layer first

Take the last common point that still works, and go one layer down.

```mermaid
flowchart TD
  A{"Does crictl info answer?"} -- "no" --> A1["Runtime down, or CRI plugin off: journalctl -u containerd"]
  A -- "yes" --> B{"RuntimeReady and NetworkReady true?"}
  B -- "no" --> B1["Read the condition's message. Usually CNI"]
  B -- "yes" --> C{"Is the sandbox in crictl pods?"}
  C -- "no" --> C1["RunPodSandbox fails: CNI, pause image, handler"]
  C -- "yes" --> D{"Is the container in crictl ps -a?"}
  D -- "no" --> D1["Image pull or CreateContainer: image, snapshot, specification"]
  D -- "Created or Exited" --> E["StartContainer or the program: read the runc part of the message, then the log"]
  D -- "Running" --> F["Not a runtime problem: probes, application, network"]
```

### Commands on the node

These commands only read. They are examples and need root on the node.

```bash
# What the kubelet sees
crictl info
crictl pods --name web
crictl ps -a --pod <sandbox-id>
crictl inspect <container-id>
crictl inspectp <sandbox-id>
crictl images
crictl imagefsinfo
crictl runtime-config

# One layer deeper: containerd's own objects
ctr -n k8s.io containers ls
ctr -n k8s.io tasks ls
ctr plugins ls
containerd config dump

# The processes and their cgroups
ps -eo pid,ppid,lstart,args --forest
systemd-cgls /kubepods.slice
journalctl -u containerd --since "15 min ago"
```

What to look for:

- `crictl info`: the conditions, the configuration in force, and the loaded CNI configuration.
- `crictl inspect`: the exit code and reason, the log path, the process ID, and the complete OCI specification under `runtimeSpec`. Compare it with what you expected from the YAML.
- `crictl runtime-config`: the cgroup driver that the kubelet receives.
- `ctr -n k8s.io tasks ls`: a task without a matching line in `crictl ps` (or the reverse) points to broken state between the layers.
- `ps`: every `containerd-shim-runc-v2` process carries `-namespace k8s.io -id <sandbox-id>`. Its children are the pod's processes. The start time shows whether a shim is older than the current containerd.

### Where things are on disk

| Path | Content |
|---|---|
| `/etc/containerd/config.toml`, `/etc/containerd/certs.d/` | Configuration, registries |
| `/var/lib/containerd/io.containerd.content.v1.content/blobs/` | Compressed layers, manifests, configs |
| `/var/lib/containerd/io.containerd.snapshotter.v1.overlayfs/snapshots/` | Unpacked and writable layers |
| `/var/lib/containerd/io.containerd.metadata.v1.bolt/meta.db` | Metadata |
| `/run/containerd/io.containerd.runtime.v2.task/k8s.io/<id>/` | Bundle: `config.json`, `rootfs`, `bootstrap.json`, `log.json` |
| `/run/containerd/runc/k8s.io/<id>/` | runc's own state |
| `/var/log/pods/`, `/var/log/containers/` | Logs, and links to them |

The upper group survives a reboot. The files under `/run` do not. Never delete anything here by hand: containerd's documentation says that these layouts may change, and a missing file leads to state that nobody can repair.

### Metrics

The kubelet measures every CRI call from its side: `kubelet_runtime_operations_duration_seconds` and `kubelet_runtime_operations_errors_total`, with the label `operation_type` (for example `run_podsandbox`, `create_container`, `start_container`). `kubelet_cri_losing_support` marks nodes whose runtime is too old. containerd has its own metrics with the prefix `containerd_cri_`, among them the time for the network part of a sandbox (`sandbox_create_network`), for the runtime part (`sandbox_runtime_create`), and for `container_create` and `container_start`. Its metrics endpoint is off until you give it an address. If the kubelet sees a slow call and containerd does not, the time is lost between them, for example because the node has no CPU to spare.

### Where the docs and the code differ

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| Cgroup driver detection | "Configuring each kubelet in your cluster using kubeadm" says that the kubelet cannot detect the runtime's driver automatically. "Container Runtimes" and the feature gate page say that it does. | It does. `KubeletCgroupDriverFromCRI` is stable and locked on since 1.34 (`cmd/kubelet/app/server.go`, `getCgroupDriverFromCRI`). | Configure the driver in the runtime. The kubelet's setting is ignored when the runtime supports the call. |
| End of the fallback for old runtimes | "Container Runtimes" says "in a future release". | The metric label that the kubelet sets names 1.39.0 (same file). | Upgrade containerd 1.x nodes before you move to v1.39. |
| `runtimeRequestTimeout` | The kubelet reference says that it applies to all requests except long-running ones: pull, logs, exec and attach. | Only `PullImage` and the event stream have no deadline. The CRI calls `Exec` and `Attach` have it, but they only return a URL. `RunPodSandbox` gets twice the value. `StopContainer` and `ExecSync` get it on top of their own timeout (`staging/src/k8s.io/cri-client/pkg/remote_runtime.go`). | The effect for users is as documented. For slow sandboxes, calculate with twice the value. |
| Entries per message in list streaming | KEP-5825 says that results are streamed one item at a time. | The CRI definition says "lists of at least one item", and containerd sends up to 5,000 (`internal/cri/util/stream.go`). | No effect, unless entries are very large. |
| Newest containerd configuration version | containerd's "CRI Plugin Config Guide" and "containerd Plugins" describe version 3 as the newest. | Version 4 exists since containerd v2.3 (`version/version.go`, and also `RELEASES.md`). | Version 3 works everywhere in 2.x. Use 4 only when no older node reads the file. |

## Checklist

- [ ] I can name the processes between the kubelet and my application, and say which of them stay.
- [ ] I know which CRI call creates the network, which one creates the process, and which one only prepares.
- [ ] All my nodes report the cgroup driver that I expect, and all `runc`-type handlers have the same value.
- [ ] The runtime's unit file keeps shims alive, and I have checked it.
- [ ] The pause image is present on every node, or comes from a registry that I control.
- [ ] My runtime versions are supported, and I follow their security releases.
- [ ] Runtime upgrades include a drain, or I know which pods still run on old shims.
- [ ] No workload mounts the runtime socket without a very good reason.
- [ ] I read runtime errors from the right, and I can tell which layer produced them.

## Try it yourself

These need a throwaway cluster that you can afford to break, and root on one of its nodes.

1. **Follow the ancestry.** Goal: see who is whose parent. Start a pod with two containers, and find the shim, the pause process and both programs in the process list. Observe the parent IDs, and which Linux namespaces the processes share under `/proc/<pid>/ns/`.
2. **Take the daemon away.** Goal: see what survives. Run one quiet container, one that logs a lot, and one that ends by itself after a minute. Stop containerd for two minutes and start it again. Observe the processes during the outage, and exit codes, logs and restart counts after it.
3. **Compare YAML with `config.json`.** Goal: connect API fields with kernel settings. Set a memory limit, a non-root user, a dropped capability and a read-only root filesystem on a pod. Find each of them in the specification of the container on the node, and then in `/proc` and the cgroup files.
4. **Remove a shim.** Goal: see the shared fate of a pod. Kill the shim of a pod with two containers. Observe exit codes, the sandbox list, the pod's IP address and the events.

## Sources

**Kubernetes documentation (kubernetes.io, repository state of 2026-12-27)**
- Container Runtimes: `/docs/setup/production-environment/container-runtimes/`
- Container Runtime Interface (CRI): `/docs/concepts/containers/cri/`
- What Happens After A Node Restart: `/docs/reference/node/what-happens-on-restart/`
- Runtime Class: `/docs/concepts/containers/runtime-class/`
- About cgroup v2: `/docs/concepts/architecture/cgroups/`
- Debugging Kubernetes nodes with crictl: `/docs/tasks/debug/debug-cluster/crictl/`
- Migrating from dockershim, and Check whether dockershim removal affects you: `/docs/tasks/administer-cluster/migrating-from-dockershim/`
- Configuring each kubelet in your cluster using kubeadm: `/docs/setup/production-environment/tools/kubeadm/kubelet-integration/`
- Kubelet Configuration (v1beta1): `/docs/reference/config-api/kubelet-config.v1beta1/`
- Feature gate `KubeletCgroupDriverFromCRI`: `/docs/reference/command-line-tools-reference/feature-gates/`
- Blog, for history: Introducing Container Runtime Interface (2016-12-19), Updated: Dockershim Removal FAQ (2022-02-17), Dockershim: The Historical Context (2022-05-03), Container Runtime Interface streaming explained (2024-05-01)

**Kubernetes enhancement proposals**
- KEP-2040 Kubelet CRI support, KEP-2221 Removing dockershim from kubelet, KEP-4033 Discover cgroup driver from CRI, KEP-5825 CRI List Streaming, KEP-585 Runtime Class, KEP-5823 Pod-level Checkpoint/Restore

**Kubernetes source, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0**
- `staging/src/k8s.io/cri-api/pkg/apis/runtime/v1/api.proto`
- `staging/src/k8s.io/cri-client/pkg/remote_runtime.go`, `remote_image.go`, `utils.go`
- `pkg/kubelet/kubelet.go` (`PreInitRuntimeService`), `pkg/kubelet/server/server.go`, `cmd/kubelet/app/server.go` (`getCgroupDriverFromCRI`)
- `pkg/kubelet/kuberuntime/kuberuntime_container.go`, `kuberuntime_sandbox.go`
- `pkg/kubelet/apis/config/v1beta1/defaults.go`, `pkg/kubelet/metrics/metrics.go`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)

**containerd, the GitHub repository `containerd/containerd` at tag v2.4.4**
- Documents: `RELEASES.md`, `containerd.service`, `docs/cri/architecture.md`, `docs/cri/config.md`, `docs/runtime-v2.md`, `docs/sandbox-api.md`, `docs/content-flow.md`, `docs/garbage-collection.md`, `docs/namespaces.md`, `docs/ops.md`, `docs/transfer.md`, `docs/destination-policy.md`, `docs/hosts.md`, `docs/PLUGINS.md`, `docs/NRI.md`, `docs/man/containerd-config.toml.5.md`, `docs/snapshotters/`
- CRI plugin: `internal/cri/server/sandbox_run.go`, `podsandbox/sandbox_run.go`, `container_create.go`, `container_start.go`, `container_stop.go`, `restart.go`, `events.go`, `status.go`, `runtime_config_linux.go`, `images/image_pull.go`, and `internal/cri/config/`
- Tasks and shims: `core/runtime/v2/task_manager.go`, `shim_manager.go`, `shim_load.go`, `shim.go`, `binary.go`, `bundle.go`, `cmd/containerd-shim-runc-v2/`, `pkg/shim/`
- Images: `core/transfer/local/`, `core/unpack/unpacker.go`, `plugins/snapshots/overlay/overlay.go`

**Other projects**
- The GitHub repository `opencontainers/runc` at tag v1.6.1: `libcontainer/container_linux.go`, `process_linux.go`, `standard_init_linux.go`, `specconv/spec_linux.go`, `nsenter/README.md`, `docs/systemd.md`, `CHANGELOG.md`
- The GitHub repository `opencontainers/runtime-spec` at tag v1.3.0
- The GitHub repository `cri-o/cri-o` at tag v1.37.5: `README.md`, `docs/crio.conf.5.md`, `internal/oci/runtime_oci.go`, `server/container_create.go`
- The GitHub repositories `containers/conmon` at tag v2.2.1 and `containers/conmon-rs` at tag v1.2.3: `README.md`, `docs/cri-o.md`
- The GitHub repository `kubernetes-sigs/cri-tools` at tag v1.38.0: `README.md`, `docs/crictl.md`
- The `README.md` files of the GitHub repositories `containerd/stargz-snapshotter` at tag v0.19.1, `awslabs/soci-snapshotter` at tag v0.16.1 and `containerd/nydus-snapshotter` at tag v0.16.2
- Linux man-pages 6.21: `pipe(7)`

## Self-check questions

1. Why does the CRI have calls for sandboxes and containers, and not one call "run this pod"?
2. With containerd, your container's command does not exist in the image. Which CRI call fails, and why not the one before it?
3. containerd is stopped for one minute. A container exits with code 7 in that time. What does the Pod's status show later, and who remembered the code?
4. You set `cgroupDriver: systemd` in the kubelet's configuration, but the pods use `cgroupfs`. What is the likely reason?
5. Why does killing a shim give the pod a new IP address, while a crash of the application does not?
6. What is the purpose of `exec.fifo` in runc?
7. You upgraded containerd because of a security fix in the shim. The daemon has been restarted. Are the running pods protected?
8. `ctr images ls` shows nothing on a node with 40 running pods. What is wrong?

> [!success]- Answers
> 1. So that the pod logic (order, restarts, backoff, hooks) exists once, in the kubelet, and new pod features do not need changes in every runtime. The runtime carries out small commands and has no opinion about the desired state.
> 2. `StartContainer`. `CreateContainer` in containerd only prepares a snapshot, a specification and a record. The OCI runtime's `create` step, in which runc looks for the program, runs inside `StartContainer`.
> 3. Exit code 7 with the correct time. The shim is the parent of the process and collected the code. containerd read it from the shim when it recovered.
> 4. The kubelet takes the driver from the runtime (`RuntimeConfig`) and ignores its own setting. containerd's option `SystemdCgroup` is false by default.
> 5. When the shim dies, containerd kills all containers that it managed, including pause. The sandbox is gone, so the kubelet creates a new one, and CNI assigns an address again. After an application crash the sandbox still exists, and only a new container is created in it.
> 6. It separates "created" from "running". `runc init` finishes all preparation and then blocks on the FIFO. `runc start` opens the other end, and the process executes the program.
> 7. Not yet. Existing pods keep their old shim process until they are replaced. Drain the node, or re-create the pods.
> 8. Nothing is wrong with the node. `ctr` uses the containerd namespace `default`, and Kubernetes uses `k8s.io`. Add `-n k8s.io`, or use `crictl images`.

**Next:** [[05 - Node Lifecycle, Heartbeats and Failure Handling]]
