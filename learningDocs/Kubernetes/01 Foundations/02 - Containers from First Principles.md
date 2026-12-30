#kubernetes #fundamentals

# Containers from First Principles

> [!abstract] What you will learn
> - Why a container is a normal Linux process with restrictions, and what each restriction is
> - What the eight kinds of namespace hide, and which things no namespace hides
> - How cgroup v2 limits CPU, memory and process counts, and why those limits behave so differently
> - How capabilities, seccomp and `no_new_privs` reduce what a root process can do
> - How an overlay filesystem turns read-only image layers into a writable root filesystem
> - What an image really is: an index, a manifest, a config and layers, all tied together by digests
> - What happens between "pull this image" and "the process is running", step by step
> - Why a container is not a virtual machine, and what follows from sharing one kernel

## Summary

A container is one or more ordinary Linux processes that the kernel treats specially. There is no "container" object inside the kernel. A program called a container runtime starts a process and combines several independent kernel features around it. Each feature answers a different question.

| Question | Kernel feature | Example |
|---|---|---|
| What can the process see? | Namespaces | It sees its own process list and its own network interfaces |
| How much can it use? | Control groups (cgroups) | At most 512 MiB of memory |
| What is it allowed to do? | Capabilities, seccomp, Linux security modules | It cannot load a kernel module |
| Which files does it have? | A mount namespace, usually over an overlay filesystem | It sees the files of its image as `/` |

The files come from an **image**: a set of compressed archives plus some JSON, stored in a **registry** and identified by cryptographic hashes. Three specifications from the Open Container Initiative (OCI, the industry group that standardises container formats) make the pieces interchangeable. The image specification says what an image looks like. The distribution specification says how to move it over HTTP. The runtime specification says how to start a process from an unpacked image.

Kubernetes creates no containers itself. It asks a container runtime on each node to do so. Every limit, security setting and image reference that you write in a Kubernetes manifest ends up as one of the mechanisms in this file. That is why it is worth learning them first, without Kubernetes in the way.

> [!info] Versions used in this file
> OCI image specification v1.1.1, distribution specification v1.1.1 and runtime specification v1.3.0; runc v1.6.1; containerd v2.4.4; Linux man-pages 6.21; kernel documentation from Linux v7.4. Kubernetes statements are for v1.38. This file describes Linux containers only. Windows containers use different kernel mechanisms.

## A container is a process

Start a web server in a container, then list processes on the host. The web server is there, with a normal process ID. The host kernel schedules it next to every other process, and it makes its system calls directly to the host kernel. (A system call is a request from a program to the kernel, such as "open this file".) Nothing is emulated.

This has three direct consequences:

- **Starting is quick.** No operating system boots. The runtime prepares some kernel state and executes a program.
- **The container lives as long as its main process.** The runtime specification defines the `stopped` state as "the container process has exited".
- **The host can see in.** A sufficiently privileged user on the host can inspect, signal or trace the process like any other.

Why build it from separate features and not as one kernel object? The features were added to Linux over many years, for different purposes, and each is useful alone. The benefit is flexibility: a runtime can share one thing and isolate another. Kubernetes depends on this. The containers of one pod share a network namespace but have separate root filesystems (see [[01 - Pods]]). The cost is that "a container" has no single meaning. Its isolation is exactly the set of features that were switched on, and leaving one out leaves a gap.

## Namespaces: what a process can see

A **namespace** wraps a global system resource so that the processes inside it appear to have their own private copy. Processes in the same namespace see each other's changes. Processes outside do not. Every process always belongs to exactly one namespace of each kind. On a host with no containers, all processes normally share the initial set.

A Kubernetes namespace is something else: a scope for object names ([[07 - Namespaces, Labels, Annotations and Selectors]]). In this file, "namespace" always means the Linux kind.

Linux has eight kinds:

| Namespace | What it isolates | What it gives a container |
|---|---|---|
| Mount | The list of mounts | Its own `/`, made from its image |
| PID (process ID) | Process IDs | Its main process is PID 1, and it cannot see host processes |
| Network | Interfaces, addresses, routing tables, firewall rules, port numbers | Its own IP address, and port 8080 even if the host uses 8080 |
| UTS (Unix Time-Sharing, a historical name) | Hostname and NIS domain name (NIS is an old directory service) | Its own hostname |
| IPC (inter-process communication) | System V IPC objects and POSIX message queues | No accidental sharing of these objects with other containers |
| User | User IDs, group IDs, capabilities, keys | Root inside can be an ordinary user outside |
| Cgroup | The view of the cgroup tree | It sees its own cgroup as the root of the tree |
| Time | The monotonic and boot-time clocks | Clock continuity after a move between hosts. Rarely used |

### How namespaces are created and joined

Three system calls do the work. `clone` starts a new process in new namespaces. `unshare` moves the caller out of a shared namespace into a new one. `setns` joins a namespace that already exists. `setns` is how "run a command inside a running container" works: the runtime starts a new process and places it in the container's existing namespaces. It is also how several containers can share one network namespace.

The kernel shows membership under `/proc/<pid>/ns/`. Each entry is a symbolic link whose text contains the namespace type and an inode number, such as `net:[4026531969]`. If two processes show the same number for `net`, they are in the same network namespace.

A namespace normally disappears when its last process exits. An open file descriptor or a bind mount of the `/proc/<pid>/ns/` entry keeps it alive without any process. (A bind mount makes an existing file or directory appear at a second path.)

### Mount namespace

A new mount namespace starts as a copy of its parent's mount list, not as an empty one. The runtime must therefore replace what the process sees as `/`. runc, the most common low-level runtime, does this with `pivot_root`: it makes the container's root filesystem the new `/`, then unmounts the old root. After that, no path leads to the host's files unless someone mounted them in on purpose.

Mounts can also propagate between namespaces. Each mount has a propagation type such as private (no propagation) or shared (events travel both ways). By default runc marks the container's mounts as recipients only, so mounts made in the container do not appear on the host. The Kubernetes setting for this is covered in [[01 - Volumes and Ephemeral Storage]].

