#kubernetes #operations

# Node Operating System, Kernel and Runtime Setup

> [!abstract] What you will learn
> - Which kernel version and which kernel options a node needs, what kubeadm really checks, and which checks only warn.
> - What each important kernel setting does, why Kubernetes or a plugin needs it, who sets it, and how to check it.
> - Which settings the kubelet and kube-proxy change by themselves when they start, and when they do not.
> - The arithmetic for the connection tracking table, inotify instances and process IDs on a dense node.
> - How systemd, the cgroup driver and the kubelet share one cgroup tree, and where to put your own unit changes.
> - What happens with swap, and what breaks when clocks disagree.
> - How to size `kubeReserved` and `systemReserved`, with three published formulas side by side.
> - How general-purpose and container-optimised operating systems differ, how a node configures itself at first boot, and whether to upgrade or replace it.

## Summary

Kubernetes does not contain an operating system. It expects each node to offer a Linux kernel with certain features, a container runtime, and an init system that keeps the kubelet running. Most distributions are close to ready. The problems come from the remaining gap: a kernel limit that is fine for a laptop and too small for 100 pods, a setting that a hardening script turns back, or a clock that drifts.

Four groups can change a kernel setting on a node, and most confusion comes from not knowing which one did:

1. **The distribution**, through files in `/usr/lib/sysctl.d` and the kernel's own defaults.
2. **You**, through files in `/etc/sysctl.d`, an image build or a first-boot script.
3. **The kubelet and kube-proxy**, once, each time they start.
4. **A network plugin or another privileged pod**, at any time.

There is no controller that keeps these settings at a desired value. The last writer wins. This is the main difference from everything else in Kubernetes, and the reason why the best place for node settings is an image that you rebuild, not a machine that you repair.

```mermaid
flowchart TB
  A["Kernel: version, build options, defaults"] --> B["Distribution: modules and sysctl.d files"]
  B --> C["You: image, /etc files, first boot"]
  C --> D["Container runtime starts"]
  D --> E["kubelet starts: checks cgroups and swap, sets 6 kernel settings"]
  E --> F["kube-proxy starts: raises conntrack limits"]
  E --> G["Network plugin starts: its own settings and modules"]
```

A sysctl is a kernel setting that you can read and write at run time, as a file under `/proc/sys` or with the `sysctl` command. `net.ipv4.ip_forward` and `/proc/sys/net/ipv4/ip_forward` are the same thing.

This file describes Kubernetes v1.38.0. Kernel defaults are from the kernel documentation read on 2026-12-28 and from single files of the Linux source at tag v7.3, which are listed under Sources. Other chapters of this book cite Linux v7.4. That version was not read for this chapter, so every kernel statement here is a statement about v7.3. The runtime itself is described in [[04 - Container Runtimes - CRI, containerd and runc]], and the kernel concepts behind containers in [[02 - Containers from First Principles]].

## The kernel

### Which version

There is no single minimum. The documentation says that kubeadm supports long-term kernels, and then lists a minimum for each feature. Distributions often add newer features to an older version number, so the number alone does not prove that a feature is missing.

| Feature | Kernel | Source of the number |
|---|---|---|
| cgroup version 2, recommended | 5.8 | "About cgroup v2" |
| cgroup version 2, recommended by kubeadm's check | 5.10 | `k8s.io/system-validators` v1.12.1 |
| kube-proxy in `nftables` mode | 5.13, and `nft` 1.0.1 | "Linux Kernel Version Requirements" |
| Recursive read-only mounts | 5.12 | The same page |
| Memory throttling with `memory.high` (Memory QoS) | 5.9. Older kernels can hang in an endless reclaim loop | `pkg/util/kernel/constants.go` |
| Pressure stall information (PSI) | 4.20, with `CONFIG_PSI=y`. Some distributions also need the boot parameter `psi=1` | "Linux Kernel Version Requirements" |
| Memory-backed volumes that never go to swap (`noswap`) | 6.3 in the documentation, 6.4 in the code | See the differences table |
| Pods with their own user namespace | 6.3 or 6.5, depending on the page | See the differences table |
| Cilium 1.20 | 5.10 | Cilium's system requirements |
| Calico's eBPF data plane | 5.10, with 6.6 for all eBPF features | Calico's documentation, read 2026-12-28 |
| systemd 263 | 5.10 at least, 5.14 recommended | systemd's `README` |

eBPF is a way to load small, verified programs into the kernel. nftables is the successor of iptables for packet rules. Both are explained in [[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]] and [[05 - kube-proxy and the Service Data Plane]].

Read this table as a decision: with a 6.6 or newer kernel, every row is satisfied. That is a good lower limit for new nodes (rule of thumb, derived from the table).

**A supported kernel is also one that gets fixes.** On 2026-12-28 kernel.org lists 6.18, 6.12, 6.6 and 6.1 as maintained long-term kernels, and marks 5.15 and 5.10 as end of life. kubeadm still accepts 5.4, 5.10 and 5.15. For it, "supported" means "known to work", not "still patched". If your distribution maintains its own kernel, its support dates count, not those of kernel.org.

### What kubeadm checks

kubeadm runs its `SystemVerification` check before `init` and `join`. It uses the library `k8s.io/system-validators`. The result depends on the kind of finding:

| Finding | Result |
|---|---|
| Kernel version is not 5.4, 5.10, 5.15 or any version from 6.0 up | **Warning**: `kernel release ... is unsupported` |
| A required build option is missing | **Error**: `unexpected kernel config: ...` |
| An optional build option is missing | Nothing visible, unless another check fails (derived, see below) |
| A required cgroup controller is missing | **Error**: `missing required cgroups: ...` |
| An optional cgroup controller is missing (`hugetlb`, `io`) | **Warning** |
| The host uses cgroup version 1, kubelet 1.35 or newer | **Error** |
| No kernel configuration file can be found | **Error**: `failed to parse kernel config: ...` |

The build options are the choices made when the kernel was compiled. A value of `y` (built in) or `m` (module) passes.

| Group | Options, without the prefix `CONFIG_` |
|---|---|
| Required | `NAMESPACES`, `NET_NS`, `PID_NS`, `IPC_NS`, `UTS_NS`, `CPUSETS`, `MEMCG`, `INET`, `EXT4_FS`, `PROC_FS`, `NETFILTER_XT_TARGET_REDIRECT`, `NETFILTER_XT_MATCH_COMMENT`, `FAIR_GROUP_SCHED` |
| Required with cgroup version 2 | `CGROUPS`, `CGROUP_BPF`, `CGROUP_PIDS`, `CGROUP_SCHED` |
| Optional | `OVERLAY_FS`, `AUFS_FS`, `BLK_DEV_DM`, `CFS_BANDWIDTH`, `SECCOMP`, `SECCOMP_FILTER`, `CGROUP_HUGETLB` |

Three things are easy to miss:

- **"Optional" is optional for the check, not for you.** Without `CFS_BANDWIDTH` there are no CPU limits. Without `SECCOMP_FILTER` there are no seccomp profiles. Without `OVERLAY_FS` the usual image storage of the runtime does not work.
- **You do not see the optional findings.** kubeadm collects the detailed report in a buffer and prints it only if the check fails (derived from `SystemVerificationCheck` in `cmd/kubeadm/app/preflight/checks.go`). Check these options yourself on a custom kernel.
- **The option for a module says only that the module was built.** On minimal images the module can be in a separate package that is not installed.

The check looks for the configuration in `/proc/config.gz`, `/boot/config-<version>` and seven other places. If none exists, it tries to load the module `configs`. On an image that ships no configuration, the documented way is to skip the check (`--ignore-preflight-errors=SystemVerification`) if you know that the kernel has the features. You then also lose the cgroup checks.

What kubeadm does **not** check: `br_netfilter`, connection tracking, inotify, process ID limits, file descriptors, the clock, and everything a network plugin needs. The complete preflight list is in [[02 - Building a Cluster with kubeadm]].

### cgroup version 2 is no longer a choice

A control group (cgroup) is the kernel object that limits and measures a group of processes. Version 2 has one tree for all resources. Kubernetes deprecated version 1 in v1.35.

- **The kubelet** refuses to start on a version 1 host. `failCgroupV1` is `true` by default. The message is `kubelet is configured to not run on a host using cgroup v1`.
- **systemd** removed support for version 1 in release 258. A distribution with that release or a newer one cannot offer version 1.
- **Flatcar** removed it with Stable 4230.2.0.

Setting `failCgroupV1: false` gains some time and nothing else. Check a node with `stat -fc %T /sys/fs/cgroup/`: `cgroup2fs` means version 2, `tmpfs` means version 1. The kubelet also reports the version in the metric `kubelet_cgroup_version` (alpha).

Software that reads cgroup files directly must know version 2. The documentation names old Java and Node.js versions and monitoring agents as the usual victims. A runtime that does not find its memory limit sizes its heap for the whole node and is killed.

### Kernel modules

