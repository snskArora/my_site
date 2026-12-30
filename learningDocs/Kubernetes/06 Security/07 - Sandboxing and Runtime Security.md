#kubernetes #security

# Sandboxing and Runtime Security

> [!abstract] What you will learn
> - Which kernel mechanism refuses which action, and why a container needs several of them at once.
> - What containerd's default seccomp profile blocks, how it changes with capabilities, and how to write, ship and roll out your own profile.
> - How AppArmor and SELinux differ, how Kubernetes applies each, and why a SELinux label can now keep a pod in `ContainerCreating`.
> - What each important capability gives away, and what `allowPrivilegeEscalation: false` does and does not stop.
> - How `hostUsers: false` maps user IDs, how the kubelet allocates the ranges, and which attacks this weakens.
> - How RuntimeClass selects gVisor or Kata Containers, how the overhead is accounted for, and what stops working.
> - What runtime detection with Falco and Tetragon adds, and where it is blind.

## Summary

A normal container is a process on the node's own kernel. Everything that holds it in place is enforced by that same kernel. So there are two different ways to make a container safer:

1. **Confine the process.** Reduce what it may ask of the shared kernel. Capabilities, seccomp, AppArmor, SELinux, `no_new_privs` and user namespaces do this. They are cheap, and every one of them fails if the attacker finds a usable bug in the kernel code that is still reachable.
2. **Change the boundary.** Put another kernel between the workload and the node. Sandboxed runtimes such as gVisor and Kata Containers do this. They cost resources and compatibility, and they still work when an ordinary kernel bug would have been enough.

Detection is a third layer. It does not hold the process, it tells you what the process did.

| Mechanism | Question it answers | Default in Kubernetes v1.38 with containerd v2.4.4 |
|---|---|---|
| Capabilities | Which parts of root's power does this process hold? | 14 capabilities for a root process |
| Seccomp | Which system calls may it make? | None (`Unconfined`), unless the pod or the kubelet asks for a profile |
| AppArmor | Which files, networks and operations may this program use? | The runtime's default profile, on nodes where AppArmor is enabled |
| SELinux | May a process with this label touch an object with that label? | Depends on the node and the runtime. containerd ships with `enable_selinux = false` |
| `no_new_privs` | Can starting a program add privilege? | Off, so it can |
| User namespace | Is root in here also root out there? | Off, so it is |
| RuntimeClass | Which runtime, and so which kernel, runs this pod? | The runtime's default handler, normally `runc` |

This file explains the mechanisms in depth. The basics of capabilities and namespaces are in [[02 - Containers from First Principles]]. The `securityContext` fields and the Pod Security Standards are in [[06 - Pod Security - Security Contexts and Pod Security Standards]]. The attacks these controls answer are in [[01 - The Kubernetes Threat Model and Attack Paths]].

> [!info] Versions
> Kubernetes v1.38.0, containerd v2.4.4, runc v1.6.1, gVisor release-20261228.0, Kata Containers 4.5.0, Confidential Containers v0.24.0, Security Profiles Operator v1.1.3, Falco 0.45.2 (website source of 2026-12-18), Tetragon v1.8.0.

## How the layers combine

A system call is a request from a program to the kernel. The mechanisms sit at different points on the path of that request, and all of them must agree.

```mermaid
flowchart LR
  A["Process makes a system call"] --> B{"seccomp filter: call allowed?"}
  B -- "no" --> X["error, log or kill"]
  B -- "yes" --> C["Kernel code for this call runs"]
  C --> D{"File ownership and capabilities, relative to a user namespace"}
  D -- "no" --> Y["permission error"]
  D -- "yes" --> E{"AppArmor or SELinux allows it?"}
  E -- "no" --> Y
  E -- "yes" --> F["Action is performed"]
```

The diagram is simplified, because the order of the checks after seccomp depends on the call. One point in it matters: **seccomp acts before the kernel code of the call runs**. A bug in that code cannot be reached through a blocked call. Capabilities, AppArmor and SELinux act inside the kernel code, after some of it has already run. They are better at deciding, and worse at hiding bugs.

Each layer also sees something different:

- Seccomp sees a call number and its raw arguments. It cannot follow pointers, so it cannot read a file name.
- AppArmor sees paths and operations.
- SELinux sees labels on processes and objects, wherever the file is mounted.
- Capabilities see only "is this process privileged for this kind of action, in this user namespace?".

### In which order runc applies them

The order below is for the main process, and is derived from `libcontainer/standard_init_linux.go` and `libcontainer/init_linux.go` in runc v1.6.1.

1. Apply the AppArmor profile, which takes effect when the program is executed.
2. Write sysctls, then make sensitive paths read-only or masked.
3. Set `no_new_privs`, if requested.
4. Set the SELinux label for the coming execution.
5. If `no_new_privs` is **not** set, load the seccomp filter now, because without that flag loading a filter needs privilege.
6. Drop capabilities from the bounding set, switch user and group, then apply the final capability sets.
7. If `no_new_privs` **is** set, load the seccomp filter now, as late as possible.
8. Execute the program.

> [!tip] A consequence for custom profiles
> Without `no_new_privs`, runc's own calls in step 6 run under your filter. The profile must then allow them, although your application never makes them. A tight profile can therefore work with `allowPrivilegeEscalation: false` and fail without it. Set the field, and test with the same setting you will deploy.

A process started later by `kubectl exec`, an exec probe or an exec hook goes through a similar path (`setns_init_linux.go`), with the same filter. A profile must cover the calls of those programs too.

## Seccomp

Seccomp (secure computing mode) is a filter on system calls. The kernel documentation is direct about its role: "System call filtering isn't a sandbox." It reduces the exposed kernel surface. It is a tool for building sandboxes.

### What a filter can answer

| Action in the profile | Effect |
|---|---|
| `SCMP_ACT_ALLOW` | The call runs |
| `SCMP_ACT_LOG` | The call runs and is logged |
| `SCMP_ACT_ERRNO` | The call does not run and returns an error number |
| `SCMP_ACT_KILL_THREAD`, `SCMP_ACT_KILL` | The thread is killed |
| `SCMP_ACT_KILL_PROCESS` | The whole process is killed |
| `SCMP_ACT_TRAP`, `SCMP_ACT_TRACE`, `SCMP_ACT_NOTIFY` | A signal, a tracer or a user-space helper is involved |

If several filters are attached to a process, the kernel evaluates all of them and the strictest answer wins. A process can add a filter, but a later filter cannot loosen an earlier one.

### How Kubernetes chooses the profile

The field is `seccompProfile`, in the pod's or a container's `securityContext`. The fields are stable since v1.19. For each container the kubelet decides in this order (derived from `getSeccompProfile` in `pkg/kubelet/kuberuntime/helpers.go`):

1. The container's own `seccompProfile`, if set.
2. The pod's `seccompProfile`, if set.
3. `RuntimeDefault`, if the kubelet runs with `seccompDefault: true`.
4. `Unconfined`.

| `type` | Meaning |
|---|---|
| `RuntimeDefault` | The profile built into, or configured in, the container runtime |
| `Localhost` | A JSON file on the node, named by `localhostProfile`, relative to `/var/lib/kubelet/seccomp` |
| `OCI` | A profile pulled from a registry. Alpha in v1.38, off by default (see below) |
| `Unconfined` | No filter |

Two details are easy to miss. A `privileged` container always runs `Unconfined`, whatever the manifest says. And the pod's sandbox container always gets `RuntimeDefault`, so a tight profile at pod level does not have to allow the calls of the pause process.

> [!warning] The default is still no filter
> `seccompDefault` is a stable kubelet option (since v1.27), but its default is `false`. The kubelet does not write its choice into the Pod object. A pod without the field looks the same in the API on both kinds of node. Setting the field in the manifest makes the choice visible and portable.

### What containerd's default profile contains

`RuntimeDefault` has no fixed content. It depends on the runtime and its version. In containerd v2.4.4 the profile is generated in code for each container (`contrib/seccomp/seccomp_default.go`). It is an **allowlist**: the default action is to return an error, and several hundred ordinary calls for files, memory, processes, signals, timers and networking are allowed.