### PID namespace and the duties of PID 1

The first process in a PID namespace gets PID 1. A process inside sees only its own namespace and any nested below it. The host sees everything, so each container process has two process IDs: one inside and one on the host.

PID 1 is special to the kernel in three ways, and each one surprises application developers:

1. **If PID 1 exits, the kernel kills every other process in the namespace with `SIGKILL`.** A helper process cannot outlive the main process.
2. **PID 1 is protected from signals it has no handler for.** A normal process dies on `SIGTERM` by default. PID 1 does not: if the program installed no `SIGTERM` handler, the signal has no effect. From the host, only `SIGKILL` and `SIGSTOP` are delivered regardless.
3. **PID 1 adopts orphans.** When a process dies and leaves children, they normally become children of PID 1. It must collect their exit status, or they stay as zombies (dead processes that still occupy a process table entry).

The second rule is a common reason for a container that "takes 30 seconds to stop": it ignored the polite signal and was killed at the end of the grace period. See [[02 - Pod Lifecycle, Probes and Termination]] for the sequence and [[11 - Designing Applications for Kubernetes]] for what to do in the application.

### Network namespace

A new network namespace has no connection to the outside. Something must connect it, usually with a **veth pair**: two virtual interfaces that behave like the ends of one cable, one end inside the namespace and one outside. In Kubernetes a CNI plugin (Container Network Interface, the plugin contract for pod networking) does this. See [[01 - The Network Model and CNI]] for the Kubernetes side and [[44 - Container and Cloud Networking]] for the packet level.

### User namespace

A user namespace maps a range of user IDs inside to a different range outside. A process can have user ID 0 (root) inside and an unprivileged ID on the host. Its capabilities then count only for resources that belong to its own user namespace. Actions that affect the whole machine, such as loading a kernel module or setting the calendar clock, still need privilege in the initial user namespace.

This is the strongest of the namespaces for security, because it changes what an escape is worth. It is also the one that is often not used. In Kubernetes, user namespaces are stable since v1.36 and always available in v1.38, but each pod must opt in with `hostUsers: false`. If you do not set it, **root in the container is root on the node**, restrained only by the other mechanisms. The documentation says you need at least Linux 6.3 in practice, because the filesystems involved must support ID-mapped mounts (mounts that translate file ownership). Another documentation page, "Linux Kernel Version Requirements", says 6.5 or later, so treat 6.5 as the safe minimum. Details are in [[06 - Pod Security - Security Contexts and Pod Security Standards]].

### What no namespace hides

Some things are shared by every container on the host:

- **The kernel itself**: its version, its loaded modules and its bugs.
- **The calendar clock.** Time namespaces do not cover `CLOCK_REALTIME`. One host has one date and time.
- **Many machine-wide values under `/proc` and `/sys`.** A program that asks how much memory the machine has can get the host's total, not its own limit. The Kubernetes documentation warns about this for language runtimes that cannot read cgroup v2 limits: they size their heap for the whole host and are then killed.
- **Some kernel parameters.** Only certain `sysctl` settings (kernel parameters changed at run time) are separate per namespace. The rest are global.

## Control groups: how much a process can use

Namespaces do not limit consumption. A process in perfect isolation can still use all the memory. **Control groups**, or cgroups, fix that. A cgroup is a set of processes that the kernel accounts for and limits together.

### The tree

cgroup version 2 is one tree, visible as directories, normally under `/sys/fs/cgroup`. Making a directory creates a cgroup. Writing a process ID to its `cgroup.procs` file moves the process in. Children of a process are born in the same cgroup, so nothing escapes by forking.

Limits apply down the tree: a restriction near the root cannot be overridden further down. This gives Kubernetes a natural structure, with a cgroup per pod and a cgroup per container inside it. The parent's limit holds for the sum of its children.

A **controller** manages one resource. Its files appear in a cgroup only when the parent enables the controller in `cgroup.subtree_control`. One structural rule follows from the design: apart from the root, a cgroup that distributes resources such as memory to its children cannot hold processes itself. Processes sit in the leaves. Otherwise the parent's own processes would compete with whole child groups, and no fair rule for that exists.

### The controllers that matter here

| Controller | Key files | Meaning |
|---|---|---|
| `cpu` | `cpu.weight` (1 to 10000, default 100) | Relative share when the CPU is contended |
| `cpu` | `cpu.max` (default `max 100000`) | Hard ceiling: microseconds allowed per period |
| `memory` | `memory.max` (default `max`) | Hard limit. Reaching it can invoke the OOM killer |
| `memory` | `memory.high` (default `max`) | Throttling limit: heavy reclaim, but never an OOM kill |
| `memory` | `memory.min`, `memory.low` (default 0) | Protection from reclaim, hard and best-effort |
| `pids` | `pids.max` (default `max`) | Maximum number of processes |
| `cpuset` | `cpuset.cpus`, `cpuset.mems` | Which CPUs and memory nodes may be used |
| `io` | `io.weight`, `io.max` | Share of, or ceiling on, block device traffic |

The OOM (out of memory) killer is the part of the kernel that frees memory by killing processes. Other controllers exist, for example for huge pages. Access to device files is also controlled per cgroup, but through a small attached program and not through a file.

### Weights, limits and protections

The kernel documentation names different distribution models, and the difference explains most resource surprises.

- A **weight** matters only under contention. If one group is idle, the others may use its share. No capacity is wasted.
- A **limit** is a ceiling, even when the machine is idle. Limits may add up to more than the machine has.
- A **protection** keeps an amount from being taken away under pressure.

CPU and memory also fail differently, because of what they are. CPU time is renewable: a process over its limit waits for the next period and continues. Memory is held: if the kernel cannot reclaim enough, nothing remains but to kill something. **Too little CPU makes a program slow. Too little memory ends it.** How Kubernetes requests and limits map to these files is in [[08 - Resource Requests, Limits and Quality of Service]].

