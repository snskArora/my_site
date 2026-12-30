#kubernetes #security

# Pod Security - Security Contexts and Pod Security Standards

> [!abstract] What you will learn
> - What each `securityContext` field changes on Linux, which component applies it, and what happens when pod and container disagree.
> - Why a non-root process gets nothing from `capabilities.add`, and other places where a field does less than its name suggests.
> - The Baseline and Restricted standards control by control, with field paths and allowed values taken from the v1.38.0 checks.
> - How the Pod Security admission plugin evaluates a request: modes, labels, defaults, exemptions, and how it behaves when something fails.
> - What pinning a version does, and which checks changed in recent releases.
> - What the standards do not check, including any `Localhost` AppArmor profile.
> - What a container escape needs, and which setting takes away which ingredient.

## Summary

Two different things share the name "pod security", and they work at different times.

A **security context** is part of the Pod. It is a set of fields that say how the processes should run: as which user, with which capabilities, with which kernel filters. The kubelet translates the fields into parameters for the container runtime, and the Linux kernel enforces the result. A security context is a *request by the author of the Pod*. Nothing forces the author to make a safe one.

The **Pod Security Standards** are three published policies about those fields: *Privileged* (no restrictions), *Baseline* (blocks known privilege escalations) and *Restricted* (requires current hardening practice). **Pod Security Admission** is a plugin inside the API server that compares Pods with a standard and can reject them. It never changes a Pod. The level is chosen per namespace, with labels.

Five facts explain most surprises:

1. **A namespace without labels restricts nothing**, unless the administrator changed the plugin's defaults. The built-in default is `privileged`.
2. **Enforcement happens on Pods, not on workloads.** A Deployment that breaks the policy is stored successfully. Its Pods are then refused, and the error appears on the ReplicaSet.
3. **Only admission is checked.** Changing a label does not touch Pods that already run.
4. **The standards read the Pod, not the node or the image.** They accept what they cannot judge.
5. **`latest` moves with the API server.** The same Pod can be judged differently after an upgrade, unless the version is pinned.

This file describes Kubernetes v1.38.0. Statements marked "derived from" come from reading that source. Linux namespaces, cgroups, capabilities and seccomp are introduced in [[02 - Containers from First Principles]]. Seccomp, AppArmor, SELinux, user namespaces and sandboxed runtimes are covered in depth in [[07 - Sandboxing and Runtime Security]]. Here they appear only as far as the standards need them.

## From a field to the kernel

### The path

```mermaid
flowchart LR
  P["Pod spec: securityContext"] --> A["API server: validation and Pod Security"]
  A --> K["kubelet: node admission, then effective context per container"]
  K --> C["CRI: LinuxContainerSecurityContext"]
  C --> R["containerd or CRI-O: OCI runtime spec"]
  R --> O["runc or crun: system calls"]
  O --> L["Linux kernel enforces"]
```

1. The API server validates the fields. It rejects impossible values, such as a user ID above 2147483647, and impossible combinations, such as `privileged: true` with `allowPrivilegeEscalation: false`.
2. The kubelet decides whether it can run the Pod at all. A forbidden sysctl or a missing AppArmor module is found here.
3. For each container, the kubelet merges the pod-level and container-level fields into one *effective* context and writes it into the `CreateContainer` call of the CRI (Container Runtime Interface) (derived from `pkg/kubelet/kuberuntime/security_context.go` and `pkg/securitycontext/util.go`).
4. The runtime turns the call into an OCI runtime configuration (Open Container Initiative, the container standards body), and a low-level runtime such as runc applies it before it starts your program.

After that, no Kubernetes component takes part. The kernel holds the restrictions for the life of the process. This is also why the security context of a running Pod cannot be edited: most of these properties are fixed when the process starts. To change them, you replace the Pod.

### Pod level or container level

| Where the field exists | Fields |
|---|---|
| Pod only (`spec.securityContext`) | `fsGroup`, `fsGroupChangePolicy`, `supplementalGroups`, `supplementalGroupsPolicy`, `sysctls`, `seLinuxChangePolicy` |
| Container only (`securityContext` of a container) | `capabilities`, `privileged`, `allowPrivilegeEscalation`, `readOnlyRootFilesystem`, `procMount`, `cgroupOptions` |
| Both | `runAsUser`, `runAsGroup`, `runAsNonRoot`, `seLinuxOptions`, `seccompProfile`, `appArmorProfile`, `windowsOptions` |
| Outside `securityContext` | `spec.hostNetwork`, `spec.hostPID`, `spec.hostIPC`, `spec.hostUsers`, `spec.shareProcessNamespace`, `spec.runtimeClassName`, `spec.os`, `hostCgroupNamespace` of a container |

For a field that exists in both places, the container's value wins. Two details matter:

- **The container-only fields have no pod-level default.** You must repeat `capabilities.drop` and `allowPrivilegeEscalation` in every container, including init containers and sidecars.
- **A structured field is replaced as a whole.** If the pod sets `seLinuxOptions.type` and a container sets only `seLinuxOptions.level`, the container's type is empty, not inherited. `windowsOptions` is the exception and is merged option by option (derived from `DetermineEffectiveSecurityContext`).

## The fields one by one

### Users and groups

**`runAsUser` and `runAsGroup`** set the numeric user ID (UID) and primary group ID (GID) of the container's process. Without `runAsUser`, the user from the image applies, and an image that names no user runs as root. Without `runAsGroup`, the primary group is 0, according to the documentation. (The API reference says "runtime default": a runtime may find another group for the user in the image's `/etc/passwd`.) The consequence of group 0 is that the process can use files that are accessible to the root group.

In a pod without its own user namespace, UID 0 in the container **is** UID 0 on the node. Capabilities, seccomp and the security modules reduce its power, but every file permission check on the host treats it as root.

**`runAsNonRoot: true`** is a check, not a setting. It changes no user. Before creating the container, the kubelet asks which user would be used and refuses root (derived from `verifyRunAsNonRoot` in `pkg/kubelet/kuberuntime/security_context_others.go`):

| Situation | Result |
|---|---|
| `runAsUser` is set and not 0 | Allowed. The image is not consulted |
| `runAsUser: 0` | `container's runAsUser breaks non-root policy` |
| Not set, image user is numeric and not 0 | Allowed |
| Not set, image user is 0 or missing | `container has runAsNonRoot and image will run as root` |
| Not set, image user is a name, such as `app` | `container has runAsNonRoot and image has non-numeric user (app), cannot verify user is non-root` |

The last row surprises many people. The kubelet has only the image's metadata and does not open the image's `/etc/passwd`, so it cannot know which number `app` stands for. It refuses instead of guessing. Use a numeric `USER` in the image or set `runAsUser`. All of these failures show as the waiting reason `CreateContainerConfigError`.

**`supplementalGroups`** adds more groups to the process. By default the runtime also adds the groups that the image's `/etc/group` lists for the user. Those groups are invisible in the manifest, which matters when group ownership protects a shared volume. **`supplementalGroupsPolicy: Strict`** (default `Merge`) switches the image's groups off. It needs support in the runtime (containerd 2.0 or CRI-O 1.31, according to the documentation). A node without support rejects the Pod with the reason `SupplementalGroupsPolicyNotSupported`. In v1.38 the field is always available. `status.containerStatuses[].user.linux` shows the identity that the first process received.

### fsGroup: group access to volumes

A volume often belongs to root, while the process does not run as root. **`fsGroup`** solves this from both sides. The GID is added to every container's groups, and the kubelet changes the volume before the containers start. For every file and directory (derived from `pkg/volume/volume_linux.go`):

- the owning group becomes the `fsGroup`, and the owning user stays the same;
- the permission bits are OR-ed with `0660`, or with `0440` if the volume is read-only;
- directories also get `0110` (group may enter) and the set-group-ID bit, so that new files inherit the group.

Bits are only added, never removed. This has side effects: a private key with mode `0600` becomes `0660`, and some programs then refuse to use it.

Walking a volume with millions of files is slow. After 30 seconds the kubelet emits a warning event with the reason `VolumePermissionChangeInProgress`. **`fsGroupChangePolicy: OnRootMismatch`** checks only the root directory of the volume and skips the walk if it already matches. The default is `Always`. The field has no effect on `secret`, `configMap` and `emptyDir` volumes.

Not every volume is changed. For CSI volumes (Container Storage Interface), the driver's `fsGroupPolicy` decides, and a driver can also apply the group itself during the mount. See [[03 - CSI and How Storage Drivers Work]].

### Capabilities