The more useful question is what is missing. This grouping is mine, made by reading that file:

| Class of calls | Without extra capabilities | Why it is blocked |
|---|---|---|
| Mounting and the newer mount API (`mount`, `umount2`, `fsopen`, `move_mount`, `open_tree`) | Blocked | Changes the filesystem view |
| Creating or entering namespaces (`unshare`, `setns`, `clone` with namespace flags) | Blocked | A new user namespace gives a process full capabilities inside it, which exposes much more kernel code |
| `clone3` | Fails with "not implemented" (`ENOSYS`) | Its flags are behind a pointer, so the filter cannot inspect them. The error makes C libraries fall back to `clone` |
| Kernel modules, reboot, swap, `kexec` | Blocked | Controls the machine |
| `bpf`, `perf_event_open` | Blocked | Powerful and complex kernel interfaces |
| Kernel keyring (`keyctl`, `add_key`, `request_key`) | Blocked | Keys are not fully separated between containers |
| `io_uring_*`, `userfaultfd` | Blocked | Large or often abused attack surface |
| Setting the clock (`settimeofday`, `clock_settime`) | Blocked | The clock belongs to the node |
| `open_by_handle_at` | Blocked | Opens files without walking a path |
| `socket` for the kernel crypto (`AF_ALG`) and virtual machine (`AF_VSOCK`) families | Blocked | Containers have no practical need for them, according to the source comments |

The reasons in the last column are my summary, except for the `clone3` error and the two address families, which the source comments explain. The profile lists what is allowed and gives no reason for what is absent.

Three properties follow from reading the code:

- **The profile depends on capabilities.** If the bounding set contains `CAP_SYS_ADMIN`, the profile also allows the mount calls, `unshare`, `setns`, `bpf`, `perf_event_open` and more. `CAP_SYS_MODULE` adds the module calls, `CAP_SYS_TIME` the clock calls, and so on. Adding one capability therefore opens two layers at once.
- **`ptrace` is allowed** on kernels 4.8 and later. Do not assume that `RuntimeDefault` stops debugging inside a container.
- **The address family rule has a limit.** On architectures and binaries that use the old `socketcall` call, the family is behind a pointer and cannot be filtered, as the source notes. containerd's default AppArmor profile denies the same two families. This is a good example of why layers should overlap.

### What seccomp does not do

It does not protect against a bug in an allowed call. The Kubernetes documentation says so: "Attackers can still use allowed syscalls to exploit vulnerabilities". It cannot say "this file but not that one". It does not limit what the process does on the network with an allowed `connect`. And it says nothing about credentials the process can read.

### Writing a profile safely

A profile is a JSON file in the format of the OCI (Open Container Initiative) runtime specification.

```json
{
  "defaultAction": "SCMP_ACT_ERRNO",
  "defaultErrnoRet": 38,
  "architectures": ["SCMP_ARCH_X86_64"],
  "syscalls": [
    {
      "names": ["read", "write", "close", "futex", "epoll_pwait", "exit_group"],
      "action": "SCMP_ACT_ALLOW"
    }
  ]
}
```

This list is far too short for a real program. It shows only the structure. The `38` is `ENOSYS`, "function not implemented".

**Rule of thumb: choose `ENOSYS` as the default error for a custom allowlist.** Programs and C libraries probe for new calls and fall back when a call is not implemented. "Operation not permitted" can look like a real failure instead. The `clone3` rule in containerd's profile exists for this reason. To test it, run the application on the newest base image and kernel you plan to use.

First decide whether you need a custom profile at all. The documentation recommends the runtime's default profile, and warns that custom profiles may break when the application is updated and become hard to manage at scale. A custom profile is worth it for a stable, exposed or high-value program. If you do write one:

1. **Record in a test environment.** Use a profile whose `defaultAction` is `SCMP_ACT_LOG`, and run the full test suite. Include start-up, shutdown, error paths, probes, hooks and any shell you use for debugging. The kernel logs `SECCOMP_RET_LOG` results only if `log` is in `/proc/sys/kernel/seccomp/actions_logged`.
2. **Start from the default, then remove.** Copying the runtime's default and removing whole classes is less fragile than a list built only from observation.
3. **Compare with `RuntimeDefault`.** A `Localhost` profile **replaces** the runtime's default. A careless one can be weaker.
4. **Enforce on one replica,** then on a few nodes, then everywhere.
5. **Repeat when the base image, the language runtime, the C library or the architecture changes.** Each of them can change the calls made.

> [!warning] A logging profile protects nothing
> `SCMP_ACT_LOG` lets the call run. A pod with a log-only profile passes the `restricted` Pod Security Standard, because the standard looks only at `type: Localhost`. Keep such profiles off production nodes.

### Shipping profiles to nodes

Kubernetes does not distribute `Localhost` profiles. The runtime reads the file when it creates the container. If the file is missing, the documentation says that creation fails with `CreateContainerError`. That is the safe direction, but it means that a profile is a node dependency which the scheduler knows nothing about.

| Method | Strength | Weakness |
|---|---|---|
| Bake into the node image | Present before the first pod | A profile change means new nodes |
| DaemonSet that copies files | Simple, fast to change | Pods can start before the file is there |
| Security Profiles Operator | Profiles are API objects with a status, plus recording | Another privileged component to run |
| `type: OCI` | Same workflow as an image, pinned by digest | Alpha, and needs runtime support |

The Security Profiles Operator is a Kubernetes SIG project. It installs seccomp, AppArmor and SELinux profiles from custom resources, and can record them from running workloads, either from audit logs or with eBPF (small verified programs that run inside the kernel).

**Rule of thumb: never edit a profile file in place.** Give every version its own name, such as `profiles/web-v3.json`. The filter is loaded when a container is created, so an edited file changes nothing for running containers and changes the next restart without a rollout. With a new name, the change goes through the Deployment and can be rolled back.

### Profiles from a registry: `type: OCI`

This type is **alpha in v1.38 and off by default**, behind the feature gate `SecurityProfileOCI` on the API server and the kubelet. The design is KEP-6061 (a KEP is a Kubernetes enhancement proposal).

```yaml
# not-validated: placeholder digest, alpha field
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
      allowPrivilegeEscalation: false
      seccompProfile:
        type: OCI
        oci:
          ref: registry.example.com/profiles/web@sha256:<digest>
          baseProfile:
            type: RuntimeDefault
```

How it works, from the documentation and the kubelet source:

- Only digests are accepted, never tags. A security profile must not change without a change to the workload.
- The kubelet asks the runtime to pull the profile **before** it creates the sandbox, with the same credentials as for images. A failed pull leaves the pod `Pending` with the event `SecurityProfilePullFailed`. A profile that the runtime rejects as invalid fails the pod with reason `SecurityProfileRejected`.
- The runtime **merges** the pulled profile with a base, and a call is allowed only if both allow it. The base is the runtime's default, or a `Localhost` profile that you name.

The merge is the important design decision. With `Localhost`, the node's administrator controls which files exist. With a registry, any pod author can name any artifact. Because the result can never be looser than the base, a malicious profile gains nothing. The price is that this type cannot be used to allow something the base denies.

Limits in v1.38: privileged containers cannot use it, the `baseline` and `restricted` Pod Security Standards reject it, and the runtime must support it. containerd v2.4.4 does not (derived from `internal/cri`, which does not report the feature).

> [!warning] Do not enable the gate while older kubelets are in the cluster
> The documentation warns that a kubelet older than v1.38 runs such containers **without any filter**. The scheduler avoids those nodes, but a pod that sets `nodeName` skips the scheduler. Enable the gate only when every kubelet runs v1.38 or later.

### Turning the default on for a whole cluster

```yaml
# not-validated: kubelet configuration file, not an API object
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
seccompDefault: true
```

Only containers created after the change get the filter. **Documented** rollout advice (seccomp tutorial and KEP-2413): test the workloads first, enable the option on a subset of nodes, watch, then continue. Workloads that break can get a custom profile, or an explicit `Unconfined` as a visible exception. A pod that sets the field itself behaves the same on both kinds of node, so fixing manifests first makes the kubelet change almost a formality.