"Memory usage" is wider than the program's heap. The memory controller also counts page cache (file data kept in memory), kernel structures such as directory entries, and TCP socket buffers. Page cache can usually be reclaimed, so high usage alone does not mean that a kill is near.

### Version 1 and version 2

The older cgroup version 1 had a separate tree for each controller. Version 2 has one, which allows consistent accounting across resources. Kubernetes deprecated version 1 in v1.35, and by default the kubelet (the Kubernetes agent on each node) no longer starts on a version 1 host. An administrator can still allow it with `failCgroupV1: false` in the kubelet configuration. New clusters should use version 2.

To tell them apart, run `stat -fc %T /sys/fs/cgroup/` on the host. The documentation gives `cgroup2fs` for version 2 and `tmpfs` for version 1.

## Privileges: what a process may do

Without a user namespace, root in a container has the same user ID as root on the host. Three mechanisms cut its power down. They stack: an action must pass all of them.

### Capabilities

Traditionally Unix had two levels: root, which bypasses permission checks, and everyone else. Linux splits root's power into about 40 separate **capabilities**. A process can hold some and not others.

| Capability | Allows | Why it matters |
|---|---|---|
| `CAP_NET_BIND_SERVICE` | Bind to ports below 1024 | Often the only one a web server wants |
| `CAP_NET_RAW` | Use raw and packet sockets | Allows forged packets |
| `CAP_NET_ADMIN` | Configure interfaces, routes and firewall rules | Network agents need it, applications do not |
| `CAP_SYS_PTRACE` | Trace and inspect arbitrary processes | Debuggers |
| `CAP_SYS_MODULE` | Load kernel modules | Equal to control of the machine |
| `CAP_SYS_ADMIN` | Mount filesystems and a very long list of other actions | The manual page itself calls it overloaded. Treat it as root |

A runtime starts a container with a reduced set. The default specification in containerd v2.4.4 lists 14: `CAP_CHOWN`, `CAP_DAC_OVERRIDE`, `CAP_FSETID`, `CAP_FOWNER`, `CAP_MKNOD`, `CAP_NET_RAW`, `CAP_SETGID`, `CAP_SETUID`, `CAP_SETFCAP`, `CAP_SETPCAP`, `CAP_NET_BIND_SERVICE`, `CAP_SYS_CHROOT`, `CAP_KILL` and `CAP_AUDIT_WRITE`. The list keeps typical images working. Most applications need none of it.

Each thread has several capability sets. Two are enough for most purposes. The **effective** set is what the kernel checks. The **bounding** set is an upper bound on what can be gained by executing a program. When a process changes from root to a non-root user, the kernel normally clears its permitted, effective and ambient sets. So a process that runs as an ordinary user usually has no effective capabilities, even if the runtime's list was long.

### no_new_privs

Executing a program can raise privileges: a set-user-ID root binary such as `sudo` runs as root whoever starts it. The `no_new_privs` flag turns that off. Once set, it is inherited by all children and cannot be unset, and executing a program can no longer grant anything new. In Kubernetes this is `allowPrivilegeEscalation: false`. The field's meaning is inverted, and it defaults to true.

### Seccomp

**Seccomp** (secure computing mode) filters system calls. A small program attached to the process looks at each call's number and arguments and returns a verdict: allow, fail with an error, kill, or others. The filter cannot follow pointers. It can block `mount`, but it cannot decide by file name.

The point is to shrink the kernel's exposed surface. All containers share one kernel, and a kernel bug can be reached only through a call that is allowed. containerd's default profile works as an allowlist: calls that are not listed fail with an error. It also depends on capabilities. For example, `mount` and `bpf` are added to the list only if the container has `CAP_SYS_ADMIN` (or, for `bpf`, `CAP_BPF`).

> [!warning] Kubernetes does not apply a seccomp profile by default
> Unless a pod asks for one, or the kubelet's `seccompDefault` option is enabled (it is off by default), containers run with seccomp `Unconfined`. Set `seccompProfile.type: RuntimeDefault` to use the runtime's profile.

The kernel documentation states plainly that system call filtering is not a sandbox. It is one tool for building one.

### Other layers

**Linux security modules** such as AppArmor and SELinux add rules about which files and operations a labelled program may touch. Runtimes also hide or protect sensitive paths. In its default specification, containerd masks `/proc/kcore`, `/proc/keys` and `/sys/firmware`, among others, and makes `/proc/sys` and `/proc/sysrq-trigger` read-only.

A **privileged** container in Kubernetes switches most of this off. It gets all capabilities and runs without a seccomp profile. It should be treated as a root process on the node.

## The filesystem: layers and overlay

### The problem

Suppose 50 containers run from one 300 MB image. Fifty full copies would waste disk space and start-up time. But the containers cannot share one writable copy either. The answer is copy-on-write: share the read-only parts, and give each container a private place for its changes.

### OverlayFS

**OverlayFS** is a Linux filesystem that shows several directory trees as one.

```mermaid
flowchart TB
    M["merged: what the container sees as /"]
    U["upperdir: writable, private to this container"]
    L3["lowerdir: image layer 3 (read-only)"]
    L2["lowerdir: image layer 2 (read-only)"]
    L1["lowerdir: image layer 1, the base (read-only)"]
    M --> U --> L3 --> L2 --> L1
```

The rules are short:

- **Reading**: the topmost layer that has the name wins. Directories with the same name are merged.
- **Changing a lower file**: the kernel first copies the whole file to the upper directory (**copy-up**), then changes the copy. The lower file is untouched.
- **Deleting a lower file**: the kernel puts a **whiteout** marker in the upper directory. The marker hides the name. The lower file still exists.
- **Replacing a lower directory**: the new directory is marked **opaque**, which hides everything below it.

A fourth directory, `workdir`, is scratch space for the kernel. It must be on the same filesystem as the upper directory.

### Consequences