A module is a part of the kernel that is loaded when needed. Many load themselves. These matter because a setting or a feature can be missing until they are loaded:

| Module | Why | Who loads it |
|---|---|---|
| `overlay` | OverlayFS, the usual way to join image layers | containerd's own service file runs `modprobe overlay` before it starts |
| `nf_conntrack` | Connection tracking. Its settings exist only after loading | Usually a side effect of firewall rules. Load it explicitly, see below |
| `br_netfilter` | Shows bridged packets to iptables. Needed by many bridge-based plugins | You, or the plugin |
| `nf_tables`, or `ip_vs` and related | kube-proxy in `nftables` mode, or in the deprecated `ipvs` mode | Check with `lsmod` after kube-proxy has started. kubeadm's kube-proxy pod mounts `/lib/modules` from the node for this |

Name the modules you depend on in a file under `/etc/modules-load.d`, so that systemd loads them at boot:

```text
# /etc/modules-load.d/kubernetes.conf
overlay
nf_conntrack
br_netfilter
```

This also solves an ordering problem. systemd applies the sysctl files early in the boot. A setting whose module is not yet loaded does not exist at that moment and is skipped. The `sysctl.d(5)` manual page recommends `modules-load.d`, because those modules are loaded before the settings are applied.

> [!warning] Leave out `br_netfilter` if your plugin does not need it
> The kernel documentation calls it a legacy feature that is scheduled for removal. A plugin that routes every packet does not need it. Follow your plugin's documentation. The mechanism is explained in [[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]].

### Security modules, in outline

Two features need kernel support that you should check once per image:

- **seccomp** filters system calls. It needs `CONFIG_SECCOMP` and `CONFIG_SECCOMP_FILTER`. Localhost profiles are files that must exist on every node where such a pod can run.
- **AppArmor** and **SELinux** restrict files and capabilities. The kernel uses the one that the distribution enables. For AppArmor, `/sys/module/apparmor/parameters/enabled` must contain `Y`, and a profile must be loaded on the node. The scheduler does not know which node has which profile.

The Kubernetes installation page tells users of Red Hat-based systems to set SELinux to permissive. It also says that you can keep it on if you know how to configure it. Container-optimised systems with SELinux do exactly that. Details are in [[07 - Sandboxing and Runtime Security]].

For pods with their own **user namespace** (`hostUsers: false`), the filesystems under `/var/lib/kubelet/pods` and of all volumes must support idmap mounts, a way to translate file owners at mount time. If you want to choose the ID range yourself, the node needs a user named `kubelet`, the programs `getsubids` and `getent`, and one line in `/etc/subuid` and in `/etc/subgid`. For 110 pods the documentation's line is `kubelet:65536:7208960`, because 110 x 65,536 = 7,208,960. If `getent` is missing, kubeadm warns, because the kubelet would then use its default range without telling you.

## The kernel settings that matter

### Who changes them, and when

**The kubelet** sets six settings, once, when it starts (`setupKernelTunables` in `pkg/kubelet/cm/container_manager_linux.go`). For each one it reads the value, and if it is not the expected one, it writes it.

| Setting | Kubelet wants | Kernel default | Changes something? |
|---|---|---|---|
| `vm.overcommit_memory` | 1 | 0 | Yes |
| `vm.panic_on_oom` | 0 | 0 | Only if somebody changed it |
| `kernel.panic` | 10 | 0 unless the kernel was built otherwise | Yes |
| `kernel.panic_on_oops` | 1 | Depends on the build | Often |
| `kernel.keys.root_maxkeys` | 1,000,000 | 1,000,000 | Only if somebody changed it |
| `kernel.keys.root_maxbytes` | 25,000,000 | 25,000,000 | Only if somebody changed it |

With `protectKernelDefaults: true` it changes nothing. If a value differs, it fails to start with `invalid kernel flag: vm/overcommit_memory, expected value: 1, actual value: 0`. This is for nodes whose settings belong to somebody else, such as an image build. The kubelet then becomes a check instead of a writer. It is also a common reason why a hardened node does not come up: set the six values first ([[12 - Cluster Hardening and Benchmarks]]).

**kube-proxy** raises the connection tracking limits when it starts, and never lowers `nf_conntrack_max`. In `iptables` mode it also sets `net.ipv4.conf.all.route_localnet=1`, unless you turn off node ports on localhost. In `ipvs` mode it sets several more, including `ip_forward`.

**kubeadm** writes no kernel settings. It only checks forwarding.

**Neither the kubelet nor kube-proxy looks again.** If you run `sysctl --system` later and a file says `vm.overcommit_memory=0`, the value is 0 until the kubelet restarts (derived from the call in `setupNode`). So write the kubelet's values into your own files too. Then every writer writes the same value, and the order does not matter.

### What each setting does and why

**Forwarding: `net.ipv4.ip_forward` and `net.ipv6.conf.*.forwarding`.** By default Linux drops a packet that arrives on one interface and is addressed to a machine behind another. A node must pass such packets between its network card and the interfaces of its pods, so it must act as a router. Two side effects are documented by the kernel:

- A change of `ip_forward` **resets other IPv4 settings** to their defaults for hosts or for routers. Set it first and tune per-interface settings afterwards.
- With IPv6 forwarding on, an interface with `accept_ra=1` ignores router advertisements. A node that learned its default route this way loses it. Set `accept_ra=2` on that interface, or use static routes. Talos sets 2 among its defaults.

kubeadm checks `/proc/sys/net/ipv4/ip_forward` and, for IPv6, `/proc/sys/net/ipv6/conf/default/forwarding`. The first character must be `1`.

**Bridged traffic: `net.bridge.bridge-nf-call-iptables` and `...-ip6tables`.** With `br_netfilter` loaded and the value 1, packets that cross a Linux bridge also pass the iptables rules. Without this, a reply between two pods on the same bridge never meets the translation that a Service needs. The module sets 1 when it is loaded. Check it anyway: the example in the `sysctl.d(5)` manual page sets it to 0, and people copy it.

**Connection tracking: `nf_conntrack_max` and the hash size.** The kernel remembers every connection that it translates. `nf_conntrack_max` is the largest number of entries. When it is reached and no old entry can be dropped, the kernel drops the *new* packet and logs `nf_conntrack: table full, dropping packet`. The hash size (`nf_conntrack_buckets`, or `/sys/module/nf_conntrack/parameters/hashsize`) is the number of buckets in which entries are looked up. Too few buckets do not lose packets. They make each lookup slower. The kernel's default is one entry per bucket, up to 262,144 buckets.

**inotify: `fs.inotify.max_user_instances` and `max_user_watches`.** inotify tells a program when a file changes. An instance is one open notification channel, and a watch is one watched file or directory. Log collectors, configuration reloaders, the kubelet and `kubectl logs -f` all use it. The limits count **per user**, not per container. Section "inotify on a dense node" shows why this is the first limit that a full node reaches.

**Process IDs: `kernel.pid_max` and `kernel.threads-max`.** Every thread uses a process ID (PID). `pid_max` is the highest number, `threads-max` the highest count. The kubelet takes the smaller one as the node's capacity. If they run out, no process can start, including `ssh` and the kubelet's helpers. The kernel's default for `pid_max` is 32,768, or 1,024 per possible CPU if that is more. systemd raises it to 4,194,304. `threads-max` is set at boot so that thread stacks fit into one eighth of the memory.

**Memory maps: `vm.max_map_count`.** The largest number of memory areas that one process may have. The default is 65,530. Kubernetes does not need more, but software that maps many files does. Elasticsearch documents 1,048,576 as its recommended value. It applies to the whole machine and cannot be set in a pod's `securityContext`. So it belongs in the node image, or on a labelled group of nodes.

**Overcommit: `vm.overcommit_memory`.** Programs often reserve much more address space than they use. With 0 the kernel refuses obvious excess, with 1 it never refuses, and with 2 it refuses everything above a computed limit. The kubelet sets 1. The consequence (my summary): memory is limited where it is *used*, by cgroup limits and eviction, and not where it is *requested*. With 2, one pod with a large reservation could make allocations fail in all others.

**After a failure: `vm.panic_on_oom`, `kernel.panic`, `kernel.panic_on_oops`.** If memory runs out, the kernel should kill a process, not stop the machine. The kernel documentation warns that `panic_on_oom=2` stops the whole system even for an out-of-memory event inside one cgroup, so one pod at its limit would take down the node. For a real kernel fault (an *oops*) the kubelet wants the opposite: stop at once and restart after 10 seconds. A node that is gone is a case that Kubernetes handles. A node that continues in a damaged state is not.

**Kernel keys: `kernel.keys.root_maxkeys`, `root_maxbytes`.** The kernel stores small secrets, called keys, per user. The comment in the source says that Docker created a new key per container. All of them belong to root, so a low quota would stop new containers.

**File descriptors: `fs.file-max`, `fs.nr_open` and `RLIMIT_NOFILE`.** The first is the limit for the machine, the second the highest limit that a process can ask for, and the third the limit of one process. systemd raises the first two to the maximum at boot, so on a systemd machine only the third matters:

- The kubelet raises its own limit to `maxOpenFiles`, by default 1,000,000.
- A container inherits the limit of the runtime. containerd 2.x removed `LimitNOFILE` from its service file, so containers get systemd's default: 1,024 soft and 524,288 hard. The soft limit is the one that applies. A program may raise it up to the hard limit by itself, and many do. One that does not fails with `too many open files` at about 1,024.

### The same settings as a reference table

"Namespaced" tells you whether each pod can have its own value. If the answer is no, one value holds for all pods on the machine.

| Setting | Kernel default | Who sets it on a node | Namespaced |
|---|---|---|---|
| `net.ipv4.ip_forward` | 0 | You. Many plugins and `ipvs` mode also set it | Yes, network |
| `net.ipv6.conf.default.forwarding` | 0 | You, or the plugin | Yes, network |
| `net.bridge.bridge-nf-call-iptables` | 1, once `br_netfilter` is loaded | You, or the plugin | Yes, network |
| `net.ipv4.conf.all.route_localnet` | 0 | kube-proxy, `iptables` mode | Yes, network |
| `net.netfilter.nf_conntrack_max` | Same as the number of buckets. 262,144 above 4 GiB of memory | kube-proxy raises it | **No.** Pods see it but cannot write it |
| `nf_conntrack_buckets`, `hashsize` | Memory / 16,384 / 8, at least 1,024. 65,536 above 1 GiB, 262,144 above 4 GiB | kube-proxy raises it | No |
| `net.netfilter.nf_conntrack_tcp_timeout_established` | 432,000 s (5 days) | kube-proxy: 86,400 s | Yes, network |
| `net.netfilter.nf_conntrack_tcp_timeout_close_wait` | 60 s | kube-proxy: 3,600 s | Yes, network |
| `fs.inotify.max_user_instances` | 128 | You | No, per user |
| `fs.inotify.max_user_watches` | 1% of memory, between 8,192 and 1,048,576 | You, if needed | No, per user |
| `kernel.pid_max` | 32,768, or 1,024 per CPU | systemd: 4,194,304 | Since Linux 6.14 per PID namespace. Kubernetes does not offer it to pods |
| `kernel.threads-max` | From the size of memory | Nobody, normally | No |
| `vm.max_map_count` | 65,530 | You, for software that asks | No |
| `vm.overcommit_memory` | 0 | kubelet: 1 | No |
| `vm.panic_on_oom` | 0 | kubelet: 0 | No |
| `kernel.panic` | 0 | kubelet: 10 | No |
| `kernel.panic_on_oops` | From the build | kubelet: 1 | No |
| `kernel.keys.root_maxkeys` | 1,000,000 | kubelet: the same | No |
| `fs.file-max`, `fs.nr_open` | From memory; 1,048,576 | systemd: the maximum | No |

To check any of them, run `sysctl <name>` on the node. For a pod's view, read the file under `/proc/sys` inside the pod.

> [!info] Two of these values were read from the kernel source
> The kernel documentation gives a simpler rule for the hash size and no default for `pid_max`, for the inotify limits or for the key quotas. The values above are from Linux v7.3 (`net/netfilter/nf_conntrack_core.c`, `kernel/pid.c`, `fs/notify/inotify/inotify_user.c`, `security/keys/key.c`). An older kernel or a distribution can differ. The command above is the authority for your node.

### A file for a node

This is an example for the settings above, not a list to copy blindly. Leave out what your nodes do not need.

```text
# /etc/sysctl.d/90-kubernetes.conf
net.ipv4.ip_forward = 1
net.bridge.bridge-nf-call-iptables = 1
net.bridge.bridge-nf-call-ip6tables = 1
fs.inotify.max_user_instances = 8192
fs.inotify.max_user_watches = 524288
vm.overcommit_memory = 1
vm.panic_on_oom = 0
kernel.panic = 10
kernel.panic_on_oops = 1
```

The files in all `sysctl.d` directories are sorted by name together, and for one setting the last file wins. A file called `99-hardening.conf` with `net.ipv4.ip_forward = 0` therefore beats this one. `systemd-analyze cat-config sysctl.d` prints all files in their final order.

### Settings for pods instead of nodes

A pod can set namespaced settings in `securityContext.sysctls`. Kubernetes calls a small list *safe* and allows it everywhere. The others need `allowedUnsafeSysctls` on the kubelet. The kubelet can also apply defaults to every pod on a node with `defaultPodSysctls` (gate `DefaultPodSysctls`, beta and on by default since v1.38). It accepts only settings that it knows to be namespaced, and skips those whose Linux namespace the pod shares with the host.

Use this for values such as `net.core.somaxconn` or TCP buffer sizes. A new network namespace does not take all of its values from the node, so a value in the node's `/etc/sysctl.d` may never reach a pod. Test inside a pod. The pod side is covered in [[06 - Pod Security - Security Contexts and Pod Security Standards]].

## systemd, cgroups and the service units

### One tree, one writer for each part

systemd is the init system of most distributions. It is also the manager of the cgroup tree. Its rule is that every cgroup has exactly **one writer**. A second program that changes the same part of the tree can have its values overwritten or can remove what systemd set up.

A *slice* is systemd's name for a group in that tree. The name shows the position: `kubepods-burstable.slice` is inside `kubepods.slice`. A *service* and a *scope* hold the processes. A normal node has three groups at the top:

```text
/sys/fs/cgroup
├── system.slice        sshd, journald, usually containerd and the kubelet
├── user.slice          login sessions
└── kubepods.slice      all pods, created by the kubelet
```

The **cgroup driver** decides how the kubelet and the runtime take part. With the `systemd` driver they ask systemd to create slices and scopes. With `cgroupfs` they write to the tree directly and become a second manager. The documentation recommends the `systemd` driver when systemd is the init system and with cgroup version 2, and reports nodes that became unstable under pressure otherwise.

In v1.38 you set the driver **in the runtime**. The kubelet asks for it and ignores its own `cgroupDriver` if it gets an answer. containerd's built-in default is not `systemd`, so set `SystemdCgroup = true` in its configuration. Do this in the image, before the node joins. The documentation advises to replace a node rather than change its driver. The details are in [[04 - Container Runtimes - CRI, containerd and runc]], and the full tree with its values in [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]].

### What the packaged units contain, and why

containerd v2.4.4 ships a service file with these lines. Each one protects running pods:

| Line | Meaning |
|---|---|
| `Delegate=yes` | systemd leaves the cgroups below this service to containerd |
| `KillMode=process` | Stopping the service kills only the daemon, not the shims, so containers survive a restart |
| `TasksMax=infinity` | No limit on processes and threads for this service |
| `OOMScoreAdjust=-999` | The kernel kills almost anything else first when memory runs out |
| `Restart=always` | systemd starts it again after a crash |

If you write your own unit for a runtime, keep the first three.

The kubelet's packaged unit is small: `Restart=always`, `RestartSec=10`, no start limit, and a start after the network is online. It sets no `TasksMax`, so systemd's default applies: 15% of the smallest of `pid_max`, `threads-max` and the root cgroup's limit. That is plenty with systemd's own `pid_max`, and 4,915 with the kernel default of 32,768.

### Changing a unit without losing the change

A *drop-in* is a small file that adds to a unit or overrides it. Packages own the files under `/usr/lib/systemd/system`. Your changes belong under `/etc/systemd/system/<unit>.d/`, and a package upgrade does not touch them. The kubeadm package uses the same method: `/usr/lib/systemd/system/kubelet.service.d/10-kubeadm.conf` adds the paths of the kubeconfig and configuration files.

This drop-in moves the kubelet to its own slice and turns on the watchdog:

```ini
# /etc/systemd/system/kubelet.service.d/20-local.conf
[Service]
Slice=runtime.slice
WatchdogSec=30s
```

`systemctl daemon-reload` and a restart of the kubelet apply it. `systemctl cat kubelet` shows the unit with all drop-ins. Put kubelet *settings* in its configuration file and not here ([[01 - The Kubelet - Architecture and the Sync Loop]]).

`runtime.slice` for the kubelet and the runtime is the documentation's example. It separates them from `sshd` and the rest, which is a precondition for enforcing `kubeReserved`. The kubelet does not create the slice. If you name it in `kubeReservedCgroup` and it does not exist when enforcement is on, the kubelet fails to start.

### The kubelet watchdog

`Restart=always` helps only if the kubelet exits. A kubelet that hangs keeps running. With `WatchdogSec` set, systemd expects a sign of life and kills the process if none comes.

1. The kubelet reads the interval from systemd at start. It must be longer than one second, or the kubelet fails to start.
2. Every half interval it runs its own health checks. One of them is the sync loop, the main loop that starts and stops pods.
3. If all pass, it sends `WATCHDOG=1`. If one fails, it logs the reason and sends nothing.
4. After a full interval without a signal, systemd kills the kubelet and starts it again. Running containers are not affected, because they are not in the kubelet's cgroup.