A capability is one slice of root's power. `capabilities.add` and `capabilities.drop` change the runtime's default list. Names are written without the `CAP_` prefix, and `ALL` stands for every capability. In containerd v2.4.4, `drop: ["ALL"]` first empties the list, then the additions are applied. So "drop everything, add one back" works as expected, in whatever order you write it.

> [!warning] Adding a capability to a non-root container usually has no effect
> When a process that is not root executes a program, the kernel recomputes its capabilities. They survive only if the program file carries them (*file capabilities*), or if they are in the process's *ambient* set. containerd clears the ambient set, and Kubernetes has no field for it (KEP-2763, which proposes one, has no feature gate in v1.38.0). With `allowPrivilegeEscalation: false`, file capabilities are ignored too, because `no_new_privs` blocks them. So a container that runs as UID 1000 with `add: ["NET_BIND_SERVICE"]` and `allowPrivilegeEscalation: false` still has an empty effective set. This is my derivation from the kernel's `no_new_privs` documentation, `capabilities(7)` and containerd's `container_create.go`.

To let a non-root process use port 80, listen on a high port and map it in the Service, or set the safe sysctl `net.ipv4.ip_unprivileged_port_start`. containerd v2.4.4 already sets that sysctl to 0 by default for pods that do not use the host network.

Why drop anything if a non-root process has nothing? Because the runtime's list also fills the *bounding* set, the upper limit on what the process can ever gain. If the process does become root in its container, for example through a set-user-ID program, it can gain only what the bounding set allows. Dropping `ALL` closes that route even if another setting is forgotten.

### allowPrivilegeEscalation

**`allowPrivilegeEscalation: false`** sets the kernel flag `no_new_privs`. From then on, executing a program can never raise privileges: set-user-ID and set-group-ID bits and file capabilities are ignored. Child processes inherit the flag, and nobody can clear it.

If the field is not set, the flag is not set, so escalation is allowed. The documentation says that `false` cannot be combined with `privileged: true` or with the capability `CAP_SYS_ADMIN`.

The name promises more than the mechanism does. The flag blocks one route, the execution of a privileged file. It does not take away privileges that the process already has, and it does not stop a kernel exploit. A container running as root with this flag is still root.

### privileged

**`privileged: true`** removes most of the isolation at once. The CRI definition lists the effects: all capabilities, unmasked `/proc` and `/sys` with writable mounts, no AppArmor, seccomp or SELinux restriction, and access to all host devices. A root process in such a container can take over the node through any of several of these. Treat it as a root login on the node.

It remains a container in other respects: it still has its own mount and network namespaces unless you share them. Network and storage agents need it. Applications almost never do. If one capability is enough, add that one.

`--allow-privileged` on the API server decides whether the value is accepted at all. The default is `false`, but kubeadm sets it to `true`, because kube-proxy and most network plugins need it. It is a switch for the whole cluster, so it cannot replace a per-namespace policy.

### readOnlyRootFilesystem

**`readOnlyRootFilesystem: true`** mounts the container's root filesystem read-only. An intruder cannot replace the program or drop tools into the image's directories. Volumes keep their own mode, so give the program an `emptyDir` for `/tmp` and other paths it writes to.

Neither standard requires this field. It is one of the most useful settings that Restricted does not ask for.

### procMount and cgroupOptions

The files under `/proc` and `/sys` describe and control the whole machine. By default, runtimes hide some of them (*masked paths*, such as `/proc/kcore` and `/sys/firmware`) and make others read-only (such as `/proc/sys`). The kubelet sends both lists to the runtime.

**`procMount: Unmasked`** sends empty lists. It exists so that containers can be run inside a container. It has been stable since v1.36. The API server accepts it only together with `hostUsers: false`, because without a user namespace the unmasked files would be usable by the real root.

**`cgroupOptions.mountMode`** is new in v1.38, alpha and off by default (feature gate `CgroupOptions`). `ReadWrite` lets the container manage its own part of the cgroup tree. The related container field **`hostCgroupNamespace`** (gate `CgroupNamespacesSupport`, also alpha and off) shares the node's view of all cgroups.

### Kernel confinement in brief