- The first write to a large file in the image is slow, because the whole file is copied, even for a one-byte change. By default, a change of metadata such as the owner also triggers copy-up.
- The upper directory belongs to the container. When the container is removed, its changes are gone. Data that must survive belongs in a volume ([[01 - Volumes and Ephemeral Storage]]).
- OverlayFS is mostly, not fully, POSIX compliant (POSIX is the standard that defines Unix behaviour). For example, by default, renaming a directory that comes from a lower layer fails with `EXDEV`, as if source and target were different disks. Most tools handle this by copying.

> [!tip] Rule of thumb
> Keep databases, large write-heavy files and anything you want to keep out of the container's writable layer. The reason is copy-up cost and lifetime. To test it, compare the write latency of your workload on the container filesystem and on a volume.

## The image: what is in it

The image specification describes four kinds of document. Each points to the next by a **descriptor**: a media type, a size and a digest.

```mermaid
flowchart LR
    T["tag, for example 1.4.2"] --> I["index (one entry per platform)"]
    I --> MA["manifest linux/amd64"]
    I --> MB["manifest linux/arm64"]
    MA --> C["config (JSON)"]
    MA --> LA["layer 1 (compressed tar)"]
    MA --> LB["layer 2 (compressed tar)"]
```

| Document | Contents | Media type (OCI) |
|---|---|---|
| Index | A list of manifests, each normally with a platform: operating system, CPU architecture and optional variant | `application/vnd.oci.image.index.v1+json` |
| Manifest | One config and an ordered list of layers, for one platform | `application/vnd.oci.image.manifest.v1+json` |
| Config | Default command, environment, user, working directory, stop signal, and the list of uncompressed layer hashes | `application/vnd.oci.image.config.v1+json` |
| Layer | A tar archive of filesystem changes, usually compressed with gzip or zstd | `application/vnd.oci.image.layer.v1.tar+gzip` and others |

You will also meet Docker's older media types, such as `application/vnd.docker.distribution.manifest.v2+json`. They have the same structure, and common tools accept both.

The word "manifest" has two meanings in this series. Here it is the image manifest, a JSON file in a registry. Everywhere else it is the YAML that you write for Kubernetes.

### Layers

A layer is a **changeset**, not a full filesystem. It contains files that were added or changed. A deletion is an empty file named `.wh.` plus the deleted name. The marker for an opaque directory is `.wh..wh..opq`. A layer applies on top of the ones before it, so order matters. The base layer is first in the manifest.

The image format and OverlayFS both have whiteouts, but in different forms. The image uses specially named files, because a tar archive must work with any storage method. OverlayFS uses a special device file or an extended attribute. The runtime translates when it unpacks.

> [!warning] Deleting a file in a later layer does not remove it from the image
> The earlier layer still contains it, and anyone who can pull the image can read it. This applies to secrets as well as to size. If a secret was ever in a layer, treat it as leaked and replace it.

### The config

The config supplies defaults for the process: `Entrypoint` and `Cmd` (what to run), `Env`, `User`, `WorkingDir`, `StopSignal` and `ExposedPorts`. They are only defaults. Whoever starts the container can override the command, the environment and the user. `ExposedPorts` is information, and opens nothing by itself. How a pod overrides the command is in [[01 - Pods]].

An image contains no kernel. It has user-space files only: a program, its libraries, and perhaps a shell and a package manager. "An Ubuntu container" means Ubuntu's files on the host's kernel.

### Digests and tags

A **digest** is a hash of the exact bytes, written as `sha256:` and 64 hexadecimal digits. The address of the content is computed from the content. This has strong effects:

- Anyone can check a download by hashing it. The source does not need to be trusted if the digest is.
- The same bytes always have the same digest, so identical layers are stored and transferred once.
- A digest covers everything beneath it. The manifest contains the digests of its config and layers. Change one byte in one layer, and the layer's digest changes, then the manifest's, then the index's.

A **tag** is a readable name that points to a manifest or an index. A tag is not a version guarantee. It can be moved to different content at any time.

| | Tag, `web:1.4.2` | Digest, `web@sha256:...` |
|---|---|---|
| Chosen by | A person or build tool | The content |
| Can point to something else later | Yes | No |
| Readable | Yes | No |
| Same content on every node | Only if nobody moved the tag | Yes |

`latest` is just a tag. It has no special meaning in the registry, and it does not mean "newest". Kubernetes assumes it when you give neither a tag nor a digest. If a reference has both, as in `web:1.4.2@sha256:...`, only the digest is used for pulling. That form keeps the readable part and gives you the guarantee.

A digest says *what* you get. It does not say *who* made it or whether it is safe. Signatures address that. See [[09 - Image and Supply Chain Security]].

One image has several hashes, and confusing them is common:

| Name | Hash of | Where you meet it |
|---|---|---|
| Index digest | The index JSON | What a multi-platform tag resolves to |
| Manifest digest | One platform's manifest JSON | Inside the index |
| Image ID | The config JSON, in the image specification's definition | Tools' lists of local images |
| Layer digest | The layer as transferred, usually compressed | Inside the manifest |
| DiffID | The layer's **uncompressed** tar | Inside the config |
| ChainID | A stack of layers, in order | Local storage on the node |

The DiffID exists because the same tar can be compressed in different ways, with different layer digests. The ChainID exists because a changeset means something only on top of a particular base.

## The registry: how images move

A **registry** is an HTTP service that stores **blobs** (configs and layers, addressed by digest) and manifests (addressed by digest or tag). A **repository** is a named collection within it. In `registry.example.com/shop/web:1.4.2`, the registry is `registry.example.com`, the repository is `shop/web` and the tag is `1.4.2`.

The distribution specification's core is small:

| Purpose | Request |
|---|---|
| Fetch a manifest or index | `GET /v2/<name>/manifests/<tag or digest>` |
| Fetch a config or layer | `GET /v2/<name>/blobs/<digest>` |
| Check that something exists | `HEAD` on the same URLs |
| Upload a blob | `POST`, then `PUT` under `/v2/<name>/blobs/uploads/` |
| Upload a manifest and set a tag | `PUT /v2/<name>/manifests/<tag or digest>` |
| List tags | `GET /v2/<name>/tags/list` |
| Find items attached to an image, such as signatures | `GET /v2/<name>/referrers/<digest>` |