The sync loop check fails only after five minutes without an iteration (`SyncLoopHealthCheck`). So a stuck loop is repaired after about five and a half minutes with a 30 s watchdog, while a frozen process is repaired after 30 s (derived). The feature is off until you set `WatchdogSec`. There is no feature gate to set in v1.38. The documentation suggests about 15 seconds and shows 30 in its example.

## Swap

Swap is disk space to which the kernel can move memory pages. It makes memory cheaper and slower, and it makes behaviour less predictable. By default the kubelet **does not start** if `/proc/swaps` lists a swap device: `running with swap on is not supported, please disable swap or set --fail-swap-on flag to false`. kubeadm only warns about it.

If you want swap, you need `failSwapOn: false`, cgroup version 2, and a decision about pods in `memorySwap.swapBehavior`:

| Value | Effect on pods |
|---|---|
| `NoSwap` (default) | No pod uses swap. The system daemons, including the kubelet, can |
| `LimitedSwap` | Containers of Burstable pods get a share in proportion to their memory request |
| `WorkloadControlledSwap` | Only containers with `resources.limits.swap`. Alpha in v1.38, off, needs the gate of the same name |

With `LimitedSwap` the share is:

*container swap limit = memory request / node memory x node swap*

The kubelet hands it to the runtime, which writes it into `memory.swap.max` of the container. Excluded are Guaranteed and BestEffort pods, critical pods, and containers whose memory request equals their limit. The documentation gives the reasons: BestEffort pods say nothing about their memory, so no safe share can be computed, and Guaranteed pods expect memory that is available at once.

What to consider before you turn it on:

- **The scheduler ignores swap.** Use a label and a taint for these nodes.
- **Secrets can reach the disk.** Secret volumes live in memory. On a new enough kernel the kubelet mounts them with `noswap`. On an older one it tries, and if that fails it records the event `PossibleMemoryBackedVolumesOnDisk`. The memory of the *processes* can be swapped in any case. The documentation recommends encrypted swap.
- **System daemons can become slow.** The documentation advises `memory.swap.max=0` for the system slice and a priority for its disk access (`io.latency`).
- **Control plane nodes should not have swap.** This is the project's recommendation.
- **Eviction needs a different threshold.** The documentation recommends a memory threshold slightly below `vm.min_free_kbytes`. If the kubelet evicts before the kernel begins to swap, the swap is never used.

A node image can turn on swap without your knowledge, for example as compressed memory (zram). Look at `/proc/swaps`, not at `/etc/fstab`.

## Time

Nodes exchange certificates, tokens and Leases with time stamps in them. Run a time synchronisation service on every machine, and alert on its offset. The client library's documentation calls clock synchronisation "highly recommended".

How much error is tolerated differs a lot:

| Mechanism | What it compares | Tolerance |
|---|---|---|
| Certificates (TLS) | The validity period with the clock of the machine that verifies | kubeadm and the built-in signers set the start 5 minutes into the past. A machine that is more than 5 minutes behind rejects a brand-new certificate |
| Service account tokens | Token times, written by one API server, with the clock of the API server that verifies | 1 minute |
| Leader election | Only local observations. The time stamps of others are not trusted | Any constant offset. A clock that runs much *faster* or slower is a problem |
| Node heartbeats | The controller notes with its own clock when the Lease changed | Any constant offset of the node |
| etcd | Leases and elections use local timers. Members compare their clocks for monitoring | Logs `prober found high clock drift` above 1 s |
| `minReadySeconds` in a DaemonSet | Node time with control plane time | None. The rollout may misjudge progress |
| Clean-up of finished Jobs (TTL) | Time stamps in the Job with the controller's clock | None. A Job can be deleted at the wrong time |
| CronJobs | The schedule with the controller's clock | None. Runs start at the wrong time |

(Certificates: `cmd/kubeadm/app/constants/constants.go` and `pkg/controller/certificates/signer/signer.go`. Tokens: `pkg/serviceaccount/claims.go`. Leader election: the package comment in `client-go/tools/leaderelection`. Heartbeats: derived from `pkg/controller/nodelifecycle/node_lifecycle_controller.go`. etcd: `server/etcdserver/api/rafthttp/probing_status.go` at v3.7.3.)

The design is visible in the table. Mechanisms that decide who is alive avoid foreign clocks. Mechanisms that decide who is trusted cannot, because a certificate carries absolute times.

**The typical failure is a new or resumed machine.** A virtual machine that was suspended, or a server with an empty clock battery, starts with the wrong time. If the kubelet starts before the clock is corrected, the join fails with `x509: certificate has expired or is not yet valid`. Let the bootstrap wait for synchronisation. On systemd machines, order the unit after `time-sync.target`. This works only if a service is active that waits for the synchronisation. systemd's manual warns that the target is otherwise reached too early.

**Correct slowly on running nodes.** A clock that jumps forward can make valid credentials expire. Time services can slew, which means changing the speed of the clock a little instead of its value. Allow a jump only at boot. (Rule of thumb. To test it, look at the configuration of your time service for its step threshold.)

## Reserving resources for the node itself

### What is subtracted

The kubelet, the runtime, `sshd` and the kernel need CPU and memory too. By default nothing is reserved for them except the eviction threshold, and the scheduler hands out the whole machine. The formula, from the documentation:

*allocatable = capacity - `kubeReserved` - `systemReserved` - hard eviction threshold (- pre-allocated huge pages, for memory)*

| Setting | For |
|---|---|
| `kubeReserved` | Kubernetes daemons outside pods: the kubelet and the runtime with its shims |
| `systemReserved` | The operating system: `sshd`, `journald`, login sessions, and kernel memory |
| `evictionHard` | Space in which the kubelet can react |

DaemonSet pods are **not** part of this. They are pods with their own requests.

Each reservation can contain `cpu`, `memory`, `ephemeral-storage`, `pid` and huge pages. How they are enforced, and why the CPU reservation is only a weight, is in [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]].

### There is no official formula for the amount

Kubernetes documents how to subtract, but not how much. It says only that `kubeReserved` is typically a function of pod density. The kubelet has no automatic mode in v1.38. The well-known formulas come from cloud providers, who tuned them for their own images. They are **rules of thumb** for you:

| | GKE (page read 2026-12-28) | EKS node image (`amazon-eks-ami`, tag v20261220) | AKS 1.29 and later (page read 2026-12-28) |
|---|---|---|---|
| CPU | 6% of the first core, 1% of the second, 0.5% of the next two, 0.25% of the rest. At most 1 core in recent versions | The same percentages, without the limit | A table: 100m for 2 cores, 140m for 4, 180m for 8, 260m for 16 |
| Memory | The smaller of a) and b). a) 25% of the first 4 GiB, 20% of the next 4, 10% of the next 8, 6% of the next 112, 2% above. b) 15 MiB x maximum pods + 500 MiB (700 MiB for Ubuntu) | 11 MiB x maximum pods + 255 MiB | The smaller of 20 MB x maximum pods + 50 MB, and 25% of memory |
| Hard eviction for memory | 100 MiB | | 100 MiB |

Older GKE versions use only a). The change is instructive. All three now count **pods**, not gigabytes. The reason (my summary): each pod costs a shim process and some work in the kubelet, whether the machine has 32 GiB or 512.

For a node with 16 CPUs, 64 GiB and 110 pods the results are:

| | CPU | Memory |
|---|---|---|
| GKE a), older versions | 60 + 10 + 10 + 30 = 110m | 1 + 0.8 + 0.8 + 2.88 = 5.48 GiB |
| GKE b), newer versions | 110m | 15 x 110 + 500 = 2,150 MiB |
| EKS image | 110m | 11 x 110 + 255 = 1,465 MiB |
| AKS | 260m | 20 x 110 + 50 = 2,250 MB |

### Measure, then set

1. **Start with a pod-based formula.** For a node that you build yourself, take the higher end.
2. **Run a node at its real density** for at least one full cycle of your load, including deployments and image pulls. Those are the peaks.
3. **Read the peaks.** With cgroup version 2, `memory.peak` and `memory.current` of `system.slice`, or of `runtime.slice` if you separated it, show the daemons. `/proc/meminfo` shows kernel memory that belongs to nobody: `SUnreclaim`, `PageTables` and `KernelStack`.
4. **Add a margin** and set the values per node type, because the same number is wrong for 4 GiB and for 256 GiB.
5. **Enforce in steps.** The documentation's order: `pods` first, then the compressible part (CPU) of both reservations, then memory for `kubeReserved`, and memory for `systemReserved` only if you must. An enforced limit that is too low kills `sshd` or the runtime.

A complete example for the 16 CPU node, with `kubepods` as the only enforced group:

```yaml
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
maxPods: 110
podPidsLimit: 4096
kubeReserved:
  cpu: 200m
  memory: 2Gi
  ephemeral-storage: 5Gi
  pid: "2000"
systemReserved:
  cpu: 200m
  memory: 1Gi
  ephemeral-storage: 5Gi
  pid: "1000"
evictionHard:
  memory.available: 500Mi
  nodefs.available: 10%
  nodefs.inodesFree: 5%
  imagefs.available: 15%
  imagefs.inodesFree: 5%
enforceNodeAllocatable:
  - pods
```

All five eviction signals are listed on purpose. If you set only one, the others have no threshold.

> [!warning] Capacity can change with the kernel
> Memory capacity is `MemTotal` of the running kernel, not the installed memory. The documentation warns that a kernel update can change it by a large amount. On a node that is packed to its last mebibyte, pods can then fail the kubelet's admission check after the reboot.

## Operating systems for nodes

### Two philosophies

**A general-purpose distribution** has a package manager, a shell and thousands of optional packages. You can change anything at any time. So can everybody else, and after a year no two nodes are equal.

**A container-optimised, or immutable, system** ships as one image. The system partition is read-only, there is no package manager, and an update replaces the whole image. If the new one does not boot, the old one is still there. You give up the freedom to install a tool on the host. In return, the version of the image tells you exactly what runs on the node.

| | General purpose: Debian 13.8 | Flatcar Container Linux, Stable 4757.2.6 | Bottlerocket v1.72.0 | Talos Linux v1.15.0 |
|---|---|---|---|---|
| Kernel | 6.12 series | 6.12.122 | 6.1, 6.12 or 6.18, by variant | 7.3.10 |
| Init system | systemd | systemd | systemd | Its own (`machined`) |
| Access | SSH and a shell | SSH and a shell | No shell and no SSH on the host. A control container, and an optional admin container | No shell. Only an API (`talosctl`) |
| Configuration | Any tool, often cloud-init | Ignition at first boot | Settings through an API or user data in TOML | One declarative machine configuration, through the API |
| Kubernetes version | You install packages | You add it: as a system extension image or as binaries | Part of the image. One *variant* per minor version | Installed and upgraded through the Talos API. v1.15 supports 1.33 to 1.38 |
| Update | Packages, then a reboot for the kernel | Written to the passive `/usr` partition, active after a reboot | Whole image, written to the second partition set | Whole image, A-B scheme |
| Rollback | By hand | The previous partition | Automatic if the boot fails, or by command | Automatic if the boot fails, or by command |
| Protection of the system | As you build it | Read-only `/usr` | Read-only root checked by dm-verity, `/etc` in memory, SELinux enforcing | Immutable file system, API with mutual TLS |