## AppArmor

AppArmor is a Linux security module (LSM, a hook system inside the kernel that can refuse operations). It is **mandatory access control**: the policy is set by the administrator, and the owner of a file cannot override it. A profile is attached to a program and names what it may do, mostly by **file path**.

Kubernetes support is stable since v1.31. The field is `appArmorProfile`, at pod or container level, and the container's value wins.

| `type` | Meaning |
|---|---|
| `RuntimeDefault` | The runtime's profile. In containerd it is named `cri-containerd.apparmor.d` |
| `Localhost` | A profile already loaded into the node's kernel. `localhostProfile` is its **name**, not a file path |
| `Unconfined` | No AppArmor |

AppArmor is the opposite of seccomp in one respect: **leaving the field out does not mean unconfined**. The kubelet passes no choice, and containerd then applies its default profile if AppArmor is enabled on the node.

### What containerd's default profile denies

From `contrib/apparmor/template.go` in v2.4.4: the profile allows files, capabilities and networking in general, and then denies specific things.

- All `mount` operations.
- Writes to most of `/proc` outside the process's own directories, and any access to `/proc/kcore` and `/proc/sysrq-trigger`.
- Writes to most of `/sys` outside the cgroup tree, and any access to `/sys/firmware` and `/sys/kernel/security`.
- The `AF_ALG` and `AF_VSOCK` network families.
- Tracing of, and signals to, processes outside the profile.

It is one generic profile for every container. It protects the node's kernel interfaces. It does not know which files your application should write.

> [!info] AppArmor can block what a capability allows
> A pod that gets `CAP_SYS_ADMIN` in order to mount something passes the seccomp and capability checks and still fails on an AppArmor node, because of the `mount` rule. Write a `Localhost` profile that allows exactly that mount, rather than setting `Unconfined`.

### Writing and rolling out a profile

```text
#include <tunables/global>

profile shop-web-v1 flags=(attach_disconnected) {
  #include <abstractions/base>
  network inet stream,
  network inet6 stream,
  /app/** r,
  /app/web ix,
  /tmp/** rw,
}
```

This is an illustrative sketch. AppArmor denies what no rule allows, so a real program needs more rules.

- **Complain mode first.** A profile can be loaded in complain mode, which reports violations and allows them. The tools `aa-genprof` and `aa-logprof` turn those logs into rules. Switch to enforce mode when the logs are quiet through a full business cycle.
- **Load it on every node, or label the nodes.** The scheduler does not know which profiles are loaded. The documentation suggests loading all profiles everywhere, or a node label with a node selector.
- **Version the name**, as with seccomp files.
- **Check it.** `cat /proc/1/attr/current` in the container prints the profile name and its mode.

If AppArmor is disabled on the node and a pod asks for a profile, the kubelet rejects the pod: phase `Failed`, reason `AppArmor`, message `Cannot enforce AppArmor: AppArmor is not enabled on the host`. If AppArmor is enabled but the profile is not loaded, the container cannot be created and the pod stays `Pending`.

The Pod Security Standards accept any `Localhost` profile name. They cannot see what the profile allows, or whether it is in complain mode. Control who can load profiles on nodes, and restrict the names with your own admission policy ([[05 - Admission Control, Webhooks and CEL Policies]]).

## SELinux

SELinux (Security-Enhanced Linux) is also a mandatory access control module, and a node normally runs either AppArmor or SELinux. It works with **labels** instead of paths. Every process and every file has one, and a central policy says which process types may use which file types.

A label has four parts, which are the four fields of `seLinuxOptions`:

```text
system_u : system_r : container_t : s0:c309,c383
  user       role        type          level
```

Two parts do the work for containers:

- The **type** separates containers from the node. A process of type `container_t` may use files of type `container_file_t`, and almost nothing that belongs to the host. These are the names on Fedora-based systems. Other distributions use other names.
- The **level** separates containers from each other. The two category numbers are unique for each pod, and a file with other categories is off limits, even for root.

If you set no label, the runtime picks a random unique level. That is the right choice for most pods. If you set the same level on several pods, they can read each other's labelled files, if they can reach them.

This is the main strength of SELinux: the file's label stays with the file. A process that leaves its mount namespace still has the wrong label for the node's files. The Kubernetes documentation names CVE-2019-5736, in which a container could overwrite the node's `runc` binary, as an issue that SELinux helps to mitigate.

Privileged containers are the exception. They run with an unconfined type (`spc_t` on Fedora-based systems), and SELinux then stops very little.

> [!warning] Check that the runtime uses SELinux
> containerd's default configuration has `enable_selinux = false`. With this setting the runtime applies no labels, even when the node enforces SELinux and the Pod sets `seLinuxOptions`. Distributions often change the default. Look at a running container process with `ps -eZ` on the node.

### The volume problem

A pod can use a volume only if the files on it carry the pod's label. There are two ways to get there.

**Recursive relabelling.** The container runtime walks the volume and changes the label of every file. This is slow on large volumes, needs a writable volume, and, on a shared volume, takes the files away from another pod with a different label.

**The mount option.** The kernel can mount a filesystem with `-o context=<label>` and then treat every file as having that label. Nothing is written, and the time does not depend on the number of files. But one filesystem has only one such label per node.

| Feature gate | What it does | State in v1.38 |
|---|---|---|
| `SELinuxMountReadWriteOncePod` | Mount option for `ReadWriteOncePod` volumes | Stable since v1.36, locked on |
| `SELinuxChangePolicy` | The opt-out field `seLinuxChangePolicy`, and the warning controller | Stable since v1.36, locked on |
| `SELinuxMount` | Mount option for all eligible volumes | Stable and on since v1.37, can still be switched off |

The kubelet uses the mount option only when **all** of this is true: the pod uses a PersistentVolumeClaim, `seLinuxChangePolicy` is unset or `MountOption`, the pod (or every container using the volume) sets `seLinuxOptions`, and the volume is in-tree iSCSI or Fibre Channel, or its CSI (Container Storage Interface) driver declares `spec.seLinuxMount: true` in its CSIDriver object. In every other case the old recursive way is used. That includes all Secret, ConfigMap and projected volumes.

### Why pods can now get stuck

With the mount option, two pods with different labels cannot share a volume on one node. The second stays in `ContainerCreating` until the first is gone. The kubelet reports `conflicting SELinux labels of volume <name>: "<label>" and "<label>"`. The typical victim is a pair of a privileged pod (a backup agent, for example) and a normal pod on the same volume. Before v1.37 this worked.

The way out is an explicit opt-out on the pods that share the volume:

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: web
  namespace: shop
spec:
  securityContext:
    seLinuxChangePolicy: Recursive
    seLinuxOptions:
      level: "s0:c123,c456"
  containers:
  - name: web
    image: registry.example.com/web:1.4.2
    volumeMounts:
    - name: data
      mountPath: /data
  volumes:
  - name: data
    persistentVolumeClaim:
      claimName: web-data