A push normally goes from the bottom up: blobs first, manifest last. An image therefore does not become visible before its parts are there. A pull goes from the top down. The specification leaves authentication out of scope. Pull credentials are covered in [[09 - Image and Supply Chain Security]].

## From pull to running process

### Pull and unpack

containerd's documentation describes the stages:

1. **Resolve.** Ask the registry for the tag. The answer is an index or a manifest.
2. **Choose the platform.** If it is an index, pick the manifest that matches the node's operating system and CPU.
3. **Fetch.** Download the config and every layer that is missing locally, and check each against its digest.
4. **Unpack.** Apply the layers in order. Each result is stored as a read-only **committed snapshot** whose parent is the snapshot below it.
5. **Prepare.** For each container, create a writable **active snapshot** on top. With the default `overlayfs` snapshotter, this becomes the upper directory. The committed snapshots become the lower directories.

Steps 1 to 4 prepare the image, and a later pull skips content that the node already has. Step 5 happens for every container.

### The bundle and the runtime

The runtime specification defines the input of a low-level runtime: a **bundle**, which is a directory with a root filesystem and a file called `config.json`. That file lists everything from this chapter: the command, user, capabilities, mounts, namespaces, cgroup limits and seccomp filter. The runtime does not know what an image or a registry is. The shortened example below shows the shape.

```json
{
  "ociVersion": "1.3.0",
  "process": {
    "args": ["/bin/web", "--port=8080"],
    "user": { "uid": 1000, "gid": 1000 },
    "cwd": "/",
    "noNewPrivileges": true
  },
  "root": { "path": "rootfs", "readonly": true },
  "linux": {
    "namespaces": [
      { "type": "pid" },
      { "type": "mount" },
      { "type": "network", "path": "/var/run/netns/example" }
    ],
    "resources": {
      "memory": { "limit": 268435456 },
      "cpu": { "quota": 50000, "period": 100000 }
    }
  }
}
```

A namespace without a `path` is created new. A namespace with a `path` is joined. A type that is missing from the list is inherited from the runtime, which usually means the host's. So `network` above joins an existing namespace, and leaving `network` out would give the container the host's network.

The lifecycle has two steps on purpose. **`create`** builds the environment but does not run your program. **`start`** runs it. The gap lets a higher-level tool finish its setup, such as networking, before application code executes. `kill` sends a signal, and `delete` removes a stopped container.

### What runc does

This is the order in runc v1.6.1, simplified:

1. The parent starts a helper process, `runc init`, and puts it in the container's cgroup **before** letting it continue, so that no child can escape the limits.
2. The namespaces are created or joined.
3. The helper sets up the mounts and calls `pivot_root`.
4. It sets the hostname, applies the AppArmor profile and sysctls, and makes sensitive paths read-only or masked.
5. It sets `no_new_privs` if requested, reduces the capabilities and switches to the configured user.
6. It checks that the program exists. A missing executable is therefore reported at `create`, not at `start`.
7. It loads the seccomp filter as late as possible, so that the filter need not allow runc's own setup calls. (Without `no_new_privs`, loading a filter needs privilege, so runc loads it before dropping capabilities.)
8. It waits. When `start` arrives, it calls `execve`, and your program **replaces** the helper in the same process.

The last step explains why there is no "container daemon" between your program and the kernel. The program is the process that was prepared.

### Who does what

| Layer | Example | Job |
|---|---|---|
| Orchestrator | Kubernetes | Decides what should run where |
| High-level runtime | containerd, CRI-O | Pulls and stores images, prepares filesystems, supervises containers |
| Low-level (OCI) runtime | runc, crun | Turns one bundle into one running process, then exits |
| Kernel | Linux | Enforces all of it |

This split is why an image built with one tool runs under another. The runtimes are covered in depth in [[04 - Container Runtimes - CRI, containerd and runc]].

## What a container is not

**It is not a virtual machine.** A virtual machine has virtual hardware and its own kernel. A container has neither.

| | Container | Virtual machine |
|---|---|---|
| Kernel | Shared with the host | Its own |
| Boundary | The kernel's system call interface and its checks | The hypervisor and virtual hardware |
| Start | Set up kernel state, execute a program | Boot an operating system |
| Can run another operating system's kernel | No | Yes |
| A bug in the host kernel | Can expose every container on the host | Is behind one more boundary |

**It is not a strong security boundary by default.** With a shared kernel, one exploitable kernel or runtime bug can be enough to escape. This has happened. CVE-2019-5736 let a container overwrite the host's `runc` binary. The Kubernetes proposal for user namespaces (KEP-127) lists it as fully mitigated by them, because root in the container is then not root on the host. For code that you do not trust, use a stronger boundary: a sandboxed runtime such as gVisor or Kata Containers (the latter uses virtual machines), selected with a RuntimeClass, or separate nodes. See [[07 - Sandboxing and Runtime Security]], [[04 - Container Runtimes - CRI, containerd and runc]] and [[11 - Multi-Tenancy]].

**It is not fully portable.** An image is built for one operating system and CPU architecture. A program that needs a newer kernel feature fails on an older host, whatever is in the image.

**It is not a place to keep data.** The writable layer dies with the container.

## How this maps to Kubernetes

This pod uses many of the mechanisms in this file. Do not worry about the syntax yet.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: web
spec:
  hostUsers: false
  securityContext:
    seccompProfile:
      type: RuntimeDefault
  containers:
  - name: web
    image: registry.example.com/shop/web:1.4.2
    resources:
      limits:
        cpu: 500m
        memory: 256Mi
    securityContext:
      runAsUser: 1000
      allowPrivilegeEscalation: false
      readOnlyRootFilesystem: true
      capabilities:
        drop: ["ALL"]