(From each project's documentation and repository at the stated version, read 2026-12-28. dm-verity is a kernel feature that checks every block of a disk against a signed tree of hashes.)

Notes for the choice:

- **Kubernetes 1.38 support differs.** Talos v1.15.0 installs 1.38.0 by default. The newest Bottlerocket variants are for 1.37.
- **Bottlerocket names its targets:** Amazon EKS and ECS, and VMware. Bare metal variants for Kubernetes are no longer supported.
- **Talos is more than an operating system.** It also builds the control plane, so it replaces kubeadm ([[10 - Cluster Lifecycle Tools and Distributions]]).
- **Automatic reboots need coordination.** Flatcar's default reboot manager does not know Kubernetes. Its documentation recommends the Flatcar Linux Update Operator, and also names kured. Bottlerocket has an update operator. Talos cordons and drains the node itself during an upgrade.
- **Host agents must fit.** Anything that you install on the host today must become a DaemonSet, or be available as an extension. On Bottlerocket a DaemonSet that runs a shell script *on the host* fails, because the host has no shell.
- **Debugging changes.** Plan it before an incident. `kubectl debug node/<name>` brings its own tools in a container and needs no shell on the host, but it needs a working kubelet.

### What each system sets for you

The settings from the tables above differ between images. Two examples from the source:

| Setting | EKS node image (AL2023, v20261220) | Talos v1.15.0 |
|---|---|---|
| `net.ipv4.ip_forward`, `bridge-nf-call-iptables` | 1 and 1 | 1 and 1 |
| `net.ipv4.ip_local_reserved_ports` | Ports of the kubelet, kube-proxy and AWS add-ons | Its two API ports |
| `fs.inotify.max_user_instances` | 8,192 | 8,192 |
| `fs.inotify.max_user_watches` | 524,288 | Kernel default |
| `kernel.pid_max` | 4,194,304 | 262,144 |
| `vm.max_map_count` | 524,288 | Kernel default |
| `vm.overcommit_memory`, `kernel.panic` | 1 and 10 | 1 and 10 |

Two lessons:

- Both projects chose 8,192 inotify instances. That supports the claim that 128 is too low.
- **Reserved ports** solve a rare and confusing failure. A process that asks for any free port can receive one that a daemon on the host network needs later, for example 10250. That daemon then cannot start. `net.ipv4.ip_local_reserved_ports` keeps such ports out of automatic assignment. It matters for ports inside `net.ipv4.ip_local_port_range`, by default 32768 to 60999, or in a wider range if you have set one.

## Node images and first boot

### What to bake in and what to decide at boot

An image is a snapshot from which many nodes start. Divide the work like this:

| In the image | At first boot | Never in the image |
|---|---|---|
| Kernel, modules file, sysctl file | Hostname and node name | The kubelet's certificate and `kubelet.conf` |
| Runtime and its configuration | API server address and cluster CA | Anything else in `/var/lib/kubelet` |
| kubelet, CNI base plugins, `crictl` | A short-lived join credential | `/etc/machine-id`, SSH host keys |
| Large images that every node needs | Node labels, taints, reservations for this size | Join tokens |

The last column causes subtle errors. A cloned node that keeps the kubelet's credentials acts as the *same* node as its twin. The documentation also requires a unique hostname, MAC address and `product_uuid` per machine, and warns that cloned virtual machines may share them.

Baking more makes a node start faster and with fewer dependencies. An image that installs packages at boot fails on the day when the package server does. That day is often the day when you need new nodes.

### cloud-init and Ignition

Both read a configuration that the platform hands to the machine, usually called *user data*. They follow different ideas:

| | cloud-init 26.2.1 | Ignition v2.28.0 |
|---|---|---|
| Used by | Most general-purpose cloud images | Flatcar, Fedora CoreOS and relatives |
| Runs | In five stages on every boot. Some work only once per instance | Once, in the first boot, before the real system starts (in the initramfs) |
| Content | Settings, package lists and scripts | A declaration of disks, files, users and units. No scripts |
| On an error | The machine may come up half configured | The boot fails: "the machine specified or no machine at all" |
| Later change | Possible, but only some parts run again | Replace the machine |

**How cloud-init knows that it is the first boot.** It stores the instance ID, and compares it with the ID that the platform reports. A different ID means a new instance. If it is configured to trust the stored value (`manual_cache_clean: true`), a machine started from a captured image believes that it has already been set up, and skips the steps that should make it join.

**When scripts run.** Package installation and your scripts run in the last stage. The kubelet's unit may have started long before and be in its restart loop. That is normal, as long as the script finally writes its files.

> [!warning] User data is not a safe place for secrets
> Ignition's documentation advises against secrets in its configuration, because software on the machine, including software in a container, can often read it from the platform's metadata service. A join token in user data is therefore visible to pods, unless you block their access to that service. Use short-lived tokens, or an identity that the cloud attests. The attack path is in [[01 - The Kubernetes Threat Model and Attack Paths]].

## Upgrading the kernel, the runtime and the system

### In place or replace

| | In place | Replace |
|---|---|---|
| Method | Drain, upgrade packages or image, reboot, uncordon | Add a node from the new image, drain and delete the old one |
| Spare capacity | One batch of nodes is missing | One batch of nodes is extra |
| State of the node | History remains, differences add up | Every node equals the image |
| Rollback | Old kernel in the boot menu, old packages, or the second partition | Start nodes from the old image |
| Local data | Stays | Lost. Pods with local volumes cannot move |
| Fits | Hardware, few nodes, large local disks | Clouds, virtual machines, node autoscalers |

The Kubernetes documentation recommends replacement for one case, a changed cgroup driver, if you have the automation. I extend it to all changes that touch the ground under running pods: cgroup driver, storage driver of the runtime, major version of the distribution (rule of thumb).

With an autoscaler, replacement is a configuration change. Karpenter calls a node with an outdated image *drifted* and replaces it within a budget ([[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]]).

### The order for one node

```mermaid
flowchart LR
  A["Cordon"] --> B["Drain"]
  B --> C["Wait until volumes are detached"]
  C --> D["Upgrade kernel, runtime or image"]
  D --> E["Reboot"]
  E --> F["Node Ready, checks pass"]
  F --> G["Uncordon"]
```

- **A new kernel is active only after a reboot.** `uname -r` shows the running one. A list of installed packages does not. Compare `status.nodeInfo.kernelVersion` of your Node objects.
- **A new runtime reaches a pod only when the pod is created again.** A restart of containerd leaves old shims in place. So drain for this too.
- **The kubelet has its own rules.** It must never be newer than the API server ([[06 - Upgrades, Version Skew and API Deprecations]]). Keep it out of unattended system upgrades. The installation page excludes the Kubernetes packages from normal upgrades for this reason.
- **Unattended upgrades of security fixes need staggering, and unattended reboots need a coordinator.** A package update can restart a host daemon without a reboot. In one published incident an automatic security update restarted `systemd-networkd` on most nodes within the same default hour, and that restart removed the routing rules of the network plugin ([[03 - Failure Case Studies]]). So either let fixes reach the nodes in stages, with different time windows per group, or switch the automatic channel off and ship fixes through the image (rule of thumb, from that incident). Two control plane nodes that reboot at the same moment can cost the etcd quorum. Let one coordinator serialise the reboots.
- **Start with one node per type.** A kernel changes the network path, eBPF programs and storage at once. Leave real load on the first node for a day before you continue (rule of thumb).

## Worked examples

> [!info] How these examples were built
> All numbers are illustrative. They are computed from the formulas in the v1.38.0 source, the kernel source v7.3 and the cited pages. Nothing was measured or captured on a cluster.

### Example 1: the connection tracking table

kube-proxy computes a target from its configuration (`getConntrackMax` in `pkg/proxy/conntrack/sysctls.go`):

*target = the larger of `min` (131,072) and (`maxPerCore` (32,768) x CPUs, at most 1,048,576)*

It then acts only upwards: it writes `nf_conntrack_max` if the present value is smaller, and it sets the hash size to target / 4 if the present hash size is smaller. The kernel itself starts with 262,144 for both on a machine with more than 4 GiB. Together:

| CPUs, more than 4 GiB | kube-proxy's target | Resulting maximum | Buckets wanted | Resulting buckets | Average chain when full |
|---|---|---|---|---|---|
| 4 | 131,072 | **262,144** (kernel) | 32,768 | 262,144 | 2 |
| 8 | 262,144 | 262,144 | 65,536 | 262,144 | 2 |
| 16 | 524,288 | 524,288 | 131,072 | 262,144 | 4 |
| 32 | 1,048,576 | 1,048,576 | 262,144 | 262,144 | 8 |
| 64 | 1,048,576 (cap) | 1,048,576 | 262,144 | 262,144 | 8 |

The chain length is 2 x entries / buckets, because the kernel stores each connection twice, once per direction. So with default settings and more than 4 GiB of memory, kube-proxy leaves the size alone on a node with up to 8 CPUs, and never changes the number of buckets. (It still changes the two TCP timeouts.)

**Is the maximum enough?** An entry stays after the connection has ended. A closed TCP connection stays in the table for 120 s in the state `TIME_WAIT`. If a node opens and closes connections at a constant rate, the table is full at:

- 262,144 / 120 s = about 2,180 new connections per second
- 1,048,576 / 120 s = about 8,740 per second

A busy ingress node can reach the first number. For UDP, such as DNS without a local cache, count 30 s per lookup.

**What does it cost?** The buckets need 8 bytes each: 262,144 x 8 = 2 MiB, always. Entries use memory only while they exist. If one entry takes 256 bytes (an assumption, read the object size of `nf_conntrack` in `/proc/slabinfo`), a full table of 1,048,576 entries takes 256 MiB of kernel memory. That belongs in `systemReserved`.

**To go higher** than the cap, set `min` in kube-proxy's configuration or the sysctl on the node. Raise the buckets too, so that the chains stay short:

```yaml
apiVersion: kubeproxy.config.k8s.io/v1alpha1
kind: KubeProxyConfiguration
conntrack:
  min: 2097152
```

Here kube-proxy sets the maximum to 2,097,152 and the hash size to 524,288. If you want to own both values, set `maxPerCore: 0`. kube-proxy then leaves them alone.

### Example 2: inotify on a dense node

A node runs 110 pods. In each, one process watches its configuration. In 40 of them a second one follows a log file. All of them run as user 0. The host's own daemons, also user 0, use 20 instances.

- Instances: 110 + 40 + 20 = **170**. The default limit is **128**.

The limit counts per user of the *host*. Root in one container and root in another are the same user 0 if the pods have no user namespace of their own. So 110 isolated pods share 128 instances, and the pod that asks for the 129th gets `EMFILE`, which programs print as `too many open files`. The affected pod is simply the one that started last. It works on an emptier node.

Pods with `hostUsers: false` do not help here. The kernel charges an instance to the user inside the namespace *and* to the user who created the namespace, which for a runtime that runs as root is user 0 again (derived from `inc_ucount` in `kernel/ucount.c` and `create_user_ns` in `kernel/user_namespace.c`, Linux v7.3). Pods that run under *different* host user IDs count separately.

- Watches: the default is 1% of memory divided by the cost of one watch. If one watch costs 1,280 bytes (an assumption, it depends on the kernel build), a 64 GiB node gets 64 GiB / 100 / 1,280 = about **537,000**, and an 8 GiB node about 67,000.

One log collector that watches a few thousand files is far from that. A development tool that watches a source tree is not. So on current kernels raise the *instances* first. The often copied value of 524,288 watches comes from a time when the default was 8,192.

### Example 3: process IDs

The node has 64 GiB and 16 CPUs. A thread stack on x86-64 has 16 KiB.

- `threads-max` = 64 GiB / (8 x 16 KiB) = **524,288** (slightly less in practice, because the kernel counts only free memory at boot)
- `pid_max` = 4,194,304 with systemd's setting
- Capacity for the kubelet = the smaller one = 524,288

With `pid: "2000"` and `pid: "1000"` reserved, the `kubepods` cgroup may use 521,288. With `podPidsLimit: 4096`, 110 pods can use at most 110 x 4,096 = 450,560. The sum fits. No pod and no group of pods can take the last process ID from `sshd`.

The same node without systemd's setting has `pid_max` = the larger of 32,768 and 16 x 1,024 = 32,768. Now the pods share 29,768, which is 270 threads per pod. One Java service can need more. If `podPidsLimit` stays at 4,096, eight pods can use up everything. This is why the documentation advises to raise a low `pid_max`.

### Example 4: allocatable for the 16 CPU node

Installed memory is 64 GiB. Assume that `MemTotal` shows 63 GiB (64,512 MiB). With the configuration from the reservation section:

| Resource | Capacity | kube | system | Eviction | Allocatable |
|---|---|---|---|---|---|
| CPU | 16,000m | 200m | 200m | - | **15,600m** |
| Memory | 64,512 MiB | 2,048 | 1,024 | 500 | **60,940 MiB** |
| Disk, 200 GiB | 200 GiB | 5 | 5 | 20 (10%) | **170 GiB** |

The scheduler places pods with up to 60,940 MiB of requests. The hard limit of `kubepods` is 61,440 MiB, 500 more. In this gap the kubelet evicts before the kernel kills.

Compare the reservation with its cost: 3 GiB of 63 is 4.8%. On a 4 GiB node the same values would take 75%. This is why reservations belong to a node type and not to a cluster.

### Example 5: LimitedSwap

A node has 64 GiB of memory and 16 GiB of swap. A Burstable pod has one container with a request of 4 GiB and a limit of 8 GiB.

- Share: 4 / 64 = 6.25%
- Swap limit: 0.0625 x 16 GiB = **1 GiB**, written to `memory.swap.max`

The container can use up to 8 GiB of memory and 1 GiB of swap. If its request were also 8 GiB, equal to the limit, it would get no swap at all.

### Example 6: a kernel update with and without a drain

A node is rebooted for a new kernel. The reboot takes 3 minutes. The timers are from [[05 - Node Lifecycle, Heartbeats and Failure Handling]].

| Time | Without a drain | With a drain first |
|---|---|---|
| 0 s | All containers stop. Requests to them fail | No application pods are left. Replacements run elsewhere |
| 40 to 60 s | The node becomes `Unknown`. Its pods are marked not ready and leave the Services | The node becomes `Unknown`. Nobody notices |
| 180 s | The kubelet starts the same pods again on the same node | The node is `Ready` and still cordoned |
| Later | - | Uncordon |

Without a drain nothing is evicted, because eviction would start only after about 340 s. So the pods come back, and it looks harmless. But for 40 to 60 s clients were sent to dead addresses. Graceful node shutdown shortens that gap if it is configured ([[10 - Disruptions, Eviction and Graceful Shutdown]]). Only a drain respects PodDisruptionBudgets.

For a pool of 60 nodes at 8 minutes per node and 3 nodes at a time, plan 60 / 3 x 8 = 160 minutes.

## Good practice

- **Treat the node as a product with a version.** Rule of thumb: put the kernel, modules, sysctls and the runtime configuration in an image, and record its version as a node label. To test it, build a node from the image and compare `sysctl -a` with a node that is a year old.
- **Use a maintained kernel, 6.6 or newer for new nodes.** Rule of thumb, derived from the version table. Check the support dates of your distribution.
- **Write the kubelet's six values into your own files.** Rule of thumb: then no writer can disagree. To test it, set `protectKernelDefaults: true` on one node. If the kubelet starts, your files are complete.
- **Raise `fs.inotify.max_user_instances` before you raise the pod density.** Rule of thumb, supported by two node images. To test it, count the open instances on your fullest node (see Debugging).
- **Set `podPidsLimit` and reserve process IDs.** Documented in "Process ID Limits And Reservations". The default is no limit.
- **Reserve resources on every node type.** Documented as a recommendation. Start with `pods` enforcement and tighten in the documented order.
- **Use the `systemd` driver on systemd hosts.** Documented. Set it in the runtime.
- **Run time synchronisation and alert on the offset.** The client library recommends it. An alert at 1 s is far below every tolerance in the table and equal to etcd's own warning (rule of thumb).
- **Do not repair nodes by hand.** Rule of thumb: fix the image and replace the node. To test it, delete a random node every month and watch the replacement join.
- **Keep node-level settings out of privileged DaemonSets if you can.** Documented as one possible way. But the setting is missing until the pod has run, so other pods can start before it (my reasoning). If you must do it, let the DaemonSet remove a taint when it is done.
- **Run the node conformance test for a home-made image.** Documented: it checks that a node meets the minimum requirements.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| kubelet exits: `running with swap on is not supported...` | Swap is on, often through zram or after a reboot | Turn it off permanently, or set `failSwapOn: false` and a behaviour |
| kubelet exits: `kubelet is configured to not run on a host using cgroup v1` | Old distribution, or a boot parameter that selects version 1 | Boot with version 2, or upgrade the distribution |
| kubelet exits: `invalid kernel flag: ...` | `protectKernelDefaults: true` and a different value | Set the six values in `/etc/sysctl.d` |
| `kubeadm` error: `/proc/sys/net/ipv4/ip_forward contents are not set to 1` | Forwarding is off, or a later file turns it off | `systemd-analyze cat-config sysctl.d`, then fix the last writer |
| Everything worked until the reboot, now pods cannot reach other nodes | A sysctl was set by hand only, or its module was not loaded in time | Files in `sysctl.d` and `modules-load.d` |
| IPv6 default route disappears after forwarding is enabled | `accept_ra=1` with forwarding | `accept_ra=2`, or a static route |
| `too many open files` in one pod, only on full nodes | inotify instances of user 0 are used up | Raise `fs.inotify.max_user_instances` |
| `too many open files` in one program, on every node, at about 1,024 files | Soft limit of the container | Raise it in the program, or the runtime's limit |
| New connections time out at random, kernel log has `nf_conntrack: table full` | Too many tracked connections | Raise the maximum. Reuse connections. Use a node-local DNS cache |
| kube-proxy exits: `could not set conntrack parameters from kube-proxy configuration` | The setting does not exist because the module is not loaded, or `/proc` or `/sys` is read-only | Load `nf_conntrack` at boot. In a nested node set `maxPerCore: 0` and the timeouts to 0 |
| `fork: Resource temporarily unavailable` in one pod | `podPidsLimit` | Find the thread leak, or raise the limit |
| The same message in an SSH session | The node has no process IDs left | Raise `pid_max`, set `podPidsLimit`, reserve `pid` |
| A database does not start and names `vm.max_map_count` | The default of 65,530 | Set it in the image of the nodes that run it |
| A new node does not join: `x509: certificate has expired or is not yet valid` | Its clock is wrong | Synchronise before the kubelet starts |
| Tokens are refused at random with several API servers: `service account token is not valid yet` | The clocks of the API servers differ by more than a minute | Synchronise the control plane |
| A cloned node replaces its twin in `kubectl get nodes` | The image contains the kubelet's identity | Clean `/var/lib/kubelet`, machine ID and hostname in the image build |
| `kubelet` or `containerd` is killed when the node is full | No reservations, or an enforced one that is too low | Size them from measured peaks |

## Debugging

### Compare the node with what you expect

Work from the bottom to the top: kernel, modules, settings, cgroups, runtime, kubelet, clock.

```text
uname -r                                          # running kernel
zgrep CONFIG_SECCOMP /proc/config.gz              # a build option, or grep in /boot/config-$(uname -r)
stat -fc %T /sys/fs/cgroup/                       # cgroup2fs
cat /sys/fs/cgroup/cgroup.controllers             # must contain cpu cpuset memory pids
lsmod | grep -E 'overlay|br_netfilter|nf_conntrack'
sysctl net.ipv4.ip_forward vm.overcommit_memory kernel.pid_max fs.inotify.max_user_instances
systemd-analyze cat-config sysctl.d               # which file sets what, in order
cat /proc/swaps                                   # one header line only: no swap
systemctl cat kubelet containerd                  # units with their drop-ins
crictl runtime-config                             # cgroup driver that the kubelet receives
timedatectl                                       # is the clock synchronised?
```

From outside the node, `kubectl get nodes -o wide` shows the kernel, the operating system image and the runtime version of all nodes. One node that differs is often the one with the problem.

### Measure how close you are to a limit

```text
# Connection tracking: used and maximum
sysctl net.netfilter.nf_conntrack_count net.netfilter.nf_conntrack_max

# Open inotify instances on the machine
find /proc/[0-9]*/fd -lname 'anon_inode:inotify' 2>/dev/null | wc -l

# Threads: the number after the slash in the fourth field
cat /proc/loadavg

# Process IDs of all pods: used and maximum
cat /sys/fs/cgroup/kubepods.slice/pids.current /sys/fs/cgroup/kubepods.slice/pids.max

# Memory of the host daemons: now and the highest value
cat /sys/fs/cgroup/system.slice/memory.current /sys/fs/cgroup/system.slice/memory.peak
```

The inotify command needs root to see all processes. It counts file descriptors, so an instance that two processes share is counted twice.

### Who changed this setting?

There is no record of the writer. Narrow it down:

1. Compare with the kernel default from the table and with the files (`systemd-analyze cat-config`).
2. If the value is one of the kubelet's or kube-proxy's, look into their logs. kube-proxy writes `Set sysctl` with the name and value. The kubelet writes `Updating kernel flag` at verbosity 2.
3. If it matches nothing, look for a privileged pod or a network plugin. Set the value back and watch when it changes again.

### Where the docs and the code differ

| Topic | What the docs say (page) | What v1.38.0 does (path) | What it means for you |
|---|---|---|---|
| Unsupported kernel version in kubeadm | "This check fails if the kernel version is not supported" ("Installing kubeadm") | It only warns. Missing build options and cgroups are errors (`validators/kernel_validator.go` in `k8s.io/system-validators` v1.12.1) | Read the warnings of `kubeadm init`. An old kernel does not stop it |
| Kernel for `noswap` | 6.3 ("Linux Kernel Version Requirements", "Swap memory management") | From 6.4 it is assumed. Below, the kubelet tries a mount and looks at the result (`pkg/util/kernel/constants.go`, `pkg/kubelet/util/swap/swap_util.go`) | None on most kernels. The test finds the truth |
| Kernel for user namespaces | 6.5 ("Linux Kernel Version Requirements") and 6.3 ("User Namespaces") | I found no version check in `pkg/kubelet/userns`. The runtime and the filesystems decide | Use 6.6 or newer and test with one pod |
| Skipping the kernel check for `nftables` | Option `nftables.skipKernelVersionCheck` ("Linux Kernel Version Requirements") | The field does not exist. The environment variable is `KUBE_PROXY_NFTABLES_SKIP_KERNEL_VERSION_CHECK` (`pkg/proxy/nftables/supported.go`) | The option has no effect |
| Kernel for cgroup version 2 | 5.8 or later ("About cgroup v2") | kubeadm's note recommends 5.10. Without the root `cpu.stat` file of 5.8 the kubelet logs a warning and continues (`pkg/kubelet/kubelet_linux.go`) | Use a current long-term kernel |
| Size of the connection tracking table | Maximum per core, no upper limit named (kube-proxy reference) | Capped at 1,048,576 unless `min` is higher (`pkg/proxy/conntrack/sysctls.go`) | Above 32 CPUs, raise `min` |
| Watchdog feature gate | Beta (feature gate page `SystemdWatchdog`) | The gate is gone. The feature is always available and needs only `WatchdogSec` (`pkg/kubelet/watchdog`) | Do not set the gate. An unknown gate stops the kubelet |
| Swap available to pods | "Some swap memory may be reserved for system use" ("Swap memory management") | The code uses the whole swap capacity of the machine (`pkg/kubelet/kuberuntime/kuberuntime_container_linux.go`) | Compute with the full size |

## Checklist

- [ ] The kernel is maintained, is 6.6 or newer or has the features I need, and I know its end of support.
- [ ] `stat -fc %T /sys/fs/cgroup/` prints `cgroup2fs`.
- [ ] Modules are listed in `/etc/modules-load.d`, settings in `/etc/sysctl.d`, and both survive a reboot.
- [ ] No later file turns off forwarding.
- [ ] The kubelet's six values are in my own files.
- [ ] inotify instances, process IDs and the connection tracking table fit the planned pod density, with numbers.
- [ ] The runtime uses the `systemd` driver.
- [ ] Swap is off, or on by decision with a behaviour and encrypted.
- [ ] All machines synchronise their clocks before the kubelet starts, and an alert watches the offset.
- [ ] `kubeReserved`, `systemReserved`, `podPidsLimit` and all eviction thresholds are set per node type.
- [ ] The image contains no node identity and no join token.
- [ ] A new kernel or runtime reaches all nodes by a repeatable process with a drain, one failure domain at a time.

## Try it yourself

You need a throwaway cluster that you can afford to break, with access to one node.

1. **Find the inotify limit.** Set a low number of instances on one node, then schedule many pods that each open one. Observe which pod fails and what its log says. Predict the number first.
2. **See who wins.** Set `vm.overcommit_memory` to 0 on a running node. Observe the value before and after a restart of the kubelet. Then repeat it with `protectKernelDefaults: true`.
3. **Measure a reservation.** Fill a node with small pods up to its maximum and record the peak memory of the host daemons. Compare the result with the four formulas in this file.
4. **Trace a first boot.** Start a new node from an image and write down the time of each step until the node is `Ready`. Find the longest step and decide whether it belongs in the image.

## Sources

Kubernetes documentation (v1.38, kubernetes.io):

- Linux Kernel Version Requirements: /docs/reference/node/kernel-version-requirements/
- Container Runtimes: /docs/setup/production-environment/container-runtimes/
- About cgroup v2: /docs/concepts/architecture/cgroups/
- Installing kubeadm: /docs/setup/production-environment/tools/kubeadm/install-kubeadm/
- Configuring each kubelet in your cluster using kubeadm: /docs/setup/production-environment/tools/kubeadm/kubelet-integration/
- Reserve Compute Resources for System Daemons: /docs/tasks/administer-cluster/reserve-compute-resources/
- Process ID Limits And Reservations: /docs/concepts/policy/pid-limiting/
- Swap memory management: /docs/concepts/cluster-administration/swap-memory-management/
- Linux Node Swap Behaviors: /docs/reference/node/swap-behavior/
- Kubelet Systemd Watchdog: /docs/reference/node/systemd-watchdog/
- Using sysctls in a Kubernetes Cluster: /docs/tasks/administer-cluster/sysctl-cluster/
- User Namespaces: /docs/concepts/workloads/pods/user-namespaces/
- Restrict a Container's Access to Resources with AppArmor: /docs/tutorials/security/apparmor/
- What Happens After A Node Restart: /docs/reference/node/what-happens-on-restart/
- Validate node setup: /docs/setup/best-practices/node-conformance/
- Kubelet Configuration (v1beta1): /docs/reference/config-api/kubelet-config.v1beta1/
- kube-proxy: /docs/reference/command-line-tools-reference/kube-proxy/
- Clean-up of finished Jobs and Perform a Rolling Update on a DaemonSet (notes on clock skew): /docs/concepts/workloads/controllers/ttlafterfinished/ and /docs/tasks/manage-daemon/update-daemon-set/

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `cmd/kubeadm/app/preflight/checks.go`, `checks_linux.go`; `vendor/k8s.io/system-validators/validators`
- `pkg/kubelet/cm/container_manager_linux.go`, `staging/src/k8s.io/component-helpers/node/util/sysctl/sysctl.go`
- `pkg/proxy/conntrack/sysctls.go`, `pkg/proxy/apis/config/v1alpha1/defaults.go`, `pkg/proxy/iptables/proxier.go`, `pkg/proxy/ipvs/proxier.go`, `pkg/proxy/nftables/supported.go`
- `pkg/util/kernel/constants.go`, `pkg/kubelet/util/swap/swap_util.go`, `pkg/kubelet/stats/pidlimit/pidlimit_linux.go`, `pkg/kubelet/watchdog/watchdog_linux.go`

Linux and systemd:

- Kernel documentation at docs.kernel.org, read 2026-12-28: `admin-guide/sysctl` (vm, kernel, fs), `networking/ip-sysctl`, `networking/nf_conntrack-sysctl`, `networking/bridge`, `admin-guide/cgroup-v2`
- The GitHub repository `torvalds/linux` at tag v7.3: `net/netfilter/nf_conntrack_core.c`, `net/netfilter/nf_conntrack_standalone.c`, `net/bridge/br_netfilter_hooks.c`, `kernel/pid.c`, `kernel/fork.c`, `kernel/ucount.c`, `kernel/user_namespace.c`, `fs/notify/inotify/inotify_user.c`, `security/keys/key.c`
- kernel.org, list of releases, read 2026-12-28
- The GitHub repository `systemd/systemd` at tag v263: `NEWS`, `README`, `sysctl.d/50-pid-max.conf`, `docs/CGROUP_DELEGATION.md`, manual pages `systemd.slice`, `systemd.exec`, `systemd-system.conf`, `systemd.special`; manual page `sysctl.d(5)` at man7.org

Other projects:

- The GitHub repository `containerd/containerd` at tag v2.4.4, `containerd.service`, `docs/containerd-2.0.md`; `kubernetes/release` at tag v0.24.1, `cmd/krel/templates/latest`
- The GitHub repository `etcd-io/etcd` at tag v3.7.3, `server/etcdserver/api/rafthttp/probing_status.go`
- Bottlerocket: the GitHub repository `bottlerocket-os/bottlerocket` at tag v1.72.0, `README.md`, `SECURITY_FEATURES.md`, `CHANGELOG.md`
- Flatcar Container Linux: flatcar.org, releases (Stable 4757.2.6), update and reboot strategies, disk partitions, Kubernetes guide, read 2026-12-28
- Talos Linux: the GitHub repository `siderolabs/talos` at tag v1.15.0, and docs.siderolabs.com for v1.15 (support matrix, upgrading), read 2026-12-28
- Debian 13 release information and release notes, read 2026-12-28
- cloud-init 26.2.1: boot stages, first boot determination. Ignition v2.28.0: rationale, operator notes
- GKE, "Plan node sizes"; AKS, "Node resource reservations"; both read 2026-12-28. The GitHub repository `awslabs/amazon-eks-ami` at tag v20261220, `nodeadm/internal/kubelet/config.go` and `templates/al2023`
- Cilium 1.20, system requirements; Calico, eBPF data plane requirements; Elasticsearch, "vm.max_map_count"; all read 2026-12-28

## Self-check questions

1. A kernel 5.14 node runs `kubeadm join`. Does the version stop it? What would?
2. You wrote `vm.overcommit_memory = 0` into `/etc/sysctl.d` years ago, and the node shows 1. Why? When can it become 0 again?
3. A node has 4 CPUs and 16 GiB. Which value does `nf_conntrack_max` have after kube-proxy has started with default settings?
4. The 90th pod on a node fails with `too many open files`, although it opens three files. What is the likely limit, and why do user namespaces not help?
5. Why does the kubelet want the machine to restart on a kernel fault, but not on an out-of-memory event?
6. The clock of one worker node is 3 minutes behind. Does the control plane think that the node is dead? Is anything else at risk?
7. Two nodes have 16 CPUs and 110 pods, one with 64 GiB and one with 512 GiB. Why do the newer formulas reserve the same memory for both?
8. You update the kernel package on all nodes with your configuration tool and it reports success. Which three things have not happened yet?

> [!success]- Answers
> 1. No. A version outside the known list gives only a warning. A missing required build option, a missing cgroup controller, cgroup version 1 or an unreadable kernel configuration is an error.
> 2. The kubelet writes 1 when it starts. It does not look again, so any later `sysctl --system` sets it back to 0 until the next restart of the kubelet.
> 3. 262,144. kube-proxy's target is the minimum of 131,072. The kernel already chose 262,144 because the machine has more than 4 GiB, and kube-proxy never lowers the value.
> 4. `fs.inotify.max_user_instances`, 128 by default, counted per host user. Without user namespaces root in all pods is the same user. With them, the kernel also charges the user who created the namespace, which is root for a normal runtime.
> 5. After a kernel fault the machine is in an unknown state, and Kubernetes can handle a node that is gone. An out-of-memory event is an ordinary situation that is solved by ending one process. A panic would turn the problem of one pod into the loss of all.
> 6. No. The controller uses its own clock and only looks for changes of the Lease. A certificate that was just issued still works, because its start lies 5 minutes in the past. At more than 5 minutes it would be rejected. Schedules and logs on the node are wrong already.
> 7. The cost of the kubelet and the runtime grows with the number of pods, not with the memory that the pods use.
> 8. The new kernel does not run before a reboot. The pods have not been drained for it. And no node has proven that the workload runs on the new kernel.

**Next:** [[05 - High Availability Control Planes]]