```

All pods sharing a volume should use the same policy. A `Recursive` pod and a `MountOption` pod also block each other. This was accepted as a breaking change because, according to KEP-1710, usage data showed that few clusters mix labels in this way.

**Documented:** before you upgrade a SELinux cluster to v1.37 or later, enable the `selinux-warning-controller` in `kube-controller-manager` (it is off by default, `--controllers=*,selinux-warning-controller`). It compares all pods that share volumes and emits events such as `SELinuxLabelConflict`, and the metric `selinux_warning_controller_selinux_volume_conflict`. It also reports pods that work today only because they run on different nodes.

### AppArmor or SELinux?

You rarely choose. The node's operating system does. Know which one you have, because a manifest written for one has no effect, or fails, on the other.

| | AppArmor | SELinux |
|---|---|---|
| Identifies files by | Path | Label on the file |
| Unit of policy | One profile for each program | One system-wide policy with types |
| Separates pods from each other | Not by itself in the default profile's file rules | Yes, by level |
| Custom policy | Moderate effort | High effort |
| Pod asks for it on a node without it | Pod is rejected | Field has no effect |

## Capabilities, one by one

Capabilities split root's power. Which ones can you drop, and what do you give away by adding one? The meanings are from the `capabilities(7)` manual page. The comments are mine.

### The 14 that containerd grants

| Capability | Allows | Do you need it? |
|---|---|---|
| `CHOWN` | Change file owners | Only entrypoint scripts that fix permissions |
| `DAC_OVERRIDE` | Ignore file permission checks | Rarely. Without it, root must obey file modes, which breaks some images |
| `FOWNER` | Act as owner of any file | Rarely |
| `FSETID` | Keep set-user-ID bits when a file changes | Almost never |
| `SETUID`, `SETGID` | Become any user or group | Servers that start as root and then switch user |
| `SETPCAP` | Adjust capability sets | Almost never |
| `SETFCAP` | Give capabilities to files | Image builds only |
| `KILL` | Signal processes of other users | Init-style supervisors |
| `NET_BIND_SERVICE` | Bind ports below 1024 | Often not (see below) |
| `NET_RAW` | Raw and packet sockets | Drop it. It allows forged packets on the pod network |
| `MKNOD` | Create device files | Almost never |
| `SYS_CHROOT` | Use `chroot` | Rarely |
| `AUDIT_WRITE` | Write to the kernel audit log | Login programs such as `sshd` |

containerd v2 sets `net.ipv4.ip_unprivileged_port_start=0` in pods that do not use the host network (`enable_unprivileged_ports`, on by default). A non-root process can then bind port 80 without any capability.

### The ones that matter when added

| Capability | Why it is dangerous without a user namespace |
|---|---|
| `SYS_ADMIN` | Mounting and a very long list of administration calls. Treat it as root on the node. In containerd it also opens the seccomp profile |
| `SYS_MODULE` | Loads code into the node's kernel. Equal to full control |
| `SYS_PTRACE` | Reads and changes other processes. With `hostPID`, that means every process on the node |
| `DAC_READ_SEARCH` | Reads any file regardless of permissions, and allows opening files by handle, without a path |
| `SYS_RAWIO` | Direct access to devices and memory |
| `NET_ADMIN` | Changes interfaces, routes and firewall rules. In a pod network that affects the pod. With `hostNetwork` it affects the node |
| `BPF`, `PERFMON` | Loads eBPF programs and observes the system. A bug in the kernel's verifier becomes reachable |
| `SYSLOG` | Reads kernel messages and addresses, which helps other attacks |
| `SYS_TIME` | Changes the clock of the node |
| `SYS_BOOT` | Reboots the machine |

### Non-root and added capabilities do not mix well

`capabilities.add` together with `runAsUser: 1000` often does nothing. When a non-root process executes a program, the kernel keeps only capabilities that come from the file or from the **ambient** set. containerd clears the ambient set on purpose. So the added capability stays in the bounding set only, and is usable only through a program file that carries it. The proposal to expose ambient capabilities (KEP-2763) is still provisional. For a program that needs a real capability, either put a file capability on the binary (which needs `allowPrivilegeEscalation` not to be `false`), or run as root in a user namespace.

## no_new_privs

`allowPrivilegeEscalation: false` makes the runtime set the `no_new_privs` flag. The kernel then promises that executing a program never grants anything new: set-user-ID bits have no effect, and file capabilities add nothing. The flag passes to all children and cannot be removed.

What it does **not** do:

- It does not reduce what the process already has. Root with 14 capabilities keeps them. An existing `CAP_SETUID` still allows a change of user, because that is not an execution.
- It does not stop kernel exploits.
- It is not a replacement for `runAsNonRoot`. It makes `runAsNonRoot` hold, because a non-root process can then not climb back through a forgotten `sudo` in the image.

The flag is off by default. An image that relies on a set-user-ID program or on file capabilities would break with it. Most services have neither, and then the field costs nothing.

## User namespaces

Everything so far limits root. A user namespace changes who root is. User IDs in the pod are mapped to different, unprivileged IDs on the node.

`hostUsers: false` requests this. It is **stable and always available since v1.36**, and it is opt-in for each pod.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: web
  namespace: shop
spec:
  hostUsers: false
  containers:
  - name: web
    image: registry.example.com/web:1.4.2
    securityContext:
      allowPrivilegeEscalation: false
      seccompProfile:
        type: RuntimeDefault
```

### What the kernel does

A user namespace has a mapping: "IDs 0 to 65535 in here are IDs N to N+65535 out there". Capabilities belong to a user namespace. A process that is root in the pod holds its capabilities only over objects **owned by** that user namespace, such as the pod's own network and mount namespaces. For anything that belongs to the machine, the kernel asks for the capability in the initial user namespace, and the answer is no.

So `CAP_NET_ADMIN` still configures the pod's interfaces. `CAP_SYS_MODULE` becomes worthless, and `CAP_SYS_ADMIN` is limited to the pod's namespace.

### How the kubelet chooses the range

Derived from `pkg/kubelet/userns/userns_manager.go` and `pkg/kubelet/kubelet_pods.go`:

1. At start, the kubelet looks for a user called `kubelet` (with `getent`) and its subordinate ID ranges (with `getsubids`). If the user or the tool is missing, it uses a default: all IDs, except the first block and the last block of 65536.
2. It divides the range into blocks of `userNamespaces.idsPerPod` IDs (default 65536).
3. For a new pod with `hostUsers: false`, it first checks that the runtime handler reports support for user namespaces. If not, the sandbox is not created, and the pod does not silently run without protection.
4. It picks a free block and writes it to a file named `userns` in the pod's directory, and syncs it to disk. After a kubelet restart it reads those files again, so two pods can never get the same block.
5. It sends the mapping to the runtime for the sandbox, for each container and for each mount.
6. The block is released when the pod is gone.

The invariant is that **no block overlaps with the node's own IDs or with another pod**. The first half protects the node, and the second protects pods from each other. For this reason the kubelet refuses a configured range that starts below 65536, and refuses to start if the range is too small for its `maxPods`.

> [!warning] Drain before you change the range
> The kubelet fails to start if an existing pod's mapping is outside the new range. Drain the node first. DaemonSet pods are not evicted by a drain, so check them separately.

### Idmapped mounts: why volumes still work

A Secret file on the node belongs to user 0. In the pod, node user 0 is not mapped, so the file would seem to belong to `nobody` and would be unreadable. One answer is to change the owner of every file to the mapped ID. KEP-127 records that this was tried and given up because of several limitations. containerd 1.7 still did it for image files, at the cost of a copy for each pod.

The solution is an **ID-mapped mount**. The kernel translates owners at one mount point only. The file on disk still says 0, and through this mount it appears as the pod's root. Nothing on disk changes, so the same volume can be used by pods with and without user namespaces, and `runAsUser` and `fsGroup` keep their meaning.

The price is a hard requirement: **every filesystem in the pod must support ID-mapped mounts**. That includes the image's filesystem, the tmpfs behind Secrets and tokens, and each volume. The documentation lists btrfs, ext4, xfs, fat, tmpfs and overlayfs as supported in Linux 6.3. NFS is not supported.

| Requirement | Version |
|---|---|
| Kernel | 6.3 according to the user namespaces page, 6.5 according to the kernel requirements page. Plan for 6.5 |
| containerd / CRI-O | 2.0 / 1.25 |
| runc / crun | 1.2 / 1.9 (1.13 recommended) |

### What it mitigates, and what not