```

| Field | Mechanism | Covered in |
|---|---|---|
| `hostUsers: false` | New user namespace | [[06 - Pod Security - Security Contexts and Pod Security Standards]] |
| `seccompProfile` | Seccomp filter | [[06 - Pod Security - Security Contexts and Pod Security Standards]] |
| `image` | Registry, manifest, layers | [[01 - Pods]] |
| `limits.cpu`, `limits.memory` | `cpu.max`, `memory.max` | [[08 - Resource Requests, Limits and Quality of Service]] |
| `allowPrivilegeEscalation: false` | `no_new_privs` | [[06 - Pod Security - Security Contexts and Pod Security Standards]] |
| `readOnlyRootFilesystem` | Read-only root mount | [[06 - Pod Security - Security Contexts and Pod Security Standards]] |
| `capabilities.drop` | Capability sets | [[06 - Pod Security - Security Contexts and Pod Security Standards]] |

Kubernetes shares some namespaces on purpose. Before any container starts, the runtime creates the pod's **sandbox**, which holds the shared ones ([[01 - How Kubernetes Works - From kubectl apply to a Running Container]] shows the step in context). With containerd, the containers of a pod join the same network, IPC and UTS namespaces. By default each has its own mount and PID namespace. In v1.38 there is also a container field `hostCgroupNamespace`, to choose the cgroup namespace explicitly. It is alpha and off by default (feature gate `CgroupNamespacesSupport`). When it is unset, the runtime decides. containerd v2.4.4 gives non-privileged containers a private cgroup namespace on cgroup v2.

## Worked examples

### Pulling a real image, request by request

> [!info] Illustrative
> Digests and sizes come from the published example in containerd's `docs/content-flow.md` (image `redis:5.0.9` for `linux/amd64`). The request sequence is derived from the distribution specification. Digests are shortened to eight digits. Authentication is left out.

```mermaid
sequenceDiagram
    participant R as Runtime
    participant G as Registry
    R->>G: "GET /v2/library/redis/manifests/5.0.9"
    G-->>R: "index sha256:2a9865e5, 8 platforms"
    Note over R: "select linux/amd64"
    R->>G: "GET /v2/library/redis/manifests/sha256:9bb13890..."
    G-->>R: "manifest: 1 config, 6 layers"
    R->>G: "GET /v2/library/redis/blobs/sha256:987b553c..."
    G-->>R: "config, 7648 bytes"
    R->>G: "GET blobs for the 6 layers"
    G-->>R: "compressed layers"
    Note over R: "verify digests, unpack in order"
```

The layer sizes in the manifest are 27,092,228 + 1,732 + 1,417,672 + 7,348,264 + 98 + 409 = 35,860,403 bytes, about 35.9 MB compressed. The base layer is about 76% of that. If another image on the node already brought the same base layer, only 35,860,403 - 27,092,228 = 8,768,175 bytes of layers remain to be fetched.

### Computing a ChainID

> [!info] Illustrative
> The inputs are the published values for the same image. The hash was recomputed for this chapter, and it matches the snapshot name shown in containerd's documentation.

The formula is `ChainID(L0) = DiffID(L0)`, then `ChainID(L0|L1) = SHA256(ChainID(L0) + " " + DiffID(L1))`.

1. DiffID of layer 0: `sha256:d0fe97fa8b8cefdffcef1d62b65aba51a6c87b6679628a2b50fc6a7a579f764c`. This is also the first ChainID.
2. DiffID of layer 1: `sha256:832f21763c8e6b070314e619ebb9ba62f815580da6d0eaec8a1b080bd01575f7`.
3. Join the two strings with one space, without a newline, and hash the result: `sha256:2ae5fa95c0fce5ef33fbb87a7e2f49f2a56064566a37a83b97d3f668c10b43d6`.

That is the name of the second committed snapshot in the containerd example. The lesson is about sharing. Two images share unpacked snapshots only as far as their layers are identical **from the bottom up**. If the base layer differs, every ChainID above it differs, even where a later layer's blob is the same. This is why a common base image across a team saves disk space.

### CPU throttling with an average below the limit

> [!info] Illustrative
> An idealised calculation from the meaning of `cpu.max`. It assumes that work starts at a period boundary and that enough CPUs are free. The real kernel hands out quota in small slices, 5 ms by default, so real numbers differ slightly.

A container has `cpu.max` set to `50000 100000`: 50 ms of CPU time in every 100 ms, or half a CPU. A request needs 200 ms of CPU time, divided evenly over 4 threads.

- Without a limit: 200 / 4 = 50 ms of elapsed time.
- With the limit: 4 threads use the 50 ms quota in 50 / 4 = 12.5 ms. They then wait 87.5 ms for the next period.
- The request needs 200 / 50 = 4 quotas. Three full periods pass (300 ms), and the last quota takes 12.5 ms. The total is 312.5 ms.

The request is more than six times slower. If it arrives once every 2 seconds, average use is only 0.2 / 2 = 0.1 CPU, far below the limit of 0.5. The average looks healthy while each request is throttled. The counter to check is `nr_throttled` in `cpu.stat`.

### Weights under contention

> [!info] Illustrative
> Derived from the weight rule in the kernel's cgroup v2 documentation.

Sibling cgroups A (`cpu.weight` 100) and B (300) share a 4-CPU machine. Neither has a limit, and both have enough threads to use all CPUs.

- Both busy: A gets 100 / (100 + 300) × 4 = 1 CPU. B gets 3 CPUs.
- B idle: A can use all 4 CPUs.
- A third busy group C with weight 400 arrives: A gets 100 / 800 × 4 = 0.5 CPU, B gets 1.5 and C gets 2.

A weight has no fixed value in CPUs. It means something only relative to its busy siblings.

### Mapping user IDs

> [!info] Illustrative
> The mapping values are chosen for the example. Kubernetes gives each pod 65,536 IDs by default.

A container's `/proc/<pid>/uid_map`, read from the host, contains `0 131072 65536`: inside start, outside start, length.

- Root inside (0) is 131072 + 0 = user 131072 on the host.
- User 1000 inside is 131072 + 1000 = 132072 on the host.
- The last mapped ID, 65535, is 131072 + 65535 = 196607.
- A file owned by an ID outside this range appears inside as the overflow ID, usually 65534.

If the root process escapes, it acts on the host as user 131072, who owns nothing important there.

## Good practice

- **Pin images by digest for production.** *Documented*: a digest makes every node run the same code ("Images", kubernetes.io). Keep the tag in the reference for people to read.
- **Avoid `latest` in production.** *Documented* on the same page: it is hard to know what is running and hard to roll back.
- **Run as a non-root user, or use a user namespace if root is needed.** *Documented* ("Linux kernel security constraints for Pods and containers").
- **Drop all capabilities and add back what fails.** *Rule of thumb*, because most applications need none. To test it, run your test suite with everything dropped and look for "Operation not permitted" errors.
- **Set the seccomp profile to `RuntimeDefault`.** *Rule of thumb* as a baseline, because the default in Kubernetes is no filter. The restricted Pod Security Standard requires a profile. Test in a non-production environment first.
- **Handle `SIGTERM` in the main process, or run a small init program as PID 1.** *Rule of thumb*, from the kernel's PID 1 rules. To test it, send `SIGTERM` and measure how long the exit takes.
- **Use the exec form for the image's entrypoint**, so that your program is PID 1 and not a shell that may not pass signals on. *Rule of thumb*. Check which program has PID 1 in the running container.
- **Never put secrets in image layers.** *Rule of thumb* that follows from the layer format.
- **Order build steps from rarely changing to often changing.** *Rule of thumb*: a changed layer changes every ChainID above it. Check how many layers are transferred after a small code change.
- **Build for every CPU architecture you run.** *Rule of thumb*: publish an index with a manifest for each. Check the platforms listed in the index.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| "exec format error" at start | The binary is for another CPU architecture, or a script lacks its `#!` line | Build for the right platform; fix the script |
| Pull fails with "no match for platform in manifest" (containerd) | The index has no entry for this node's platform | Publish that platform, or run on matching nodes |
| Container is killed although the host has free memory | It reached its own `memory.max` | Raise the limit or reduce use; check `oom_kill` in `memory.events` |
| Program sizes its heap or thread pool for the whole host | It reads host totals, not cgroup limits | Upgrade the language runtime or set the sizes explicitly |
| Slow responses while average CPU looks low | Quota throttling | Check `nr_throttled`; raise the limit or use fewer threads |
| Container always stops only after the full grace period | PID 1 has no `SIGTERM` handler, or a shell is PID 1 | Handle the signal; use the exec form or an init program |
| Many zombie processes | PID 1 does not collect adopted children | Use an init program as PID 1 |
| "Operation not permitted" as root | A missing capability, a seccomp rule or a security module | Find which layer refused; grant only that |
| "Resource temporarily unavailable" when starting processes | `pids.max` reached (`fork` returns `EAGAIN`) | Fix the leak or raise the limit |
| Files vanish after a restart | They were in the writable layer | Use a volume |
| Image stays large after files were deleted | The deletion is a whiteout in a later layer | Delete in the same build step, or use a multi-stage build |
| Two nodes behave differently with the "same" image | The tag moved between the two pulls | Pin by digest |
| Kubelet does not start on an old host | The host uses cgroup v1, refused by default | Move the host to cgroup v2 |