| Field | Values | If you set nothing |
|---|---|---|
| `seccompProfile.type` | `RuntimeDefault`, `Localhost` (a file under the kubelet's seccomp directory), `Unconfined`, `OCI` (alpha in v1.38, off, gate `SecurityProfileOCI`) | `Unconfined`, unless the kubelet runs with `seccompDefault: true` |
| `appArmorProfile.type` | `RuntimeDefault`, `Localhost` (the name of a profile loaded in the node's kernel), `Unconfined` | The runtime's default profile if the node has AppArmor, otherwise nothing |
| `seLinuxOptions` | `user`, `role`, `type`, `level` | The runtime chooses a label if SELinux is enabled |

The first two defaults point in opposite directions. AppArmor is on unless you turn it off. Seccomp is off unless you turn it on. This explains why Restricted requires a seccomp profile but does not mention AppArmor again.

There is one more asymmetry. If you ask for an AppArmor profile explicitly, even `RuntimeDefault`, a node without AppArmor refuses the Pod with the reason `AppArmor` and the message `Cannot enforce AppArmor: ...`. If you leave the field out, the Pod runs unconfined on such a node, without a message.

### Host namespaces

`hostNetwork`, `hostPID` and `hostIPC` put the pod into the node's own network, process or IPC (inter-process communication) namespace.

| Field | What the pod gains |
|---|---|
| `hostNetwork: true` | The node's interfaces and addresses, services that listen only on the node's loopback address, and often an escape from NetworkPolicy ([[10 - Network Policies]]) |
| `hostPID: true` | A view of every process on the node. Together with root or `SYS_PTRACE`, access to them |
| `hostIPC: true` | The node's shared memory and semaphores |

A pod with `hostNetwork: true` that declares a `containerPort` also gets the same number as `hostPort` by defaulting. It therefore violates two controls of Baseline, not one.

`shareProcessNamespace: true` is different and much milder. It shares processes between the containers of one pod only, and no standard restricts it.

### hostUsers

**`hostUsers: false`** gives the pod a user namespace of its own. UID 0 inside becomes an unprivileged UID on the node, and capabilities count only inside. The feature is stable and always on since v1.36, but each Pod must ask for it. It cannot be combined with `hostNetwork`, `hostPID`, `hostIPC`, `hostCgroupNamespace: true` or raw block volumes. All filesystems involved must support ID-mapped mounts. If the runtime does not support it, the kubelet does not start the Pod and reports ``can't set `spec.hostUsers: false`, runtime does not support user namespaces``. It does not fall back silently.

This field changes the meaning of others. "Root in the container" is no longer a danger to the node in the same way, so the standards relax three controls for such pods, as shown below.

### sysctls

`spec.securityContext.sysctls` sets kernel parameters in the pod's namespaces. Kubernetes calls a sysctl *safe* if it is namespaced and cannot affect other pods or the node. Safe ones are allowed on every node with a new enough kernel. Others must be enabled on each node with the kubelet setting `allowedUnsafeSysctls`. A Pod with a sysctl that is not enabled is scheduled, then rejected by the kubelet with the reason `SysctlForbidden`.

Two gates exist here, and they are independent: Baseline checks the name in the API server against its own list, and the kubelet checks it against the node's list.

### Windows pods

A Pod with `spec.os.name: windows` may not set most of the Linux fields. Validation rejects them. Windows uses `windowsOptions`, whose dangerous member is `hostProcess: true`, the counterpart of a privileged container. See [[07 - Windows Nodes and Mixed-OS Clusters]].

## The Pod Security Standards

### Three levels, fixed on purpose

| Level | Intended for | Rule |
|---|---|---|
| Privileged | System and infrastructure workloads run by trusted users | No checks at all |
| Baseline | Ordinary applications | Forbid settings known to allow privilege escalation. A Pod with no security settings passes |
| Restricted | Security-critical applications and less trusted users | Everything in Baseline, and hardening must be stated explicitly |

The important difference between the last two is the direction of the rule. **Baseline forbids bad values. Restricted also requires good ones.** An empty security context passes Baseline and fails Restricted on four controls.

The levels cannot be configured. The predecessor, PodSecurityPolicy, was very flexible, and KEP-2579 lists what went wrong with it: policies were bound to users or service accounts in a confusing way, the feature refused everything where no policy existed (so it could never be on by default), and it could change Pods in unexpected ways. The replacement is deliberately small: three levels, chosen by namespace, never changing a Pod. If you need anything finer, use your own policies ([[05 - Admission Control, Webhooks and CEL Policies]], [[10 - Policy Engines - Kyverno and Gatekeeper]]).

### Baseline, control by control

This table is taken from the check files in `staging/src/k8s.io/pod-security-admission/policy`. "Each container" means every entry of `initContainers`, `containers` and `ephemeralContainers`. An unset field is always allowed in Baseline.

| Control (check ID) | Field | Allowed values if set |
|---|---|---|
| Windows HostProcess (`windowsHostProcess`) | `securityContext.windowsOptions.hostProcess`, pod and each container | `false` |
| Host namespaces (`hostNamespaces`) | `spec.hostNetwork`, `spec.hostPID`, `spec.hostIPC`, `hostCgroupNamespace` of each container | `false` |
| Privileged (`privileged`) | `securityContext.privileged`, each container | `false` |
| Capabilities (`capabilities_baseline`) | `securityContext.capabilities.add`, each container | `AUDIT_WRITE`, `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `FSETID`, `KILL`, `MKNOD`, `NET_BIND_SERVICE`, `SETFCAP`, `SETGID`, `SETPCAP`, `SETUID`, `SYS_CHROOT` |
| hostPath volumes (`hostPathVolumes`) | `spec.volumes[*].hostPath` | None. Must be unset |
| Host ports (`hostPorts`) | `ports[*].hostPort`, each container | `0` |
| Probe and hook hosts (`hostProbesAndHostLifecycle`), v1.34+ | `host` in `httpGet` and `tcpSocket` of the liveness, readiness and startup probes and of the `postStart` and `preStop` hooks, each container | Empty string |
| AppArmor (`appArmorProfile`) | `securityContext.appArmorProfile.type`, pod and each container | `RuntimeDefault`, `Localhost` |
| AppArmor, deprecated form (same check) | Annotations `container.apparmor.security.beta.kubernetes.io/*` | `runtime/default`, `localhost/*`, empty |
| SELinux (`seLinuxOptions`) | `securityContext.seLinuxOptions.type`, pod and each container | `container_t`, `container_init_t`, `container_kvm_t`, and `container_engine_t` in v1.31+ |
| SELinux (same check) | `seLinuxOptions.user` and `role` | None. Must be empty. `level` is not restricted |
| `/proc` mount (`procMount`) | `securityContext.procMount`, each container | `Default`. In v1.35+ any value if `spec.hostUsers` is `false` |
| Seccomp (`seccompProfile_baseline`), field form since v1.19 | `securityContext.seccompProfile.type`, pod and each container | `RuntimeDefault`, `Localhost` |
| Sysctls (`sysctls`) | `spec.securityContext.sysctls[*].name` | The safe list below |

The allowed sysctls are `kernel.shm_rmid_forced`, `net.ipv4.ip_local_port_range`, `net.ipv4.tcp_syncookies`, `net.ipv4.ping_group_range`, `net.ipv4.ip_unprivileged_port_start`, and later additions: `net.ipv4.ip_local_reserved_ports` (v1.27), `net.ipv4.tcp_keepalive_time`, `net.ipv4.tcp_fin_timeout`, `net.ipv4.tcp_keepalive_intvl` and `net.ipv4.tcp_keepalive_probes` (v1.29), `net.ipv4.tcp_rmem` and `net.ipv4.tcp_wmem` (v1.32), `net.ipv4.tcp_slow_start_after_idle` and `net.ipv4.tcp_notsent_lowat` (v1.37).

Some of these need an explanation:

- **`NET_RAW` is missing from the list, yet containers may have it.** It is in containerd's default set. Baseline judges only what the Pod *adds*. A default Pod keeps `NET_RAW` and passes, while a Pod that asks for it explicitly fails. Only Restricted, through `drop: ["ALL"]`, takes it away.
- **Names are compared exactly.** `CAP_CHOWN` is not `CHOWN` and fails. `ALL` in `add` fails too.
- **The host field of a probe** decides where the kubelet connects. The kubelet runs in the node's network, so a freely chosen address would let the author of a Pod send requests from the node to any destination it can reach.
- **An unset seccomp profile passes Baseline**, and by default that means no filter at all.

### Restricted, control by control

Restricted contains all of Baseline plus the following. Where a Restricted check covers the same ground more strictly, it replaces the Baseline check, so that you do not get two messages for one problem.

| Control (check ID) | Field | Requirement |
|---|---|---|
| Volume types (`restrictedVolumes`) | `spec.volumes[*]` | Only `configMap`, `csi`, `downwardAPI`, `emptyDir`, `ephemeral`, `persistentVolumeClaim`, `projected`, `secret`. The code also accepts `image` (see the differences table) |
| Privilege escalation (`allowPrivilegeEscalation`), v1.8+ | `securityContext.allowPrivilegeEscalation`, each container | Must be `false`. Not required for Windows pods in v1.25+ |
| Non-root (`runAsNonRoot`) | `securityContext.runAsNonRoot`, pod and each container | `true` on the pod, or on every container. `false` is forbidden at both levels. In v1.35+ not required if `spec.hostUsers` is `false` |
| Non-root user (`runAsUser`), v1.23+ | `securityContext.runAsUser`, pod and each container | Unset or not `0`. In v1.35+ any value if `spec.hostUsers` is `false` |
| Seccomp (`seccompProfile_restricted`), v1.19+ | `securityContext.seccompProfile.type`, pod and each container | `RuntimeDefault` or `Localhost`, on the pod or on every container. Not required for Windows pods in v1.25+ |
| Capabilities (`capabilities_restricted`), v1.22+ | `capabilities.drop` and `capabilities.add`, each container | `drop` must contain `ALL`. `add` may contain only `NET_BIND_SERVICE`. Not required for Windows pods in v1.25+ |
| `/proc` mount (`procMount_restricted`), v1.35+ | `securityContext.procMount`, each container | Unset or `Default`, with or without a user namespace |
| Cgroup mount (`cgroupOptions`) | `securityContext.cgroupOptions.mountMode`, each container | Unset or `ReadOnly` |

Reading the code shows a detail that the tables hide. For `runAsNonRoot` and `seccompProfile`, a *bad* value at pod level fails even if every container overrides it with a good one. The effective result would be safe, but the check looks at each setting and not at the merged result.

The capability `NET_BIND_SERVICE` may be added, but a non-root container gains nothing from it, for the reason explained above. KEP-2579 says the same in other words: without ambient capabilities, the allowed set of Restricted is implicitly empty. With `hostUsers: false` and root inside the pod, the addition does work.

A minimal Deployment that passes Restricted, with two settings beyond it (`readOnlyRootFilesystem`, and no service account token):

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
      automountServiceAccountToken: false
      securityContext:
        runAsNonRoot: true
        runAsUser: 10001
        runAsGroup: 10001
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: web
          image: registry.example.com/web:1.4.2
          ports:
            - containerPort: 8080
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
          volumeMounts:
            - name: tmp
              mountPath: /tmp
      volumes:
        - name: tmp
          emptyDir: {}
```

### Versions: what changed and what pinning does

Every check carries one or more versions. A namespace that uses version `v1.N` gets, for each check, the newest variant that is not newer than `v1.N`. A check that begins later does not run at all. This is the complete history in the v1.38.0 source:

| Policy version | Change | Effect |
|---|---|---|
| v1.8 | Restricted requires `allowPrivilegeEscalation: false` | Stricter |
| v1.19 | Seccomp is read from the fields. Before that, from annotations. Restricted requires a profile | Stricter |
| v1.22 | Restricted requires `drop: ["ALL"]` | Stricter |
| v1.23 | Restricted forbids `runAsUser: 0` | Stricter |
| v1.25 | Pods with `spec.os.name: windows` are excused from three Linux controls of Restricted | Relaxed |
| v1.27, v1.29, v1.32, v1.37 | More safe sysctls | Relaxed |
| v1.31 | SELinux type `container_engine_t` allowed | Relaxed |
| v1.34 | Baseline forbids `host` in probes and lifecycle hooks | **Stricter** |
| v1.35 | For pods with `hostUsers: false`: `runAsNonRoot`, `runAsUser` and (Baseline only) `procMount` are no longer checked | Relaxed |

v1.38 adds two controls without a new policy version. `hostCgroupNamespace` (Baseline) and `cgroupOptions.mountMode` (Restricted) are checked in **every** version, even v1.0. The source gives the reason for the first: the field did not exist before v1.38, so no older version of the policy could have meant to allow it. Pinning keeps old rules for old fields. It does not open a hole for new ones.

It follows that the pins `v1.37`, `v1.38` and `latest` give the same result on a v1.38.0 API server, because v1.37 is the newest version that any check names (derived from `policy/registry.go`).

**Why the relaxation waited for v1.35.** If a node ignored `hostUsers: false`, a Pod that is root "only in its user namespace" would be root on the node. The documentation of the removed feature gate `UserNamespacesPodSecurityStandards` explains that from v1.35 on, every supported kubelet version fails such a Pod if the node cannot create the user namespace. Only then was it safe for the API server to trust the field.

**What pinning means in practice:**

- A pin protects you from surprises in both directions. With `enforce-version: v1.33`, an upgrade to v1.38 does not start to reject probes with a `host`. It also does not start to accept root in user namespaces.
- `latest` means "the newest rules this API server knows". While you upgrade several API servers one after another, two of them can give different answers.
- A version newer than the API server is accepted and treated as `latest`. This keeps namespaces valid during a rollback.
- A low pin is a weak policy. Restricted at `v1.18` does not require dropped capabilities or a seccomp profile. The format is `v1.<minor>`. A bare `1.38` is invalid.
- Definitions of old versions stay in place indefinitely, according to the KEP.

### What the standards do not check

The standards cover the boundary between a pod and its node. Everything else is out of scope, by design. A Pod can pass Restricted and still:

| Not checked | Consequence | What covers it |
|---|---|---|
| `readOnlyRootFilesystem` | The image's files can be changed at run time | Own policy |
| Primary group 0, `fsGroup: 0`, `supplementalGroups: [0]` | Access to files of the root group. The KEP left a rule on groups out on purpose | Own policy |
| CPU and memory limits | One pod can starve others | [[08 - Resource Requests, Limits and Quality of Service]] |
| Image, tag, registry, signature | Any code may run | [[09 - Image and Supply Chain Security]] |
| Service account and token | API access | [[04 - Service Accounts and Workload Identity]] |
| What a PersistentVolumeClaim points to | A PersistentVolume can itself be of type `hostPath` | Restrict who may create PersistentVolumes ([[02 - Persistent Volumes, Claims and Storage Classes]]) |
| What an inline `csi` driver does | The driver decides what it mounts. The KEP leaves risky drivers to other admission controls | Review the CSIDriver objects |
| `runtimeClassName`, `nodeName`, tolerations | The pod can choose a runtime handler and a node | Own policy ([[11 - Multi-Tenancy]]) |
| Content of a `Localhost` profile | See the next section | Own policy, control of the nodes |

### The limit of Localhost profiles

Both levels allow `appArmorProfile.type: Localhost` with **any** profile name. The check reads only `type`. It never looks at `localhostProfile`, and it cannot know what the profile contains, because profiles live in each node's kernel and not in the API (derived from `policy/check_appArmorProfile.go`). The same is true of a `Localhost` seccomp profile.

This was a decision. KEP-2579 states it: allow anything except `unconfined`, because custom profiles "must be installed by the cluster admin", and because AppArmor fails closed when a profile is missing. The reasoning assumes that every loaded profile was loaded as a confinement for containers. The assessment cited below found that this does not hold on typical Ubuntu and Debian nodes. They come with loaded profiles for many host programs, and some of these place no restrictions on the program at all.

The third-party assessment "Kubernetes Non-Core" by Shielder, published through the Open Source Technology Improvement Fund (version 1.2, 2026-11-10), reports this as a finding of medium severity with the status open. A Pod that passes Baseline or Restricted can name a loaded profile that is equivalent to unconfined. The authors suggest that the project should either check the profile, remove AppArmor from the standards, or state the limit clearly in the documentation.

What it means for you:

- Do not read "namespace enforces Restricted" as "every container is confined by AppArmor". The other controls (non-root, no capabilities, seccomp, no host access) are not affected.
- If you rely on AppArmor, restrict the names with your own policy. The following ValidatingAdmissionPolicy allows only one profile name. It needs a ValidatingAdmissionPolicyBinding to take effect ([[05 - Admission Control, Webhooks and CEL Policies]]).

```yaml
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata:
  name: apparmor-localhost-names
spec:
  failurePolicy: Fail
  matchConstraints:
    resourceRules:
      - apiGroups: [""]
        apiVersions: ["v1"]
        operations: ["CREATE", "UPDATE"]
        resources: ["pods", "pods/ephemeralcontainers"]
  validations:
    - message: "this AppArmor Localhost profile is not on the approved list"
      expression: >-
        object.spec.?securityContext.?appArmorProfile.?localhostProfile.orValue('shop-web') in ['shop-web']
        && object.spec.containers.all(c,
        c.?securityContext.?appArmorProfile.?localhostProfile.orValue('shop-web') in ['shop-web'])
        && (!has(object.spec.initContainers) || object.spec.initContainers.all(c,
        c.?securityContext.?appArmorProfile.?localhostProfile.orValue('shop-web') in ['shop-web']))
        && (!has(object.spec.ephemeralContainers) || object.spec.ephemeralContainers.all(c,
        c.?securityContext.?appArmorProfile.?localhostProfile.orValue('shop-web') in ['shop-web']))
```

The expression relies on a rule of API validation: `localhostProfile` can be set only when the type is `Localhost`. An unset field counts as the approved name and passes. The policy was not tested on a cluster. Try it with the binding action `Audit` first.

## Pod Security Admission

### Modes and labels

The plugin is called `PodSecurity`. It is compiled into the API server, stable since v1.25 and enabled by default. It is a *validating* plugin, so it sees the Pod after all mutating plugins and webhooks have finished.

| Mode | On a violation | Applies to |
|---|---|---|
| `enforce` | The request is rejected with HTTP 403 | Pods |
| `audit` | The audit event of the request gets an annotation | Pods and workload objects |
| `warn` | The client receives a warning, which kubectl prints | Pods and workload objects |

Each mode has two namespace labels:

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: shop
  labels:
    pod-security.kubernetes.io/enforce: baseline
    pod-security.kubernetes.io/enforce-version: v1.38
    pod-security.kubernetes.io/audit: restricted
    pod-security.kubernetes.io/audit-version: latest
    pod-security.kubernetes.io/warn: restricted
    pod-security.kubernetes.io/warn-version: latest
```

The policy lives in labels and not in an object of its own. KEP-2579 gives the reasons: a namespace can be created together with its policy in one step, there is exactly one policy per namespace, and label selectors can answer questions such as "which namespaces do not enforce anything?".

The labels are read as follows (derived from `PolicyToEvaluate` in `api/helpers.go`):

1. Start with the plugin's configured defaults for all three modes.
2. Replace each value for which a label exists.
3. If `enforce` is set by a label, `warn` has no level label, and the enforced level is stricter than the default `warn` level, `warn` takes the enforced level (and its version). So `enforce: restricted` alone also gives you warnings on Deployments. `audit` has no such rule.

An invalid value is rejected when you create or change the namespace. If invalid labels are already stored, for example from a time when the plugin was off, the plugin fails in the safe direction for enforcement: `enforce` is treated as `restricted`, while `audit` and `warn` are treated as `privileged`. An invalid version becomes `latest`.

> [!warning] A misspelled label key is only a label
> The plugin reads six keys and nothing else. `pod-security.kubernetes.io/enforced: restricted` is a valid Kubernetes label with no meaning. After labelling a namespace, test it: send a Pod that must fail with `--dry-run=server`, and check that it is refused.

### What happens to a Pod request

```mermaid
flowchart TD
  A["CREATE or UPDATE of a Pod"] --> B{"Subresource that cannot change the spec? (exec, attach, binding, eviction, log, portforward, proxy, status)"}
  B -- "yes" --> OK["Allow, no evaluation"]
  B -- "no" --> C{"Namespace exempt?"}
  C -- "yes" --> EX["Allow, audit annotation exempt"]
  C -- "no" --> D{"User exempt?"}
  D -- "yes" --> EX
  D -- "no" --> E{"All three modes privileged?"}
  E -- "yes" --> OK2["Allow"]
  E -- "no" --> F{"UPDATE without a relevant change?"}
  F -- "yes" --> OK
  F -- "no" --> G{"RuntimeClass exempt?"}
  G -- "yes" --> EX
  G -- "no" --> H["Evaluate enforce, then audit"]
  H --> I{"enforce violated?"}
  I -- "yes" --> J["Reject with 403"]
  I -- "no" --> K["Evaluate warn, allow, attach warnings"]
```

This is derived from `ValidatePod` and `EvaluatePod` in `admission/admission.go`. Points worth knowing:

- **All violations are reported at once.** Each check runs, and the message lists every failure. Baseline checks come first, then Restricted checks, each in alphabetical order of their IDs. The order is stable.
- **A rejected request gets no warnings**, but it can still carry an audit violation.
- **The namespace is read from the API server's cache.** Only if it is missing there does the plugin ask for it directly. A changed label therefore takes effect after a very short delay, not at the same instant on every API server.
- **Failure is handled differently for Pods and workloads.** If the namespace cannot be read, a Pod is refused. A Deployment is allowed, with an `error` annotation in the audit event. The Pods will be checked anyway.

**Workload objects** are ReplicationController, PodTemplate, ReplicaSet, Deployment, StatefulSet, DaemonSet, Job and CronJob. The plugin extracts the Pod template and evaluates `audit` and `warn` only. Custom resources that contain a Pod template are not looked at. Only the Pods they produce are.

Why not enforce on the Deployment, where the user would see the error? Because the template is not the final Pod. A mutating webhook may add the missing settings when the Pod is created. A rejection of the template would refuse workloads that would have been fine. The warning is the compromise: it is immediate, and it is only a warning.

### Updates to an existing Pod

Most Pod fields are immutable, so an update can rarely introduce a violation. The plugin evaluates an update only if it (derived from `isSignificantPodUpdate`):

- changes the image of any container,
- adds a container, an ephemeral container or a volume, or changes a volume (except for the size limit of an `emptyDir`), or
- changes the number of init containers.

Everything else passes without evaluation: labels, annotations, added tolerations, a shorter `activeDeadlineSeconds`, removal of a scheduling gate, a resize of CPU and memory. This is necessary. Otherwise a stricter label on the namespace would block controllers from managing Pods that already run, for example from removing a finalizer.

When an update *is* evaluated, the **whole Pod** is evaluated, not only the change. The fourth example shows the consequence for `kubectl debug`.

Deletion is never checked. The plugin handles only create and update operations.

### Changing the labels of a namespace

When an update makes `enforce` stricter or changes its version, the plugin evaluates the Pods that already exist in the namespace and returns the violations as warnings. The label change itself succeeds, and no running Pod is stopped. The check is limited to 3000 Pods and to one second, or half of the request's remaining time if that is less. If not all Pods were checked, a warning says so. The plugin looks at one Pod per controller first, so that many replicas of one Deployment do not use up the time.

Because this also works with `--dry-run=server`, it is the standard way to test a level:

```bash
kubectl label --dry-run=server --overwrite ns --all pod-security.kubernetes.io/enforce=baseline
```

It sees only Pods that exist now. A CronJob that is not running at this moment is not covered. Use `audit` and `warn` for a full business cycle to catch those.

### Cluster-wide defaults and exemptions

Defaults and exemptions come from a file. `--admission-control-config-file` names it on the kube-apiserver:

```yaml
apiVersion: apiserver.config.k8s.io/v1
kind: AdmissionConfiguration
plugins:
  - name: PodSecurity
    configuration:
      apiVersion: pod-security.admission.config.k8s.io/v1
      kind: PodSecurityConfiguration
      defaults:
        enforce: baseline
        enforce-version: latest
        audit: restricted
        audit-version: latest
        warn: restricted
        warn-version: latest
      exemptions:
        usernames: []
        runtimeClasses: []
        namespaces: ["kube-system"]
```

Unset levels default to `privileged` and unset versions to `latest`. The file is read when the API server starts, so a change needs a restart, and every API server needs the same file. On a managed control plane you usually cannot set it. Use namespace labels there.

A default applies only where a label is missing. **Anybody who may write the Namespace object can choose a weaker level.** Defaults are a safety net against forgetting, not against intent.

An exempt request skips all three modes. There are three dimensions, checked in this order:

| Dimension | Matches | Danger |
|---|---|---|
| `namespaces` | Everything in the namespace | Everybody who can create Pods there can become root on a node. Limit access with RBAC |
| `usernames` | The authenticated or impersonated user of *this request* | See below |
| `runtimeClasses` | `spec.runtimeClassName` | Anybody may write that name into a Pod. Exempt it only if its handler is a real sandbox on every node that offers it |

There are no wildcards, groups or selectors. The KEP keeps exemptions explicit so that the state of the policy stays easy to understand.

> [!warning] Never exempt a controller's service account
> Pods of a Deployment are created by `system:serviceaccount:kube-system:replicaset-controller`. If you exempt that user, everybody who can create a Deployment is exempt. The documentation warns about this. The reverse also surprises: exempting a human user covers only Pods that the user creates directly, not the Pods of their Deployments.

### Static Pods

The kubelet starts static Pods from files on the node, without asking the API server. Then it creates a *mirror Pod* so that they are visible in the API. The documentation states the result: if the mirror Pod fails admission, it is not registered, but the static Pod still runs. Pod Security protects against users of the API and not against somebody who can write files on the node.

### Metrics and audit annotations

| Metric (all alpha) | Meaning | Labels |
|---|---|---|
| `pod_security_evaluations_total` | Evaluations performed | `decision`, `policy_level`, `policy_version`, `mode`, `request_operation`, `resource`, `subresource` |
| `pod_security_exemptions_total` | Exempt requests | `request_operation`, `resource`, `subresource` |
| `pod_security_errors_total` | Errors. `fatal="false"` means that the evaluation continued | `fatal`, `request_operation`, `resource`, `subresource` |

`decision="allow"` is counted only for `enforce`. For `audit` and `warn` only violations are counted. `resource` is `pod` or `controller`. A version newer than the API server appears as `future`.

| Audit annotation (prefix `pod-security.kubernetes.io/`) | Written when |
|---|---|
| `enforce-policy` | An enforcing evaluation took place. Value such as `baseline:v1.38` |
| `audit-violations` | The `audit` level was violated. Contains the full message |
| `exempt` | The request was exempt: `namespace`, `user` or `runtimeClass` |
| `error` | The labels or the object could not be processed |

These annotations belong to the *audit event*. They are not written to the Pod. Without an audit policy that records the request, the `audit` mode leaves no trace except in the metric ([[03 - Events, Audit Logs and Tracing]]).

## What a container escape needs

A container escape is code in a container that gets to act on the node outside its container. It helps to sort the ways by what they require, because each class has a different remedy. This grouping is mine. [[01 - The Kubernetes Threat Model and Attack Paths]] puts it into the larger picture.

| Class | What it needs | What removes it |
|---|---|---|
| 1. The Pod was given the node | `privileged`, a writable `hostPath`, `hostPID` with enough power, a strong capability such as `SYS_ADMIN` | **Baseline.** Nothing is exploited here. The features work as designed |
| 2. A flaw in the runtime | A bug in runc, containerd or a mount step. Many such bugs need UID 0 in the container | Patching. Running as non-root, or `hostUsers: false` |
| 3. A flaw in the kernel | A bug in code that the container can reach through a system call | Patching. Seccomp and dropped capabilities make less kernel code reachable. A sandboxed runtime takes the host kernel out of reach |

After an escape, the question is *who* the attacker is on the node. As UID 0 of the host, they own it, including the kubelet's credentials. As an unprivileged UID, they need a second flaw. This is why running as non-root and user namespaces are worth so much: they do not prevent every escape, but they reduce what it is worth.

So the levels map to the classes. Baseline removes class 1. Restricted removes class 1 and makes classes 2 and 3 harder. Neither removes the shared kernel. For code that you do not trust at all, select a sandboxed runtime with a **RuntimeClass**, an object that maps a name to a runtime configuration on the nodes. gVisor puts a second kernel, written for this purpose, between the program and the host. Kata Containers uses a virtual machine. The Pod Security Standards page notes that there is no API standard for "sandboxed", so no level takes it into account. See [[07 - Sandboxing and Runtime Security]].

## Worked examples

> [!info] These examples are illustrative
> They are derived from the v1.38.0 source. The messages were put together by hand from the format strings of the check files. Nothing was captured from a cluster. Pod names are invented.

### Example 1: a Deployment in a namespace that enforces Restricted

The namespace `shop` has one label, `pod-security.kubernetes.io/enforce: restricted`. You apply a Deployment `web` with three replicas and no security settings.

| Step | Request | Evaluated | Result |
|---|---|---|---|
| 1 | You create the Deployment | `warn` (taken over from `enforce`: `restricted:latest`). `audit` is `privileged` | Stored. kubectl prints a warning |
| 2 | The Deployment controller creates a ReplicaSet | The same | Stored. The warning goes to the controller, not to you |
| 3 | The ReplicaSet controller creates a Pod | `enforce` | 403. No Pod exists |
| 4 | The ReplicaSet controller records an event and retries with increasing delay | `enforce` each time | 403 |

The warning in step 1, wrapped here for reading:

```text
Warning: would violate PodSecurity "restricted:latest":
allowPrivilegeEscalation != false (container "web" must set securityContext.allowPrivilegeEscalation=false),
unrestricted capabilities (container "web" must set securityContext.capabilities.drop=["ALL"]),
runAsNonRoot != true (pod or container "web" must set securityContext.runAsNonRoot=true),
seccompProfile (pod or container "web" must set securityContext.seccompProfile.type to "RuntimeDefault" or "Localhost")
deployment.apps/web created
```

The last line is the trap. The command succeeded, and a pipeline that checks only the exit code reports success. The event on the ReplicaSet has the reason `FailedCreate` and starts with `Error creating: pods "web-..." is forbidden: violates PodSecurity "restricted:latest": ...`, followed by the same list.

With the hardened Deployment shown earlier, all checks pass, and there is no warning and no event.

### Example 2: the same Deployment with Baseline enforced and Restricted as the goal

Now the labels are those of the `shop` manifest above: enforce `baseline:v1.38`, audit and warn `restricted:latest`. The Pods start. What do you see?

Count the create requests: 1 Deployment, 1 ReplicaSet and 3 Pods.

| Metric series (`pod_security_evaluations_total`) | Increase |
|---|---|
| `mode="enforce"`, `decision="allow"`, `policy_level="baseline"`, `resource="pod"` | 3 |
| `mode="audit"`, `decision="deny"`, `policy_level="restricted"`, `resource="controller"` | 2 |
| `mode="audit"`, `decision="deny"`, `policy_level="restricted"`, `resource="pod"` | 3 |
| `mode="warn"`, the same split | 2 and 3 |

Five audit events carry `audit-violations`, but only one of them names you. The other four were caused by the two controllers. To find the people who have to change something, filter the audit log for this annotation on Deployments, StatefulSets, DaemonSets, Jobs and CronJobs, and ignore requests by service accounts in `kube-system`. Later updates of the ReplicaSet by the Deployment controller add further events, so do not read the counter as a number of workloads.

### Example 3: five Pods against three policies

| Pod | `baseline:v1.33` | `baseline:latest` | `restricted:latest` |
|---|---|---|---|
| A: only an image | Allowed | Allowed | Rejected, 4 controls |
| B: the hardened `web`, but with `httpGet.host: 192.0.2.10` in a probe | Allowed | Rejected | Rejected |
| C: `hostUsers: false`, image runs as root, `runAsNonRoot` and `runAsUser` unset, otherwise like the hardened `web` | Allowed | Allowed | Allowed |
| D: node agent: `hostNetwork`, a `hostPath` volume, privileged | Rejected | Rejected | Rejected |
| E: pod sets `runAsNonRoot: true`, the sidecar `proxy` sets `false`, otherwise like the hardened `web` | Allowed | Allowed | Rejected |

**B** shows a check that came later. The message at `latest` is `probe or lifecycle host (container "web" uses probe or lifecycle host "192.0.2.10")`. An unpinned namespace met this rule on the day of the upgrade to v1.34. The fix is to remove the field, since an empty host means the pod's own address.

**C** shows the relaxation of v1.35. Under `restricted:v1.34` the same Pod is rejected with `runAsNonRoot != true (pod or container "web" must set securityContext.runAsNonRoot=true)`.

**D** at `baseline:latest`, with a container `agent`, a volume `host-logs` and no declared ports:

```text
pods "node-agent" is forbidden: violates PodSecurity "baseline:latest":
host namespaces (hostNetwork=true),
hostPath volumes (volume "host-logs"),
privileged (container "agent" must not set securityContext.privileged=true)
```

There is no way to make D compliant. It belongs in its own namespace at level `privileged`, with few people allowed to create Pods there.

**E** fails because the sidecar's explicit `false` is found: `runAsNonRoot != true (container "proxy" must not set securityContext.runAsNonRoot=false)`.

### Example 4: tightening a namespace with running Pods

`shop` has no labels. It runs three replicas of the unhardened `web` and the bare Pod `node-agent` (D). An administrator tests the change:

```bash
kubectl label --dry-run=server --overwrite ns shop pod-security.kubernetes.io/enforce=restricted
```

Expected warnings, derived from `EvaluatePodsInNamespace`:

```text
Warning: existing pods in namespace "shop" violate the new PodSecurity enforce level "restricted:latest"
Warning: node-agent: host namespaces, privileged, allowPrivilegeEscalation != false, unrestricted capabilities, restricted volume types, runAsNonRoot != true, seccompProfile
Warning: web-6c9f7d5b8-4kq2x (and 2 other pods): allowPrivilegeEscalation != false, unrestricted capabilities, runAsNonRoot != true, seccompProfile
```

They apply the label anyway. The Pods keep running. Then:

| Action on a running `web` Pod | Evaluated? | Result |
|---|---|---|
| Add a label or annotation | No | Allowed |
| Resize its CPU | No | Allowed |
| Change its image | Yes, the whole Pod | 403, four controls |
| `kubectl debug` adds an ephemeral container, profile `restricted` | Yes, the whole Pod | 403. The new container is fine, but `web` still violates the level |
| Delete it | No | Deleted. **The replacement is refused** |
| The node is drained | No | The Pod is evicted. The replacement is refused |

The last two rows are the real risk. Nothing happens on the day of the label change. The outage comes later, at the next node upgrade, when Pods have to be created again. Never enforce a level while the dry run still reports violations.

The fourth row is a common shock during an incident. In a namespace that enforces Baseline, there is a related one: the default profile of `kubectl debug` is `general`, which adds the capability `SYS_PTRACE`, and Baseline does not allow that. Use `--profile=baseline` or `--profile=restricted`.

### Example 5: who is exempt?

The plugin is configured with `usernames: ["breakglass"]` and `runtimeClasses: ["sandboxed"]`. `shop` enforces `restricted`.

| Request | Result | Why |
|---|---|---|
| `breakglass` creates a privileged Pod | Allowed, `exempt: user` | The user of the request is exempt |
| `breakglass` creates a Deployment with the same template | The Deployment is stored. Its Pods are refused | The Pods are requested by the ReplicaSet controller, which is not exempt |
| `alice` changes the image of the privileged Pod | 403 | Exemption is a property of the request and is not remembered on the Pod |
| `alice` adds a label to it | Allowed | Not a relevant change |
| `alice` creates a privileged Pod with `runtimeClassName: sandboxed` | Allowed, `exempt: runtimeClass` | The Pod names an exempt class |
| `alice` creates a Deployment with that class | Allowed, and its Pods start | The class is part of the template, so every request in the chain is exempt |

Rows 2 and 6 show the difference between the dimensions: a user exemption does not follow a workload through its controllers, a RuntimeClass exemption does.

### Example 6: fsGroup arithmetic

A volume contains a directory `data` with mode `0750`, owned by `1000:1000`, and in it a file with mode `0640`. The Pod sets `fsGroup: 2000`.

- Directory: `0750 | 0660 | 0110 = 0770`, plus the set-group-ID bit, gives `2770`, owned by `1000:2000`.
- File: `0640 | 0660 = 0660`, owned by `1000:2000`.
- If the kubelet processes a volume that is mounted read-only, the mask for the file is `0440`: `0640 | 0440 = 0640`. The mode is unchanged, and the group still becomes 2000. (For read-only CSI volumes it skips the change completely.)

A process with UID 10001 can now read and write both through group 2000, although it owns neither.

## Good practice

- **Label every namespace.** Documented: "Enforcing Pod Security Standards" calls namespaces without configuration significant gaps. Find them with `kubectl get namespaces --selector='!pod-security.kubernetes.io/enforce'`.
- **Enforce `baseline` first, with `warn` and `audit` at `restricted`.** Documented: set these modes to the level that you want to reach.
- **Pin `enforce`, and leave `warn` and `audit` at `latest`.** Documented as a way to see which settings a newer policy would forbid. Raise the pin as a step of each cluster upgrade, after the dry run is clean.
- **Always set a `warn` level together with `enforce`.** Rule of thumb: the warning on the Deployment is the only feedback the author gets directly. To test it, apply a bad Deployment with `--dry-run=server` and look for the warning.
- **Treat write access to Namespace objects as power over the policy.** Documented in RBAC Good Practices: with `patch` on a namespace, a user can choose a weaker level. Default roles for tenants should not include it.
- **Keep privileged workloads in namespaces of their own.** Documented: apply access control to namespaces that allow `privileged`. Rule of thumb: one agent per namespace. A shared "infra" namespace gives every team in it the nodes.
- **Harden in the image as well.** Rule of thumb: a numeric non-root `USER`, files readable by that user, no need to write outside mounted paths. Then the manifest settings cost nothing. To test it, run the image with the Restricted settings in the build pipeline.
- **Try `hostUsers: false` for software that insists on root.** Documented: it reduces the damage of a compromised container. Test the volumes first, because every filesystem must support ID-mapped mounts, and NFS does not.
- **Turn on `seccompDefault` on the nodes.** Rule of thumb: it closes the gap that Baseline leaves open. Test on a few nodes first, since it changes every Pod that sets no profile.
- **Add what the standards leave out.** Rule of thumb: a small set of your own rules for `readOnlyRootFilesystem`, resource limits, approved registries and `Localhost` profile names.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| The Deployment exists, there are no Pods, and `kubectl rollout status` hangs | Pods are refused. The ReplicaSet has `FailedCreate` events with `violates PodSecurity` | Correct the template as the message says |
| Everything ran for weeks, and Pods are missing after a node drain | The level was tightened while running Pods violated it | Correct the workloads. As a temporary measure, lower the level of that namespace |
| Pods are rejected after a cluster upgrade, without any change of yours | `enforce-version` is `latest` or unset, and the new release has a stricter check | Correct the Pods, or pin the previous version for a limited time |
| `container has runAsNonRoot and image has non-numeric user` | The image's `USER` is a name | Use a numeric `USER` or set `runAsUser` |
| `container has runAsNonRoot and image will run as root` | The image runs as root | Set `runAsUser` and correct file permissions, or rebuild the image |
| `Permission denied` on a volume | The process is not root, and the volume belongs to root | Set `fsGroup`. If the driver ignores it, correct the ownership another way |
| `Permission denied` on port 80 in spite of `NET_BIND_SERVICE` | A non-root process does not receive the capability | Listen on a high port |
| The Pod starts very slowly, event `VolumePermissionChangeInProgress` | Recursive change of ownership on a large volume | `fsGroupChangePolicy: OnRootMismatch` |
| `Read-only file system` | `readOnlyRootFilesystem: true` and a path without a volume | Mount an `emptyDir` there |
| The Pod fails with the reason `SysctlForbidden` | An unsafe sysctl, not enabled on this node | Remove it, or enable it on selected nodes |
| The Pod fails with the reason `AppArmor` | A profile was requested, and the node has no AppArmor | Schedule it to suitable nodes, or leave the field out |
| `kubectl debug` is forbidden | The debug profile, or the Pod itself, violates the level | Use `--profile=restricted`. If the Pod itself violates the level, debug a copy in another namespace |
| A sidecar injected by a webhook causes the rejection | The added container lacks the settings, and Pod Security sees the final Pod | Configure the injector |
| A bad Pod is accepted in spite of the label | An exemption, a misspelled label, only `warn` or `audit` set, or the Pod is older than the label | Check the labels, then the plugin's configuration |

## Debugging

### Which level applies here?

```bash
kubectl get namespaces -L pod-security.kubernetes.io/enforce,pod-security.kubernetes.io/enforce-version,pod-security.kubernetes.io/warn
kubectl -n shop get events --field-selector reason=FailedCreate
kubectl apply --dry-run=server -f pod.yaml
```

The third command goes through complete admission, but stores nothing. For a workload, use a Pod with the same template. A dry run of the Deployment produces only the warning.

If a namespace has no labels and Pods are still rejected, the plugin has cluster-wide defaults. You can read them only from the API server's configuration file. The rejection message shows level and version, for example `"baseline:latest"`.

### What did the container really get?

Read the kernel's view. These lines of `/proc/1/status` in the container answer most questions:

| Line | Meaning |
|---|---|
| `Uid`, `Gid`, `Groups` | The identity, including groups added by the image |
| `CapEff` | Effective capabilities. `0000000000000000` for a normal non-root process. The documentation shows `00000000a80425fb` for root with the usual defaults |
| `CapBnd` | The upper limit. All zeros after `drop: ["ALL"]` |
| `NoNewPrivs` | `1` if `allowPrivilegeEscalation: false` was applied |
| `Seccomp` | `0` is no filter, `2` is a filter |

`/proc/1/attr/current` shows the AppArmor profile or SELinux label, and `/proc/self/uid_map` shows whether the pod has a user namespace. If the image has no shell, look at the process from the node.

### In which layer did it fail?

| Evidence | Layer |
|---|---|
| HTTP 422 with a field path | API validation: impossible value or combination |
| HTTP 403 with `violates PodSecurity` | Pod Security Admission |
| HTTP 403 with another text | RBAC, a webhook or another policy |
| Pod phase `Failed` with a reason such as `SysctlForbidden` or `AppArmor` | Admission by the kubelet on the node |
| Waiting with `CreateContainerConfigError` | The kubelet cannot build the security context, for example because of `runAsNonRoot` |
| Waiting with `CreateContainerError` or `RunContainerError` | The runtime refused, for example because of a missing profile |
| The program runs and gets `Operation not permitted` or `Permission denied` | The kernel: file mode, capability, seccomp or security module |

### Where the docs and the code differ

| Topic | What the docs say (page) | What v1.38.0 does (path) | What it means for you |
|---|---|---|---|
| Volume types in Restricted | Eight types, without `image` (Pod Security Standards) | `image` is accepted as well (`pod-security-admission/policy/check_restrictedVolumes.go`) | Image volumes work in restricted namespaces. Add your own rule if you do not want them |
| Changes to annotations | Changes to seccomp and AppArmor annotations of a Pod lead to a policy check (Pod Security Admission) | Annotations are not compared (`admission/admission.go`). AppArmor annotations cannot be changed on an existing Pod at all, and seccomp annotations have had no function since v1.27 (`pkg/apis/core/validation/validation.go`, `pkg/api/pod/warnings.go`) | No practical effect |
| Default of `warn` | Not mentioned | Takes the enforced level if no `warn` level label is set and `enforce` is stricter (`api/helpers.go`) | Warnings appear although you did not ask for them |
| Where `audit` writes | Adds an annotation "to the Pod" (Well-Known Labels, Annotations and Taints) | Adds it to the audit event only (`plugin/pkg/admission/security/podsecurity/admission.go`), as the page on audit annotations also says | Search the audit log, not the Pods |
| Format of the version label | The examples on the same page show the version without `v` | Must be `latest` or `v1.<minor>` (`api/helpers.go`) | Copying the example gives an error |
| Masked paths | A list of 11 paths (Configure a Security Context) | Also `/proc/interrupts` and the `thermal_throttle` directory of each CPU (`pkg/securitycontext/util.go`) | Monitoring tools in a container may miss these files |
| Missing AppArmor profile | The kubelet rejects the Pod (AppArmor tutorial, prerequisites) | The kubelet checks only whether the node supports AppArmor (`pkg/security/apparmor/validate.go`). The runtime then fails to create the container, as the tutorial's own example shows | Look at the container's waiting state, not for a failed Pod |
| `supplementalGroupsPolicy` | Must be enabled with a feature gate (Configure a Security Context) | The gate no longer exists, and the field always works (`pkg/features/kube_features.go`) | Do not set the gate. An unknown gate stops the component |
| Level of `allowPrivilegeEscalation` | A setting "for Pods and containers" (Linux kernel security constraints) | Exists only on containers (`staging/src/k8s.io/api/core/v1/types.go`) | Repeat it in every container |
| State of user namespaces | "Still in early stages of development" (the same page) | Stable since v1.36 (`versioned_feature_list.yaml`), as the User Namespaces page says | You can use the feature in production, after testing your volumes |

## Checklist

- [ ] Every namespace has an `enforce` label, and I know why each `privileged` one needs that level.
- [ ] `warn` and `audit` are set to the level that I want to reach.
- [ ] `enforce-version` is pinned, and raising it is part of the upgrade procedure.
- [ ] A dry run of the next level reports no violations before I enforce it.
- [ ] Only administrators can change Namespace objects.
- [ ] Exemptions are few, documented, and contain no controller service account.
- [ ] All containers, including init containers and sidecars, drop `ALL` and set `allowPrivilegeEscalation: false`.
- [ ] Images have a numeric non-root user.
- [ ] A seccomp profile is set in the Pod or by the node's default.
- [ ] I have own rules for what the standards leave out, including `Localhost` profiles if I rely on AppArmor.
- [ ] Pipelines wait for the rollout, so that a refused Pod makes them fail.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Climb the levels.** Goal: turn an ordinary image into a Restricted workload. Create a namespace that enforces `restricted`, apply a plain web server, and correct one reported control at a time. Observe which corrections only change the manifest and which one makes the program itself fail.
2. **Read the kernel's view.** Goal: see what each field does. Run the same image with root and defaults, with `runAsUser: 1000`, with dropped capabilities, and with `allowPrivilegeEscalation: false`. Compare `CapEff`, `CapBnd`, `NoNewPrivs` and `Seccomp` in `/proc/1/status`. Then add `NET_BIND_SERVICE` to the non-root variant and explain what you see.
3. **Cause the delayed outage.** Goal: experience the fourth example. Tighten a namespace with running, non-compliant Pods. Observe that nothing happens. Delete one Pod and find the error.
4. **Compare root with root.** Goal: see what a user namespace changes. Run a container as root with and without `hostUsers: false`. Compare `/proc/self/uid_map`, and the owner of the process as seen from the node.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Configure a Security Context for a Pod or Container: `/docs/tasks/configure-pod-container/security-context/`
- Pod Security Standards: `/docs/concepts/security/pod-security-standards/`
- Pod Security Admission: `/docs/concepts/security/pod-security-admission/`
- Enforcing Pod Security Standards: `/docs/setup/best-practices/enforcing-pod-security-standards/`
- Enforce Pod Security Standards by Configuring the Built-in Admission Controller: `/docs/tasks/configure-pod-container/enforce-standards-admission-controller/`
- Enforce Pod Security Standards with Namespace Labels: `/docs/tasks/configure-pod-container/enforce-standards-namespace-labels/`
- Apply Pod Security Standards at the Cluster Level: `/docs/tutorials/security/cluster-level-pss/`
- Migrate from PodSecurityPolicy to the Built-In PodSecurity Admission Controller: `/docs/tasks/configure-pod-container/migrate-from-psp/`
- User Namespaces: `/docs/concepts/workloads/pods/user-namespaces/`
- Linux kernel security constraints for Pods and containers: `/docs/concepts/security/linux-kernel-security-constraints/`
- Restrict a Container's Access to Resources with AppArmor: `/docs/tutorials/security/apparmor/`
- Restrict a Container's Syscalls with seccomp, and Seccomp and Kubernetes: `/docs/tutorials/security/seccomp/`, `/docs/reference/node/seccomp/`
- Using sysctls in a Kubernetes Cluster: `/docs/tasks/administer-cluster/sysctl-cluster/`
- Runtime Class: `/docs/concepts/containers/runtime-class/`
- Kubernetes API Server Bypass Risks: `/docs/concepts/security/api-server-bypass-risks/`
- Role Based Access Control Good Practices: `/docs/concepts/security/rbac-good-practices/`
- Application Security Checklist: `/docs/concepts/security/application-security-checklist/`
- Debug Running Pods: `/docs/tasks/debug/debug-application/debug-running-pod/`
- Well-Known Labels, Annotations and Taints, and Audit Annotations: `/docs/reference/labels-annotations-taints/`, `/docs/reference/labels-annotations-taints/audit-annotations/`
- Feature Gates (including the removed gate `UserNamespacesPodSecurityStandards`): `/docs/reference/command-line-tools-reference/feature-gates/`
- kube-apiserver: `/docs/reference/command-line-tools-reference/kube-apiserver/`

Kubernetes Enhancement Proposals (the GitHub repository `kubernetes/enhancements`):

- KEP-2579 Pod Security Admission Control
- KEP-127 Support User Namespaces
- KEP-2763 Ambient capabilities
- KEP-24 AppArmor (version skew behaviour, as referenced in the source)

Source code (the GitHub repository `kubernetes/kubernetes` at tag v1.38.0):

- `staging/src/k8s.io/pod-security-admission/policy` (all `check_*.go` files, `checks.go`, `registry.go`, `helpers.go`, `visitor.go`)
- `staging/src/k8s.io/pod-security-admission/admission` (`admission.go`, `namespace.go`, `response.go`, `api/v1`, `api/validation`, `api/load`), `api/helpers.go`, `api/constants.go`, `metrics/metrics.go`
- `plugin/pkg/admission/security/podsecurity/admission.go`, `pkg/kubeapiserver/options/plugins.go`
- `staging/src/k8s.io/api/core/v1/types.go`, `pkg/apis/core/v1/defaults.go`, `pkg/apis/core/validation/validation.go`
- `pkg/securitycontext/util.go`, `pkg/kubelet/kuberuntime` (`security_context.go`, `security_context_others.go`, `helpers.go`, `kuberuntime_container.go`)
- `pkg/kubelet/lifecycle` (`handlers.go`, `predicate.go`), `pkg/kubelet/sysctl`, `pkg/kubelet/userns/userns_manager.go`, `pkg/security/apparmor`, `pkg/volume/volume_linux.go`
- `staging/src/k8s.io/cri-api/pkg/apis/runtime/v1/api.proto`, `staging/src/k8s.io/kubectl/pkg/cmd/debug/profiles.go`, `cmd/kubeadm/app/phases/controlplane/manifests.go`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`

Other projects:

- The GitHub repository `containerd/containerd` at tag v2.4.4: `internal/cri/server/container_create.go`, `internal/cri/opts/spec_opts.go`, `internal/cri/config/config_unix.go`, `pkg/oci/spec.go`
- Kernel documentation at v7.4: `Documentation/userspace-api/no_new_privs.rst`. Linux man-pages 6.21: `capabilities(7)`
- Shielder, "Kubernetes Non-Core Security Assessment", version 1.2, 2026-11-10, for the Open Source Technology Improvement Fund: section 5.6 on AppArmor `Localhost` profiles

## Self-check questions

1. You apply a Deployment in a namespace that enforces Restricted. kubectl says `created`. Where do you look to find out whether the Pods were accepted, and why was the Deployment not refused?
2. A container has `runAsUser: 1000`, `allowPrivilegeEscalation: false` and `capabilities.add: ["NET_BIND_SERVICE"]`. Can it open port 80 thanks to the capability?
3. An image has `USER app`, and the Pod sets only `runAsNonRoot: true`. What happens, and why does the kubelet not simply look up the user?
4. A plain Pod can use `NET_RAW` in a Baseline namespace. A Pod that lists `NET_RAW` under `capabilities.add` is refused there. Explain.
5. A namespace has `enforce: restricted` and `enforce-version: v1.34`. A Pod with `hostUsers: false` runs as root and otherwise satisfies Restricted. Is it admitted? What if the version is `latest`?
6. After tightening a namespace, everything keeps working. Three weeks later, half of the Pods are gone. What happened?
7. The user `ops` is exempt. Why are the Pods of a Deployment created by `ops` still refused, and what is the wrong way to fix it?
8. A namespace enforces Restricted. May you conclude that every container in it is confined by AppArmor?

> [!success]- Answers
> 1. At the events of the ReplicaSet, reason `FailedCreate`. `enforce` applies only to Pods, because a mutating webhook could still complete the Pod when it is created. The Deployment only leads to warnings and audit annotations.
> 2. No. A non-root process keeps capabilities over the execution of a program only through file capabilities or the ambient set. The ambient set is empty, and `no_new_privs` disables file capabilities. It may still succeed for another reason, if `net.ipv4.ip_unprivileged_port_start` is lowered in the pod.
> 3. The container stays in `CreateContainerConfigError`. The kubelet sees only the image's metadata, which contains the name and no number. The mapping is in a file inside the image, so the kubelet cannot verify it and refuses.
> 4. Baseline checks only what the Pod adds. `NET_RAW` is part of the runtime's default set (in containerd), which Baseline does not look at. It is not on the list of capabilities that may be added.
> 5. Not at `v1.34`: `runAsNonRoot` is required there without exception. At `latest` it is admitted, because since v1.35 `runAsNonRoot` and `runAsUser` are not checked for pods with their own user namespace.
> 6. Running Pods are not evaluated again. When they had to be replaced, for example during a node upgrade, the new Pods were refused. The dry run would have shown it before.
> 7. The ReplicaSet controller creates the Pods, and the exemption looks at the user of the request. The wrong fix is to exempt the controller's service account, because then everybody who can create a Deployment is exempt.
> 8. No. The node may have no AppArmor, in which case an unset field means no confinement. And both levels accept any `Localhost` profile that is loaded on the node, including one that restricts nothing.

**Next:** [[07 - Sandboxing and Runtime Security]]