KEP-127 lists vulnerabilities that user namespaces mitigate completely or partly. They include CVE-2019-5736 (overwriting the node's `runc`), CVE-2021-25741 and CVE-2017-1002101 (reaching node files through volume subpaths) and CVE-2021-30465 (a runc mount race). Several of them share a pattern: a process reaches a file of the node, and then needs to be root to use it. With a user namespace it is an unknown user with no permissions.

It does **not** help against:

- A kernel bug that gives full kernel control. The kernel is still shared.
- Files that are readable or writable by everybody on the node.
- Resource exhaustion, network attacks, or a stolen service account token.

> [!info] A user namespace does not reduce the kernel surface
> Capabilities that work inside the namespace still open kernel code: mounting, network configuration and so on. Giving `SYS_ADMIN` to a pod with `hostUsers: false` is far better than giving it without, but it exposes more code than no `SYS_ADMIN`. Keep seccomp and keep dropping capabilities. (This is my reasoning from the mechanisms above.)

### Limits and interactions

- `hostNetwork`, `hostPID`, `hostIPC` and raw block volumes (`volumeDevices`) are rejected together with `hostUsers: false`. The combination with `hostNetwork` has its own alpha gate, `UserNamespacesHostNetworkSupport`, off by default.
- Only IDs 0 to 65535 exist in the pod by default. A `runAsUser` above that needs a larger `idsPerPod`.
- The Pod Security Standards relax some checks for these pods: `runAsNonRoot` and `runAsUser` at both levels, and `procMount` at `baseline`. Rules on added capabilities are **not** relaxed.
- `procMount: Unmasked`, needed for containers inside containers, is allowed only with `hostUsers: false`.

### Rolling it out

1. Check kernels, runtimes and volume types. Label the nodes that qualify, if they are mixed.
2. Start with stateless pods that run as root and need no host access. They gain the most and need no change.
3. Watch `kubelet_started_user_namespaced_pods_total` and `kubelet_started_user_namespaced_pods_errors_total`.
4. Continue with pods that hold added capabilities. This is the largest gain for each pod.
5. Require the field with an admission policy for namespaces that have passed.

## RuntimeClass

A RuntimeClass is a small cluster-scoped object that maps a name to a **handler**, which is a runtime configuration on the node. It is stable since v1.20.

```yaml
apiVersion: node.k8s.io/v1
kind: RuntimeClass
metadata:
  name: sandboxed
handler: runsc
overhead:
  podFixed:
    cpu: 100m
    memory: 64Mi
scheduling:
  nodeSelector:
    example.com/sandbox: "true"
  tolerations:
  - key: example.com/sandbox
    operator: Exists
    effect: NoSchedule
```

The overhead values here are placeholders. Measure your own.

### From class to runtime

1. A user creates a Pod with `runtimeClassName: sandboxed`.
2. The `RuntimeClass` admission plugin (on by default) reads the class. It copies `overhead.podFixed` to `spec.overhead`, merges the node selector, and adds the tolerations. A conflict in the node selector, or a different `overhead` in the Pod, is refused.
3. The scheduler adds `spec.overhead` to the pod's requests. ResourceQuota counts it too.
4. The kubelet looks up the class, and passes the handler's name to the runtime in the `RunPodSandbox` call. It adds the overhead to the pod's cgroup limits.
5. The runtime starts the shim configured for that handler. In containerd this is a section under `containerd.runtimes`.

```mermaid
flowchart LR
  P["Pod: runtimeClassName"] --> A["RuntimeClass admission: overhead, nodeSelector, tolerations"]
  A --> S["Scheduler: requests + overhead"]
  S --> K["kubelet: handler name"]
  K --> C["containerd runtime table"]
  C --> R["runc: shared kernel"]
  C --> G["runsc: gVisor kernel"]
  C --> V["kata: virtual machine"]
```

Why a separate object, and not a field with the handler's name? The class lets the administrator keep the handler, the overhead and the placement together, and change them without touching workloads. The handler itself is immutable. The changes to the Pod are made once at creation, so a later change of the class does not affect existing pods.

> [!warning] A class is a promise, not a proof
> Nothing in the API says that a handler is a sandbox. The Pod Security Standards state that there is no standard definition of a sandboxed pod. If `scheduling` is missing, every node is assumed to support the class. Restrict who can write RuntimeClasses, and enforce the class with an admission policy for namespaces that need it. If a user can leave out `runtimeClassName`, the pod runs with the default runtime.

## gVisor

gVisor is an **application kernel**. It implements the Linux system call interface in a normal user-space program, written in the memory-safe language Go.

- The **Sentry** is that kernel. It receives every system call of the workload and handles it itself: processes, memory, network stack, signals. No call is passed through to the host.
- The **Gofer** is a separate process that gives access to files.
- `runsc` is the OCI runtime that starts both.

The Sentry needs some host calls to do its work, but only a small, fixed set. It runs behind its own seccomp filter, in an empty mount namespace and in a user namespace with minimal capabilities. An attacker would have to break the Sentry first, and then the host kernel through this narrow interface.

Interception of calls is done by a **platform**. *Systrap* is the default and needs no virtualization, so it works in ordinary cloud machines. *KVM* uses the processor's virtualization support, and is generally slower than Systrap under nested virtualization.

**What it costs**, according to its documentation:

- Raw computation and memory access have no added cost.
- System calls are more expensive, so I/O-heavy programs (databases) and network-heavy ones (load balancers) get slower. CPU-bound services see little or no overhead.
- There is a mostly fixed amount of memory for each sandbox. The project's published charts are old measurements on an old platform, and the page itself says they are not an ideal scenario. Measure your own workload.

**What does not work:**

- Features the Sentry does not implement. `io_uring` is disabled by default, `iptables` and `nftables` are partial, and block device filesystems cannot be mounted inside.
- Custom hardware, except supported NVIDIA GPUs and TPUs.
- cgroup limits **inside** one sandbox are not enforced. The pod as a whole can still be limited from outside.

Google's hosted version, GKE Sandbox, documents further limits (page read 2026-12-28): no seccomp, AppArmor, SELinux or `no_new_privs` settings in sandboxed pods, no privileged containers, no `hostPath`, and no `kubectl port-forward`. These are statements about that product.

**What it does not protect:** hardware side channels, flaws in containerd before the sandbox starts, and everything the workload may legitimately reach. A stolen database password works just as well from a sandbox.

## Kata Containers

Kata runs each pod in a **lightweight virtual machine** with its own Linux kernel. The boundary is hardware virtualization.

```mermaid
flowchart TB
  subgraph H["Node"]
    CD["containerd"] --> SH["containerd-shim-kata-v2"]
    SH --> VMM["Virtual machine monitor (QEMU, Cloud Hypervisor, Firecracker or Dragonball)"]
    subgraph VM["Guest VM, one for each pod"]
      AG["kata-agent"] --> C1["container 1"]
      AG --> C2["container 2"]
      GK["guest kernel"]
    end
    VMM --> VM
  end
```

The shim starts the VM and talks to an agent in it. The agent creates the containers there with ordinary namespaces and cgroups, on the guest's kernel. Image files and volumes reach the guest as a shared filesystem or as block devices. Since version 4.0 the Rust runtime is the default, and the Go runtime is deprecated.

An attacker has to break out of the container, gain control of the guest kernel, and then find a flaw in the virtual machine monitor, a device back end or the host's KVM code. Kata's own threat model names exactly these as the remaining risks. The VMs still share the host kernel's virtualization layer.

**Requirements:** processor virtualization and `/dev/kvm`. In a cloud this means bare-metal machines or nested virtualization.

**Limits**, from the project's documentation:

- No `hostNetwork`. The documentation warns that trying it can damage the host's network setup.
- `volumeMounts.subPath` is not supported.
- A privileged container is privileged in the guest. Passing the host's devices must be switched off in the runtime configuration (`privileged_without_host_devices`).
- `hostPath` works through file sharing, and paths under `/dev` can come from the guest.
- Container seccomp profiles may not be applied in the guest. The Go configuration template has `disable_guest_seccomp`, documented with default `true`. Check your configuration.

### Sizing the overhead

A VM needs memory for its kernel and for the processes around it. Kata's documentation splits the overhead in two:

- **Guest side:** what the VM needs beyond the workload (`overhead_memory`, `overhead_vcpus` in the Kata configuration).
- **Host side:** the shim, the virtual machine monitor and helpers on the node.

`podFixed` must cover **both**. If it is too low, the pod's cgroup limit is too small and the node's OOM (out of memory) killer can hit the VM. The project says that no single value is correct and tells operators to measure. The Rust runtime fixes the size of the VM before the workload starts, so **set CPU and memory limits on every Kata pod**. Without limits the VM gets a default size which the scheduler does not know about.

## Choosing a boundary

| | `runc`, hardened | `runc` + user namespace | gVisor | Kata Containers |
|---|---|---|---|---|
| Kernel the workload talks to | Node | Node | Sentry | Guest |
| Kernel bug reachable from the workload | Yes, if the call is allowed | Yes, if the call is allowed | Only through the Sentry | Only through guest and VMM |
| Memory cost for each pod | None | None | Small | A VM |
| Slowest at | Nothing added | Nothing added | System calls, network, files | Start-up, device I/O (depends on the VMM) |
| Needs virtualization | No | No | No | Yes |
| Compatibility | Full | High, needs idmap filesystems | Subset of Linux | High, but no host access |
| Fits | Your own code | Your own code that needs root | Untrusted code, exposed parsers | Untrusted code that needs a full Linux kernel |

The entries for cost and fit are my summary, not benchmark results.

**Rule of thumb:** harden everything, add user namespaces wherever the platform allows it, and keep sandboxed runtimes for code you do not trust and for services that parse hostile input. gVisor's own guide says it should not be used for every application. For hostile tenants, combine a sandbox with separate node pools ([[11 - Multi-Tenancy]]).

### Confidential containers, in outline

The options above protect the node from the pod. **Confidential Containers** is about the reverse: protecting the pod from the node. It is built on Kata and places the pod's VM in a trusted execution environment (TEE), a processor feature such as AMD SEV-SNP or Intel TDX that encrypts the guest's memory and measures what was started.

- The host, the kubelet, containerd and the control plane are all **untrusted**.
- Images are therefore pulled and unpacked inside the guest, not on the node.
- Before the guest receives a secret, it proves to an outside service (Trustee) that it is genuine hardware running the expected software. This is called attestation.
- A policy inside the guest limits which requests the host may make through the agent.

It does not protect against denial of service, because the host can always refuse to run the pod, and usually not against hardware side channels. It also changes operations: anything that relies on the node looking into the pod needs rethinking. Release v0.24.0 is based on Kata 4.4.0.

## Runtime threat detection, in outline

Prevention fails sometimes. Detection watches what processes do and raises an alert, for example when a web server starts a shell. Both tools below run as a DaemonSet with high privileges and use eBPF.

| | Falco | Tetragon |
|---|---|---|
| Project | CNCF graduated | Part of the Cilium family |
| Source of events | System calls through a kernel driver (modern eBPF by default), plus plugins such as Kubernetes audit logs | eBPF hooks on chosen kernel functions |
| Where rules run | Mostly in user space, on a stream of events | Filters run in the kernel |
| Rules | YAML rules, with a maintained default set | `TracingPolicy` custom resources |
| Can it block? | No, it alerts. Other tools may react | Yes: override a return value, or send a signal |

The limits are the same in kind for both:

- **Events can be lost under load.** An attacker can try to cause that. Falco can report dropped system calls, and Tetragon has metrics such as `tetragon_observer_ringbuf_events_lost_total`. Alert on them.
- **Killing is not preventing.** Tetragon's documentation says that a `SIGKILL` sent during a `write` does not guarantee that the data was not written. Combine it with an override, or prevent the action with the mechanisms above.
- **Root on the node wins.** Tetragon's threat model says that no data from a node with a root-level attacker can be trusted. Send events off the node at once.
- **They are blind in a sandbox.** Host tools do not see the system calls inside gVisor or a Kata guest. gVisor has its own runtime monitoring, which can feed Falco. The GKE documentation states the limit for its sandboxes.
- **The agent is a target.** It is privileged and it knows what you watch for. Protect its configuration and its service account.

A detection is useful only if it is rare and leads to an action. Tight confinement helps: if a container has a read-only root filesystem and no shell, "a shell was started" is a strong signal. Audit logs from the API server cover the other half of the picture ([[12 - Cluster Hardening and Benchmarks]]).

## Worked examples

> [!info] How these examples were built
> All four are illustrative. They are derived from the cited source code and documentation, with invented workloads. Nothing was run on a cluster.

### Example 1: the numbers in a user namespace

The Kubernetes task page shows this output of `cat /proc/self/uid_map` in a pod:

```text
0  833617920      65536
```

1. The columns are: first ID inside, first ID on the node, length.
2. 833617920 / 65536 = 12720 exactly. The pod has block 12720.
3. Root in the pod is node user 833617920. User 1000 is 833617920 + 1000 = 833618920.
4. The default range leaves out the first and the last block: 2^32 / 65536 = 65536 blocks, minus 2 = **65534** usable blocks. The kubelet picks a free one at random, which is why the number is large and not 65536.
5. With `idsPerPod: 1048576` there are 4096 blocks, minus 2 = **4094**, still well above the default of 110 pods on a node.
6. For a configured range and 110 pods, the documentation's entry is `kubelet:65536:7208960`, because 110 × 65536 = 7208960.

Now follow a Secret. The kubelet writes the file as node user 0. The runtime mounts it into the container with the pod's mapping, and `ls -l` in the pod shows root as owner. If the process later reaches the same file through another path on the node, it is user 833617920 there, and the file's mode decides. A Secret readable only by its owner stays closed.

### Example 2: who refuses `mount`?

A root process calls `mount` in four configurations, on an AppArmor node with containerd's default profiles.

| Configuration | Seccomp | Capability check | AppArmor | Result |
|---|---|---|---|---|
| Default pod (no seccomp) | No filter | Fails: no `SYS_ADMIN` | Would also deny | Refused |
| `RuntimeDefault` | Refuses: not in the list | Not reached | Not reached | Refused before any mount code runs |
| `RuntimeDefault` + `SYS_ADMIN` | Allows: the list grew | Passes, for the whole node | Denies `mount` | Refused by one last layer |
| `RuntimeDefault` + `SYS_ADMIN` + `hostUsers: false` | Allows | Passes, only for the pod's namespace | Denies `mount` | Refused, and less is at stake if it were not |

In the third row only one layer is left, and that layer does not exist on a node without AppArmor. The table also explains a common support case: "I added `SYS_ADMIN` and the mount still fails".

### Example 3: overhead arithmetic for Kata

The Deployment `web` has 3 replicas, with requests and limits of 500m CPU and 256 MiB. The values are those of the Kata sizing guide: `overhead_vcpus = 0.5`, `overhead_memory = 128`, and `podFixed` of 600m and 160Mi.

| Quantity | Calculation | Result |
|---|---|---|
| VM memory | 256 + 128 | 384 MiB |
| VM processors | 0.5 + 0.5 | 1 |
| Scheduler request for each pod | 500m + 600m, 256 + 160 | 1100m, 416 MiB |
| Pod cgroup limit | The same sum | 1100m, 416 MiB |
| Left for shim and VMM | 416 − 384 | 32 MiB |
| Three replicas | × 3 | 3300m, 1248 MiB |
| The same without Kata | 3 × 500m, 3 × 256 | 1500m, 768 MiB |

For such a small pod the reservation more than doubles for CPU. For a pod with 4 CPU and 8 GiB, the same overhead adds 15% CPU and about 2% memory. Sandboxing many tiny pods is the expensive case.

### Example 4: an upgrade that strands a pod

A cluster with SELinux goes from v1.36 to v1.38. A normal pod `web-0` with level `s0:c123,c456` and a privileged backup pod share a volume on one node. The CSI driver declares `seLinuxMount: true`.

1. In v1.36 `SELinuxMount` is off. The runtime relabels the files for `web-0`. The privileged pod can read any label. Both run.
2. In v1.38 the backup pod starts first. It sets no `seLinuxOptions`, so the kubelet mounts the volume without a context option.
3. `web-0` arrives and needs `-o context=...c123,c456`. The kubelet sees two different labels for one volume (one of them empty) and refuses, with the conflict event.
4. `web-0` stays in `ContainerCreating` until the backup pod is gone.
5. Setting `seLinuxChangePolicy: Recursive` on `web-0` restores the old behaviour. Set it on both pods, so that the intent is clear and stays correct if the backup pod gets a label later. The warning controller would have named the pair before the upgrade.

## Good practice

- **Set `seccompProfile: RuntimeDefault` in every manifest, and `seccompDefault: true` on every kubelet.** *Documented* recommendation to use the runtime's default. *Rule of thumb* to do both: the field is visible, and the kubelet option catches what was forgotten. Test on a subset of nodes.
- **Drop all capabilities, then add by name.** *Rule of thumb.* Run the test suite with everything dropped. Prefer removing the need, for example a high port, over adding a capability.
- **Use `hostUsers: false` for pods that must be root or need a capability.** *Documented* as a way to run such pods without node privileges. Test each volume type.
- **Do not write custom profiles for everything.** *Documented:* profiles are hard to manage at scale. Begin with your few most exposed services.
- **Treat profiles as code.** *Rule of thumb.* Keep them in version control, review them, give each version a new name, and test them in CI against the image they belong to.
- **Never fix a failure with `privileged: true`.** *Documented* advice is to grant the specific capability instead. Privileged mode removes seccomp, most of the LSM protection and all capability limits together.
- **Measure sandbox overhead before you set it.** *Documented* by Kata. Compare the pod's cgroup usage on the node with the usage inside.
- **Keep kernels, runtimes and sandboxes patched.** *Rule of thumb.* No layer in this file removes the need. A sandbox buys you time.
- **Verify on the node, not in the manifest.** *Rule of thumb.* A field shows intent. `/proc/<pid>/status` shows the result.

A baseline for an ordinary service, combining the above:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: shop
spec:
  replicas: 3
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels:
        app: web
    spec:
      hostUsers: false
      securityContext:
        runAsNonRoot: true
        runAsUser: 10001
        seccompProfile:
          type: RuntimeDefault
      containers:
      - name: web
        image: registry.example.com/web:1.4.2
        securityContext:
          allowPrivilegeEscalation: false
          readOnlyRootFilesystem: true
          capabilities:
            drop: ["ALL"]
```

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Works for months, fails after a base image update with "Operation not permitted" or "Function not implemented" | The new C library or language runtime uses a call the profile lacks | Record again in test. Consider `ENOSYS` as default error |
| `CreateContainerError`, seccomp profile cannot be loaded | The `Localhost` file is missing on this node | Fix distribution. Ship profiles before workloads |
| Same image works on some nodes only | Mixed `seccompDefault`, AppArmor, SELinux or kernel versions | Make nodes uniform, or label them and select |
| Pod `Failed`, reason `AppArmor` | AppArmor is not enabled on the node | Schedule to a suitable node |
| Pod `Pending`, message `apparmor profile not found` | Profile not loaded, or a file path was used instead of the profile's name | Load it, use the name |
| Pod stays in `ContainerCreating` with `conflicting SELinux labels of volume` | Pods with different labels share a volume | `seLinuxChangePolicy: Recursive` on all of them, or one label |
| Start-up takes minutes on a large volume (SELinux) | Recursive relabelling | Set `seLinuxOptions`, use a driver with `seLinuxMount: true` |
| Capability was added, process still refused | Non-root process, or AppArmor or seccomp refuses | Check `CapEff`, then the LSM log |
| `failed to set MOUNT_ATTR_IDMAP` | A filesystem in the pod has no idmap support (NFS, for example) | Other volume type, or no user namespace for this pod |
| Files appear as user 65534 in a `hostUsers: false` pod | Their owner is outside the mapped range | Use IDs within the range, or raise `idsPerPod` |
| Kubelet does not start after an ID range change | Existing pods have mappings outside the new range | Restore the range, drain, change again |
| `RuntimeClass "x" not found` at creation | The class does not exist | Create it first |
| `FailedCreatePodSandBox` with `no runtime for "x" is configured` | The handler is missing in this node's runtime configuration | Configure the node, add `scheduling` to the class |
| Sandboxed pod is OOM-killed though the application is small | `podFixed` is too low, or no memory limit is set | Measure and raise it, set limits |
| Detection shows nothing for a pod | It runs in a sandbox, or events are dropped | Use the sandbox's own monitoring, alert on drops |

## Debugging

### Which layer refused?

Work from the process outwards. The commands need access to the node or a shell in the container.

| Question | Where to look | Meaning |
|---|---|---|
| Which capabilities are effective? | `CapEff` in `/proc/<pid>/status`, decode with `capsh --decode=` | All zeros: none |
| Is a seccomp filter active? | `Seccomp:` in the same file | 0 none, 2 filter |
| Is `no_new_privs` set? | `NoNewPrivs:` in the same file | 1 is set |
| Which AppArmor profile? | `/proc/<pid>/attr/current` | Name and mode, or `unconfined` |
| Which SELinux label? | `ps -eZ` on the node | Type and level |
| Is there a user namespace? | `/proc/<pid>/uid_map` | `0 0 4294967295` means none |
| Which profile did the runtime apply? | `crictl inspect <id>`, the runtime spec part | The generated filter |
| Which kernel answers? | `dmesg` or `uname -a` in the container | gVisor prints its own boot messages |

Then read the kernel or audit log on the node: `type=SECCOMP` (or `type=1326`) lines carry the number of the call, AppArmor denials contain `apparmor="DENIED"`, and SELinux denials contain `avc: denied`. The AppArmor and SELinux markers are general Linux knowledge, not taken from a cited page, and the spacing in real log lines can differ, so search for `DENIED` and `denied`. A refused seccomp call is not always logged, so no log line is not a proof.

A useful experiment in a **test** cluster is to relax exactly one layer: first a log-only seccomp profile, then an AppArmor profile in complain mode. If the failure goes away, you know the layer. Then fix the profile and turn the layer on again.

### Where the docs and the code differ

| Topic | What the docs say (page) | What v1.38.0 does (path) | What it means for you |
|---|---|---|---|
| RuntimeClass does not exist | The pod enters the `Failed` phase (Runtime Class) | The admission plugin refuses the Pod at creation. If the class or the handler is missing later, sandbox creation fails and is retried (`plugin/pkg/admission/runtimeclass/admission.go`, `pkg/kubelet/kuberuntime/kuberuntime_sandbox.go`) | Look for a 403 on the ReplicaSet or Job, or for `FailedCreatePodSandBox` events |
| `overhead` already set in the Pod | The Pod is rejected (Pod Overhead) | Rejected only if it differs from the class (`admission.go`) | Re-creating a Pod from an exported manifest works while the class is unchanged |
| AppArmor profile not loaded | The kubelet rejects the Pod (AppArmor tutorial, prerequisites). The same page later shows it as `Pending` | The kubelet checks only that AppArmor is enabled and the name is not empty (`pkg/security/apparmor/validate.go`). The runtime reports the missing profile | The pod stays `Pending` and recovers once the profile is loaded |
| AppArmor and privileged containers | Privileged containers ignore any profile (Linux kernel security constraints) | containerd v2.4.4 skips only its default profile, and applies a `Localhost` profile (`internal/cri/sputil`) | Behaviour depends on the runtime. Do not rely on either |
| Start and size of a custom ID range | Multiples of 65536, starting at 65536 or above (User Namespaces) | Multiples of `idsPerPod`, starting at `idsPerPod` or above (`pkg/kubelet/userns/userns_manager.go`) | With a larger `idsPerPod`, the documented example range stops the kubelet from starting |
| Minimum kernel for user namespaces | 6.3 (User Namespaces) and 6.5 (Kernel Version Requirements) | The filesystems decide | Plan for 6.5 |
| Maturity of user namespaces | "Early stages of development" (Linux kernel security constraints) | Stable, locked on (`versioned_feature_list.yaml`) | The page is outdated on this point |
| OCI profile with a `Localhost` base | The base takes the place of the runtime default (Linux kernel security constraints, and the API comment) | KEP-6061 describes a merge of all three. The runtime implements it | Test with your runtime before you depend on it |

## Checklist

- [ ] Every workload has an explicit `seccompProfile`, and I know which nodes run with `seccompDefault: true`
- [ ] Containers drop all capabilities, and each added one has a written reason
- [ ] `allowPrivilegeEscalation: false` is set wherever no set-user-ID program is needed
- [ ] I know whether my nodes use AppArmor or SELinux, and have checked it on a running process
- [ ] Custom profiles are versioned, distributed before the workload, and tested with each image update
- [ ] On SELinux nodes, the warning controller shows no volume conflicts
- [ ] Pods that need root or capabilities use `hostUsers: false`, or there is a reason why not
- [ ] RuntimeClasses have `scheduling` and measured `overhead`, and admission enforces them where they are required
- [ ] Untrusted code runs in a sandboxed runtime
- [ ] Runtime alerts leave the node, and dropped events raise an alert

## Try it yourself

You need a throwaway cluster that you can afford to break, with access to a node.

1. **See the filter grow.** Goal: show that a capability changes the seccomp profile. Start two pods with `RuntimeDefault`, one with `SYS_ADMIN` added. Compare the filters the runtime generated. Observe which groups of calls appear.
2. **Find your ID block.** Goal: connect the view in the pod with the view on the node. Start two pods with `hostUsers: false`. Observe their mappings, the owner of their processes on the node, and the owner of a mounted Secret as seen from both sides.
3. **Break a profile on purpose.** Goal: learn the symptoms. Remove one call that your application needs from a copy of a working profile. Observe what the application reports, and what the node's log contains.
4. **Account for a sandbox.** Goal: check the overhead path. Create a RuntimeClass with an `overhead` that uses the default handler. Observe the Pod's `spec.overhead`, the node's allocated resources and the pod's cgroup limit.

## Sources

Kubernetes documentation (kubernetes.io, website source of 2026-12-27):
- "Seccomp and Kubernetes": `/docs/reference/node/seccomp/`; "Restrict a Container's Syscalls with seccomp": `/docs/tutorials/security/seccomp/`
- "Linux kernel security constraints for Pods and containers": `/docs/concepts/security/linux-kernel-security-constraints/`
- "Restrict a Container's Access to Resources with AppArmor": `/docs/tutorials/security/apparmor/`
- "Configure a Security Context for a Pod or Container": `/docs/tasks/configure-pod-container/security-context/`
- "User Namespaces": `/docs/concepts/workloads/pods/user-namespaces/`; "Use a User Namespace With a Pod": `/docs/tasks/configure-pod-container/user-namespaces/`
- "Linux Kernel Version Requirements": `/docs/reference/node/kernel-version-requirements/`
- "Runtime Class": `/docs/concepts/containers/runtime-class/`; "Pod Overhead": `/docs/concepts/scheduling-eviction/pod-overhead/`
- "Pod Security Standards": `/docs/concepts/security/pod-security-standards/`

KEPs: KEP-127 (Support User Namespaces), KEP-585 (RuntimeClass), KEP-688 (Pod Overhead), KEP-1710 (SELinux relabeling using mount options), KEP-2413 (seccomp by default), KEP-2763 (ambient capabilities, provisional), KEP-6061 (OCI artifact security profiles).

Source code and project documentation:
- The GitHub repository `kubernetes/kubernetes` at tag v1.38.0: `pkg/kubelet/kuberuntime/helpers.go`, `security_context.go`, `kuberuntime_sandbox.go` and `kuberuntime_security_profile.go`, `pkg/kubelet/userns/userns_manager.go`, `pkg/kubelet/kubelet_pods.go`, `pkg/security/apparmor/`, `pkg/kubelet/volumemanager/cache/desired_state_of_world.go`, `pkg/controller/volume/selinuxwarning/`, `plugin/pkg/admission/runtimeclass/admission.go`, `pkg/apis/core/validation/validation.go`, `staging/src/k8s.io/pod-security-admission/policy/`, `staging/src/k8s.io/api/core/v1/types.go`, `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`
- The GitHub repository `containerd/containerd` at tag v2.4.4: `contrib/seccomp/seccomp_default.go`, `contrib/apparmor/template.go`, `pkg/oci/spec.go`, `internal/cri/sputil/`, `internal/cri/server/container_create.go`, `docs/cri/config.md`, `docs/user-namespaces/README.md`
- The GitHub repository `opencontainers/runc` at tag v1.6.1: `libcontainer/standard_init_linux.go`, `libcontainer/setns_init_linux.go`, `libcontainer/init_linux.go`
- The GitHub repository `google/gvisor` at tag release-20261228.0: `g3doc/architecture_guide/` (introduction, security, platforms, performance, resources), `g3doc/user_guide/` (compatibility, production, runtime monitoring, containerd quick start)
- "GKE Sandbox" concept page on docs.cloud.google.com, `/kubernetes-engine/docs/concepts/sandbox-pods` (read 2026-12-28)
- The GitHub repository `kata-containers/kata-containers` at tag 4.5.0: `docs/Limitations.md`, `docs/design/architecture_4.0/architecture.md`, `docs/threat-model/threat-model.md`, `docs/installation.md`, `docs/kata-deploy-runtimeclasses.md`, `docs/how-to/how-to-size-sandbox-overhead-runtime-rs.md`, `docs/how-to/privileged.md`, `src/runtime/config/configuration-qemu.toml.in`
- The GitHub repository `confidential-containers/confidential-containers` at tag v0.24.0 (release notes), and the project documentation at confidentialcontainers.org: "Design Overview", "Trust Model for Confidential Containers" (read 2026-12-28)
- The GitHub repository `kubernetes-sigs/security-profiles-operator` at tag v1.1.3: `README.md`, `doc/profiles.md`, `doc/recording.md`
- Falco documentation at falco.org: "The Falco Project", "Kernel Events", "Actions For Dropped System Call Events" (read 2026-12-28)
- The GitHub repository `cilium/tetragon` at tag v1.8.0: `docs/content/en/docs/` (overview, enforcement, threat model)
- Kernel documentation at v7.4: `Documentation/userspace-api/seccomp_filter.rst`, `Documentation/userspace-api/no_new_privs.rst`; Linux man-pages 6.21: `capabilities(7)`, `user_namespaces(7)`, `seccomp(2)`, `mount_setattr(2)`

## Self-check questions

1. A pod sets no `seccompProfile` and no `appArmorProfile`. Which of the two is applied anyway on an AppArmor node with containerd, and why is the other not?
2. Why does adding `CAP_SYS_ADMIN` weaken two layers at once with containerd?
3. A tight custom seccomp profile works with `allowPrivilegeEscalation: false` and fails without it. Explain.
4. Why can an OCI seccomp profile from an untrusted registry not make a pod less safe than the default, while a `Localhost` profile can?
5. Two pods share a volume on a SELinux node. After an upgrade to v1.38 the second one hangs. What happened, and what are two ways to resolve it?
6. A pod with `hostUsers: false` runs as root and escapes to the node's filesystem. What can it do there? Name one class of attack for which the setting would not have helped.
7. Why must `podFixed` be larger than Kata's own guest overhead setting?
8. Your detection tool reports nothing from a gVisor pod. Give two possible reasons.

> [!success]- Answers
> 1. AppArmor. When no profile is given, containerd applies its default AppArmor profile. For seccomp the kubelet sends `Unconfined` explicitly, unless `seccompDefault` is true.
> 2. The capability check passes for a large group of actions, and containerd's generated seccomp profile adds the matching calls (mount, `unshare`, `setns`, `bpf` and others) when the capability is in the bounding set.
> 3. Without `no_new_privs`, runc must load the filter before it drops capabilities and switches user, so its own calls are filtered too. With the flag it loads the filter last.
> 4. The runtime merges an OCI profile with a base and allows only what both allow. A `Localhost` profile replaces the default completely.
> 5. Since v1.37 the kubelet mounts eligible volumes with one SELinux label for each node. A second pod with another label must wait. Use the same label for both, or set `seLinuxChangePolicy: Recursive` on both.
> 6. It acts as an unprivileged user with an ID that owns nothing on the node, so it can use only what everybody may use. It would not have helped against a kernel exploit, a stolen token, or resource exhaustion.
> 7. `podFixed` must cover the guest's overhead and also the shim, the virtual machine monitor and helpers on the node, which run outside the VM but within the pod's budget.
> 8. The system calls are handled by the Sentry, so host-level tools do not see them. Or events were dropped, or the agent is not running on that node.

**Next:** [[08 - Secrets Management and Encryption at Rest]]