## Debugging

These are examples to run on a Linux host with enough rights. Replace `<pid>` with the **host** process ID of the container's main process.

| Question | Command | What to look for |
|---|---|---|
| Which namespaces exist? | `lsns` | One line per namespace, with its processes |
| Do two processes share a namespace? | `readlink /proc/<pid>/ns/net` for each | The same number means shared |
| What does the container's network look like, using host tools? | `nsenter -t <pid> -n ip addr` | Interfaces inside the namespace |
| Which cgroup is it in? | `cat /proc/<pid>/cgroup` | On v2, one line that starts with `0::` |
| Is it throttled? | `cat cpu.stat` in the cgroup's directory | `nr_throttled` rising |
| Was something killed for memory? | `cat memory.events` in the cgroup's directory | `oom_kill` above 0 |
| Which capabilities does it have? | `grep Cap /proc/<pid>/status`, then `capsh --decode=<value>` | The `CapEff` line |
| Is a seccomp filter active? | `grep Seccomp: /proc/<pid>/status` | 0 is off, 2 is a filter |
| How are user IDs mapped? | `cat /proc/<pid>/uid_map` | `0 0 4294967295` means no separate mapping |
| Which layers make up its root? | `grep overlay /proc/<pid>/mountinfo` | The `lowerdir` and `upperdir` paths |

`nsenter` with only `-n` is useful because it changes the network view and nothing else. You keep the host's tools, even if the image has no shell. In Kubernetes, ephemeral debug containers use the same idea ([[04 - Troubleshooting Workloads]]).

When an action is refused, work outward from the process: file ownership and mode, then capabilities, then seccomp, then the security module (whose denials normally appear in the kernel or audit log). When a program is slow or killed, start with the cgroup files. They show the kernel's own count of throttling and kills.

## Checklist

- [ ] I can name the eight namespaces and say what each one hides
- [ ] I can explain what a namespace does not hide, including the kernel, the calendar clock and host totals
- [ ] I know which of my workloads run as root, and whether they use a user namespace
- [ ] I know why exceeding a CPU limit and exceeding a memory limit end differently
- [ ] My applications handle `SIGTERM` as PID 1
- [ ] My containers drop capabilities they do not need and use a seccomp profile
- [ ] My production images are pinned by digest and exist for every CPU architecture I run
- [ ] No secret was ever added in any layer of my images
- [ ] My hosts use cgroup v2
- [ ] Data that must survive is not in the writable layer

## Try it yourself

These need a throwaway Linux machine that you can afford to break, for example a node of a throwaway cluster. Do not use a machine you care about.

1. **Build isolation by hand.** Goal: with only `unshare` and a shell, get a shell that believes it is PID 1 and has its own hostname. Observe what `ps` shows before and after `/proc` is mounted again inside, and what the host's process list shows for the same shell.
2. **Watch the two kinds of limit.** Goal: create a cgroup with a small `cpu.max` and a small `memory.max`, and run a busy loop and then a memory-hungry program in it. Observe how `cpu.stat` and `memory.events` change, and which of the two programs survives.
3. **See copy-up and whiteouts.** Goal: mount an overlay from directories that you made yourself, then change one lower file and delete another through the merged view. Observe what appears in the upper directory and what stays in the lower one.
4. **Follow a digest.** Goal: starting from a tag in a public registry, fetch the index, one platform's manifest and its config with an HTTP client. Observe that hashing each downloaded document gives the digest that pointed to it.

## Sources

**Kubernetes documentation (kubernetes.io, v1.38)**
- "Containers": `/docs/concepts/containers/`; "Images": `/docs/concepts/containers/images/`
- "About cgroup v2": `/docs/concepts/architecture/cgroups/`
- "User Namespaces": `/docs/concepts/workloads/pods/user-namespaces/`
- "Linux Kernel Version Requirements": `/docs/reference/node/kernel-version-requirements/`
- "Linux kernel security constraints for Pods and containers": `/docs/concepts/security/linux-kernel-security-constraints/`
- "Pod Security Standards": `/docs/concepts/security/pod-security-standards/`
- "Seccomp and Kubernetes": `/docs/reference/node/seccomp/`; "Restrict a Container's Syscalls with seccomp": `/docs/tutorials/security/seccomp/`
- "Configure a Security Context for a Pod or Container": `/docs/tasks/configure-pod-container/security-context/`
- "Kubelet Configuration (v1beta1)": `/docs/reference/config-api/kubelet-config.v1beta1/`

**Kubernetes enhancement proposals**
- KEP-127, user namespaces; KEP-5573, removal of cgroup v1 support; KEP-5714, cgroup namespaces

**Kubernetes source**
- The GitHub repository `kubernetes/kubernetes` at tag v1.38.0: `pkg/kubelet/apis/config/v1beta1/defaults.go` (`failCgroupV1`, `seccompDefault`), `staging/src/k8s.io/api/core/v1/types.go` (`hostUsers`, `hostCgroupNamespace`), `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`

**OCI specifications**
- The GitHub repository `opencontainers/image-spec` at tag v1.1.1: `manifest.md`, `image-index.md`, `descriptor.md`, `config.md`, `layer.md`
- The GitHub repository `opencontainers/distribution-spec` at tag v1.1.1: `spec.md`
- The GitHub repository `opencontainers/runtime-spec` at tag v1.3.0: `runtime.md`, `bundle.md`, `config.md`, `config-linux.md`

**Runtimes**
- The GitHub repository `opencontainers/runc` at tag v1.6.1: `libcontainer/standard_init_linux.go`, `libcontainer/init_linux.go`, `libcontainer/process_linux.go`, `libcontainer/rootfs_linux.go`
- The GitHub repository `containerd/containerd` at tag v2.4.4: `docs/content-flow.md`, `pkg/oci/spec.go`, `contrib/seccomp/seccomp_default.go`, `plugins/snapshots/overlay/overlay.go`, `core/images/handlers.go`, `internal/cri/opts/spec_opts.go`, `internal/cri/server/container_create.go`

**Linux**
- Kernel documentation at v7.4: `Documentation/admin-guide/cgroup-v2.rst`, `Documentation/filesystems/overlayfs.rst`, `Documentation/userspace-api/seccomp_filter.rst`, `Documentation/userspace-api/no_new_privs.rst`, `Documentation/scheduler/sched-bwc.rst`
- Linux man-pages 6.21: `namespaces(7)` and the page for each namespace type, `capabilities(7)`, `proc_pid_status(5)`

## Self-check questions

1. A container's main process starts a background helper and then exits. What happens to the helper, and why?
2. An application runs as PID 1 and installs no signal handlers. You send it `SIGTERM` from the host. What happens?
3. Cgroup A has `cpu.weight` 200 and its only sibling B has 100, on an otherwise empty 6-CPU machine. How much CPU can A use when B is busy, and when B is idle?
4. A build adds a private key in one layer and deletes it in the next. Is the key safe? Explain with the layer format.
5. Two images contain a layer with the same digest, on different base layers. What is shared on a node that has both, and what is not?
6. Why can a tag give two nodes different code, while a digest cannot?
7. A process runs as root in a container without a user namespace. Name three mechanisms that still limit it, and say what changes when a user namespace is added.
8. Why does a low-level runtime separate `create` from `start`?

> [!success]- Answers
> 1. The kernel kills it with `SIGKILL`. When PID 1 of a PID namespace ends, every other process in that namespace is terminated.
> 2. Nothing. PID 1 receives only signals for which it has a handler, apart from `SIGKILL` and `SIGSTOP` sent from an ancestor namespace. It keeps running until `SIGKILL`.
> 3. When both are busy, A gets 200 / 300 × 6 = 4 CPUs. When B is idle, A can use all 6, because a weight is not a ceiling.
> 4. No. The second layer holds only a whiteout, which hides the name when the layers are stacked. The first layer still contains the key, and anyone who can pull the image can extract it. Replace the key.
> 5. The compressed blob is shared, because it is stored under its digest. The unpacked snapshots are not, because the ChainID includes everything below the layer, and the bases differ.
> 6. A tag is a pointer that can be moved between two pulls. A digest is computed from the content, so different content would have a different digest.
> 7. Any three of: a reduced capability set, a seccomp filter (if one is set), a security module such as AppArmor or SELinux, `no_new_privs`, masked and read-only paths, the mount and PID namespaces, and cgroup limits. With a user namespace, root maps to an unprivileged host user, and its capabilities apply only to resources of its own namespace.
> 8. So that the environment exists before any application code runs. A higher-level tool can finish its work, such as networking, in between.

**Next:** [[03 - Cluster Architecture]]
