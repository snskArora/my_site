#kubernetes #ecosystem #operations

# Windows Nodes and Mixed-OS Clusters

> [!abstract] What you will learn
> - What Kubernetes v1.38 supports on Windows, and why every cluster still needs Linux nodes.
> - Which Pod fields the API server rejects for a Windows pod, and which ones are accepted but do nothing.
> - What HostProcess containers are, what they can do, and why they replace privileged containers.
> - How networking, storage, CPU and memory differ from a Linux node, down to the arithmetic of a CPU limit.
> - Why the Windows version of an image must fit the node, and how to schedule by operating system and build.
> - What goes wrong with DaemonSets in a mixed cluster, and how to prevent it.
> - How patching, upgrades, shutdown, logs and debugging differ, and when to avoid Windows nodes.

## Summary

A Kubernetes cluster can contain Windows nodes next to Linux nodes. The control plane runs only on Linux. A Windows node runs Windows builds of the kubelet, a container runtime, a network plugin and kube-proxy, and it runs only Windows containers. The API objects are the same, so a Deployment or a Service for a Windows application looks almost like any other.

Below the API much is different. Windows has no cgroups, no Linux namespaces, no numeric user IDs, no signals in the Linux sense and no out-of-memory killer. So a group of Pod fields has no meaning there. Three rules cover most of the practical work:

1. **Say where a pod belongs, twice.** Set `spec.os.name`, so that the API server and the kubelet can check the Pod, and set a node selector on `kubernetes.io/os`, because the scheduler does not read `os.name`.
2. **Match the Windows version.** A Windows container shares the kernel of its node, and the Windows version of its base image must fit the version of the node.
3. **Set limits and reserve memory.** A Windows node that runs out of physical memory becomes slow instead of killing something.

This file describes Kubernetes v1.38.0. Microsoft pages were read on 2026-12-28.

## What is supported

| Topic | State in v1.38 |
|---|---|
| Control plane on Windows | Not supported. Linux only |
| Worker node versions | Windows Server 2022 and Windows Server 2025 |
| Container isolation | Process isolation only. Kubernetes does not support Hyper-V isolation |
| Container runtime | containerd (stable on Windows since v1.20), or Mirantis Container Runtime |
| Adding nodes with kubeadm | Beta since v1.18 |
| Linux and Windows containers in one pod | Not possible |

**Process isolation** means that containers share the kernel of the host, as Linux containers do. **Hyper-V isolation** puts each container into a small virtual machine with its own Windows kernel. The second mode exists in Windows itself, but the Kubernetes documentation excludes it. The experimental support that Kubernetes once had was removed in v1.21.

The versions matter for planning. According to Microsoft, mainstream support for the Windows Server 2022 base images ended on 2026-10-13 and extended support runs to 2031-10-14. For Windows Server 2025 the dates are 2029-10-09 and 2034-10-10. Windows Server 2019 is still serviced by Microsoft, but it is no longer in the Kubernetes list.

The Kubernetes documentation suggests, as sensible defaults and not as a minimum, 4 CPU cores, 8 GB of memory and 50 GB of free disk. Images need the disk: it gives a range from 300 MB to more than 10 GB for one image.

### What works as usual

Deployments, StatefulSets, DaemonSets, Jobs, CronJobs, Services, probes, lifecycle hooks, ConfigMaps and Secrets, `emptyDir` volumes, `kubectl exec`, metrics, horizontal autoscaling, quotas and preemption are all documented as working with Windows containers.

### Feature gates for Windows

Only two Windows gates are left in v1.38.0. Everything else has graduated or was removed.

| Gate | Stage in v1.38 | Default | What it does |
|---|---|---|---|
| `WindowsGracefulNodeShutdown` | Beta since v1.34 | On | The kubelet ends pods in order when Windows shuts down. Needs more configuration, see below |
| `WindowsCPUAndMemoryAffinity` | Beta since v1.38 | On | CPU Manager, Memory Manager and Topology Manager on Windows. The default policies stay `none`, so nothing changes until you configure one |

HostProcess containers, `runAsUserName`, GMSA, direct server return and overlay networking are stable, and their gates no longer exist. The gate `WindowsHostNetwork` is gone because the feature behind it was withdrawn. A component that is started with a gate it does not know reports `unrecognized feature gate` and does not start, so remove old gates from your node configuration before an upgrade.

For the resource managers on Windows see [[07 - Node Resource Managers - CPU, Memory and Topology]].

## How a Windows node is built

```mermaid
flowchart TB
  API["kube-apiserver (on Linux)"]
  subgraph W["Windows node"]
    K["kubelet.exe"] --> C["containerd"]
    C --> HCS["Host Compute Service (HCS)"]
    C --> CNI["CNI plugin"]
    CNI --> HNS["Host Networking Service (HNS)"]
    KP["kube-proxy, mode kernelspace"] --> HNS
    HNS --> VS["Hyper-V virtual switch with VFP rules"]
    HCS --> P["pod: pause container and app containers"]
    P --> VS
  end
  K --> API
  KP --> API
```

Two Windows services do the work that Linux does with kernel calls:

- The **Host Compute Service** (HCS) manages containers.
- The **Host Networking Service** (HNS) manages virtual networks, endpoints (the network interfaces of containers), namespaces, and policies such as encapsulation, load balancing and address translation.

For each container Windows uses a **job object**. A job object is a kernel object that groups processes and applies limits to them. It has nothing to do with the Kubernetes Job. An ordinary container also gets a namespace filter that hides the host. The documentation states the consequence: no Windows container can run without this filter, so a container cannot assert system privileges on the host. That is why there are no privileged containers.

A pod also has a **pause container**, which holds the network endpoint of the pod while application containers restart. The pause image is itself a Windows image, so it must fit the Windows version of the node.

> [!warning] Check the pause image on Windows Server 2025
> The Windows page recommends `registry.k8s.io/pause:3.6`. According to the changelog in the Kubernetes source, version 3.6 added Windows Server 2022, and support for Windows Server 2025 came with 3.10.2. containerd v2.4.4 uses 3.10.2 by default. If your nodes run Windows Server 2025, check that nothing in your node setup pins an older pause image.

## Fields that do not apply

### What the API server rejects

If `spec.os.name` is `windows`, validation refuses the Pod when a Linux-only field is set. The documentation lists the fields. The table combines that list with the validation code of v1.38.0, which checks a few more.

| Level | Rejected fields | In the docs' list |
|---|---|---|
| Pod | `hostPID`, `hostIPC`, `shareProcessNamespace` | Yes |
| Pod | `hostUsers`, `resources` (pod-level resources) | No, only in the code |
| Pod `securityContext` | `runAsUser`, `runAsGroup`, `supplementalGroups`, `fsGroup`, `fsGroupChangePolicy`, `seLinuxOptions`, `seccompProfile`, `sysctls` | Yes |
| Pod `securityContext` | `appArmorProfile`, `supplementalGroupsPolicy`, `seLinuxChangePolicy` | No, only in the code |
| Container | `hostCgroupNamespace` | Yes |
| Container | `resources.limits.swap` | No, only in the code |
| Container `securityContext` | `runAsUser`, `runAsGroup`, `privileged`, `allowPrivilegeEscalation`, `capabilities`, `readOnlyRootFilesystem`, `procMount`, `seLinuxOptions`, `seccompProfile` | Yes |
| Container `securityContext` | `appArmorProfile`, `cgroupOptions` | No, only in the code |

The container rows cover init containers and ephemeral containers as well. The message is `cannot be set for a windows pod`, for pod-level resources `may not be set for a windows pod`. The check asks whether the field is *set*, not which value it has: `privileged: false` is rejected too. This breaks charts that write a hardened Linux security context into every Pod. Pod templates pass the same validation, so the API server already refuses the Deployment or DaemonSet that contains such a template.

The reverse check exists as well. With `os.name: linux`, any `windowsOptions` is rejected.

Two more operations are refused. A Windows pod cannot be resized in place (`windows pods cannot be resized`), and `lifecycle.stopSignal` accepts only `SIGTERM` and `SIGKILL`.

Why does the field exist? KEP-2802 gives the reason: admission needs to know the operating system. Without it, a policy may demand Linux settings from a Windows pod, or miss a check that matters. The Pod Security Standards use it this way. At the Restricted level, the controls on privilege escalation, seccomp and capabilities are required only if `os.name` is not `windows`. A Windows pod without `os.name` cannot satisfy that level in a useful way: it would have to set Linux fields to be admitted.

### What is accepted but has no effect

If you leave `os.name` out, the API server cannot know the target and accepts all of this. The settings then reach a Windows node.

| Field | On Windows, according to the documentation |
|---|---|
| Most of `securityContext` | Only `runAsNonRoot` and `windowsOptions` work |
| `runAsUser` | The documentation warns that the Pod stays in `ContainerCreating` |
| `runAsNonRoot: true` | Prevents a container from running as `ContainerAdministrator` |
| `hostNetwork` | Not possible for ordinary containers. Required for HostProcess |
| `dnsPolicy: ClusterFirstWithHostNet` | Not supported |
| `volumeDevices` | Not implemented, no raw block devices |
| `mountPropagation` | Not supported |
| `emptyDir.medium: Memory` | Not supported |
| `hugepages-*` resources | Not supported |
| `terminationGracePeriodSeconds` | Requires containerd |

> [!tip] Always set `os.name`
> **Documented:** the user guide says you can and should set `.spec.os.name` for every Pod. For Windows pods it turns silent problems into an error at `kubectl apply`.

For the general rules see [[06 - Pod Security - Security Contexts and Pod Security Standards]] and [[01 - Pods]].

## Identity and privilege

### Users

Windows identifies accounts by a security identifier (SID), not by a number that you can choose. Accounts live in a database, the Security Account Manager (SAM), and each container has its own copy. Host and container share no users, and neither do two containers.

Images bring two default accounts: `ContainerUser`, with few rights, and `ContainerAdministrator`, the closest thing to root. Nano Server images run as `ContainerUser` by default, Server Core images as `ContainerAdministrator`. So the default for the more common base image is the powerful one.

`securityContext.windowsOptions.runAsUserName` changes the account, for the pod or per container, and the container value wins. The format is `DOMAIN\USER`, with the domain optional. A user name has at most 20 characters.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: web-win
  namespace: shop
spec:
  os:
    name: windows
  nodeSelector:
    kubernetes.io/os: windows
  securityContext:
    runAsNonRoot: true
    windowsOptions:
      runAsUserName: "ContainerUser"
  containers:
  - name: web
    image: registry.example.com/web-win:1.4.2-ltsc2022
```

`runAsNonRoot` is checked by the kubelet, not by the API server. If the effective name is `ContainerAdministrator`, in any mix of upper and lower case, the kubelet refuses to start the container (`pkg/kubelet/kuberuntime/security_context_windows.go`).

### GMSA in outline

Many Windows applications authenticate against Active Directory, Microsoft's directory of users and machines. A **Group Managed Service Account** (GMSA) is a directory account whose password Windows manages itself. A container can carry such an identity:

1. An administrator creates the account in Active Directory and allows the nodes to use it.
2. A custom resource `GMSACredentialSpec` describes the account. It contains no secret.
3. RBAC (role-based access control) grants the pod's ServiceAccount the verb `use` on that resource.
4. The Pod names it in `windowsOptions.gmsaCredentialSpecName`.
5. A mutating webhook copies the full description into `windowsOptions.gmsaCredentialSpec`. A validating webhook checks the permission.
6. The runtime starts the container with that identity.

The custom resource and both webhooks are not part of Kubernetes. They come from `kubernetes-sigs/windows-gmsa` and you must install them. Because the check in step 5 is made by that webhook, treat it as a security component and watch its availability ([[05 - Admission Control, Webhooks and CEL Policies]]).

### HostProcess containers

A **HostProcess container** runs directly on the host, as ordinary processes. It is the Windows answer to the privileged container, stable since v1.26, and needs containerd 1.6 or later (1.7 recommended).

| Property | HostProcess container |
|---|---|
| Isolation | None for files and processes. A job object still applies resource limits |
| Network | The host's network. `hostNetwork: true` is required |
| Files | The host's filesystem, plus a new volume as a clean working directory |
| User | An account of the host: `NT AUTHORITY\SYSTEM`, `NT AUTHORITY\Local service`, `NT AUTHORITY\NetworkService`, or the name of a local user group |
| Image version | Does not have to match the node |
| Mixing | All containers of the pod must be HostProcess containers |
| Not supported | Mounting named pipes or Unix sockets as volumes. Use their path on the host |

Typical uses are network plugins, storage drivers, kube-proxy, device plugins, log collection and patching.

KEP-1981 explains the separate field. Reusing `privileged` was considered. It was rejected because a HostProcess container behaves very differently from a privileged Linux container, because the setting belongs next to `runAsUserName`, and because the API server could not tell which rule to apply without knowing the operating system. `hostNetwork: true` is demanded although the pod could not have any other network. The reason is that existing policy tools then notice the pod without changes.

The API server checks that the containers agree, that `hostNetwork` is true, and that privileged containers are allowed at all (`--allow-privileged`, which kubeadm sets). The Baseline and Restricted levels of Pod Security forbid `hostProcess: true`, so such pods need a namespace at the Privileged level.

> [!danger] The user account is the only fence
> A HostProcess container as `NT AUTHORITY\SYSTEM` controls the node. The documentation advises the least privileged account that works, normally `Local service`. For finer control, create a local group on the node, give it rights to exactly the files it needs, and put the group's name into `runAsUserName` (needs containerd 1.7).

### Secrets on the node

On Linux, Secret volumes live in memory. On Windows they are written **in clear text to the disk of the node**. The documentation asks for two measures: restrict access to the files with access control lists, and encrypt the volume with BitLocker. See [[08 - Secrets Management and Encryption at Rest]].

## Networking

Every pod has a virtual network adapter on a Hyper-V virtual switch. Settings such as DNS live in the Windows registry of the container, not in files. So a network plugin cannot simply mount an `/etc/resolv.conf`. It must call HNS. Linux plugins therefore do not work on Windows, and a mixed cluster needs a network solution with support for both.

### Network modes

| Mode | How packets travel | Plugins named in the documentation |
|---|---|---|
| L2bridge | Pods sit on the network of the nodes. Source hardware addresses are rewritten to the node's | win-bridge, Azure CNI, Flannel `host-gw` |
| L2tunnel | A special case of L2bridge, on Azure only | Azure CNI |
| Overlay | Packets are wrapped in VXLAN | win-overlay, Flannel VXLAN |
| Transparent | Packets are tunnelled with GENEVE or STT | ovn-kubernetes |
| NAT | Not used in Kubernetes | none |

The kubeadm page points to Calico as its example. Check the limits of the plugin before you design the cluster. Calico 3.33, for instance, lists IPv6, dual stack, WireGuard and its eBPF data plane as unsupported on Windows (read 2026-12-28). In general see [[01 - The Network Model and CNI]] and [[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]].

### Services

kube-proxy has one mode on Windows, `kernelspace`. It asks HNS to create load balancers, which become rules in the Virtual Filtering Platform (VFP), an extension of the virtual switch. There is no iptables and no nftables. The design is compared with the Linux modes in [[05 - kube-proxy and the Service Data Plane]].

| Feature | On Windows |
|---|---|
| ClusterIP, NodePort, LoadBalancer, ExternalName | Supported |
| `sessionAffinity: ClientIP` | From Windows Server 2022. A maximum sticky time cannot be set |
| Direct server return (DSR) | Stable. Turn it on with `--enable-dsr=true` on kube-proxy |
| `externalTrafficPolicy: Local` | Needs DSR |
| Annotation `preserve-destination: "true"` | The backend sees the Service address as destination. Needs DSR |
| Dual stack | Supported with L2bridge, not with overlay networks. Services with one address family |
| IPv6 only | Not supported |

**Direct server return** means that the answer of a backend goes straight to the client and does not pass the load balancer again. This saves work and time.

### What does not work

- More than 64 backend pods for one Service.
- Host networking, except for HostProcess pods.
- Reaching a NodePort from the same node. Other nodes and outside clients can.
- Reaching a Service address from the Windows host itself. Pods on it can.
- IPv6 between Windows pods on an overlay network.
- `ping` to destinations outside the pod's network. ICMP, the protocol of `ping`, is not translated. TCP and UDP work, so test with `curl`.

> [!warning] 64 backends is easy to exceed
> The limit is a documented one, and nothing in the API enforces it. A HorizontalPodAutoscaler with `maxReplicas: 100` can cross it. If Windows clients or Windows nodes handle the traffic of a Service, keep its number of pods at 64 or lower, or split it.

### DNS

A Linux pod has a list of search domains. A Windows pod has **one** DNS suffix, that of its own namespace. In namespace `shop`:

| Name | Resolves in a Windows pod |
|---|---|
| `web` | Yes, through the suffix `shop.svc.cluster.local` |
| `web.shop.svc.cluster.local` | Yes, a full name |
| `web.shop`, `web.shop.svc` | No. Windows treats a name with a dot as complete |

An application that moves from Linux with `db.data` in its configuration fails here. Use full names. The documentation recommends the PowerShell command `Resolve-DNSName` for tests, because the various resolvers on Windows behave slightly differently. Background: [[07 - Cluster DNS and Service Discovery]].

## Storage

Container files live on NTFS, the Windows file system. The storage page lists what is not supported on Windows nodes:

- `subPath` mounts, including a single key of a Secret through `subPath`
- a read-only root filesystem (read-only *volumes* work)
- raw block volumes
- memory as storage medium
- user and group ownership, permission bits and `defaultMode`
- NFS
- growing a mounted volume

Persistent storage therefore normally comes from a CSI driver (Container Storage Interface, the plugin standard for storage) with a Windows build. Its node part must format and mount disks, which an ordinary Windows container may not do. There are two ways:

| Way | How it works |
|---|---|
| **CSI Proxy** | A program installed on every Windows node. The driver's container is unprivileged and asks the proxy through named pipes. Stable since v1.22. You must install and update it on each node |
| **HostProcess driver** | The driver's node pods run as HostProcess containers and need no helper. The CSI Proxy project offers its code as a Go library for this, still marked alpha (read 2026-12-28) |

The driver's own documentation says which one it uses and what it can do on Windows. Do not assume that a driver which works on your Linux nodes supports Windows. The general design is in [[03 - CSI and How Storage Drivers Work]].

Paths need care too. Inside the container use `C:\data` or `/data`. In a YAML string in double quotes, write the backslash twice.

## CPU and memory

### How limits and requests apply

The kubelet turns a container's limits into settings of its job object. It reads only the limits. Requests are used by the scheduler and are not passed to Windows at all (`pkg/kubelet/kuberuntime/kuberuntime_container_windows.go`).

| Setting | Linux | Windows |
|---|---|---|
| CPU request | A weight when CPU is scarce | Scheduling only. Windows cannot guarantee a minimum |
| CPU limit | Quota per period | A hard cap in units of 1/10,000 of the whole node |
| Memory request | Scheduling, eviction order | The same |
| Memory limit | The kernel kills at the limit | A cap on the memory the job can *commit* |

**Committed memory** is memory that Windows has promised to a process, whether it is in physical memory or in the page file, the swap space of Windows. When the job reaches its limit, it cannot commit more, so a further allocation fails. What happens then is up to the application: a clean error, an exception, or an exit. It is not the `OOMKilled` that you know from Linux.

### No out-of-memory killer

The documentation says it directly: Windows has no process killer for memory. All allocations are virtual, and page files are mandatory. When physical memory is full, processes are paged to disk and the node becomes slow. So one pod without a memory limit can slow down everything on the node, the kubelet included.

This leads to three documented rules:

- **Set CPU and memory limits on all containers.** Pods without limits can over-provision the node and, in extreme cases, make it unhealthy.
- **Reserve at least 2 GiB of memory** for the system with `--system-reserved` and `--kube-reserved`.
- **Give the kubelet a higher priority** with `--windows-priorityclass=ABOVE_NORMAL_PRIORITY_CLASS` or above. The default in the code is `NORMAL_PRIORITY_CLASS`.

The reservations are bookkeeping. They reduce `status.allocatable`, so the scheduler places fewer pods. They do not limit pods as a group, as the `kubepods` cgroup does on Linux. `enforceNodeAllocatable` is not implemented. Reserve generously, because nothing protects the reserve.

### Eviction

The kubelet can still evict pods under pressure. On Windows the signal `memory.available` is the commit limit of the node minus the total commit, and the default hard threshold is 500Mi instead of 100Mi. The disk thresholds are `nodefs.available<10%` and `imagefs.available<15%`. There are no inode thresholds. `PIDPressure` is not implemented.

The commit limit grows with the page file. A large page file therefore delays eviction, and the node may page heavily for a long time before the kubelet acts. The worked example below shows this. The general mechanism is in [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]].

### Metrics changed in v1.38

> [!warning] Windows memory values can jump after the upgrade to v1.38
> The metrics `node_memory_working_set_bytes`, `pod_memory_working_set_bytes` and `container_memory_working_set_bytes` of the kubelet now report *committed* memory on Windows. The changelog warns that the values seen by `kubectl top` and by memory-based autoscaling may rise without any change in the workload. Check alerts and HorizontalPodAutoscalers on memory before you upgrade.

## Windows versions and images

A Linux image runs on almost any recent kernel. Windows is stricter. The Kubernetes documentation states the rule: the version of the host must match the version of the container's base image.

A Windows version has four parts, for example 10.0.14393.103: major, minor, build and revision. The **build** identifies the release. The **revision** changes with each monthly update.

| Product | Build label value |
|---|---|
| Windows Server 2022 | `10.0.20348` |
| Windows Server 2025 | `10.0.26100` |

- **The build must fit.** Microsoft describes that Windows refuses to start a process-isolated container whose build differs, with the error `The operating system of the container does not match the operating system of the host.`
- **The revision does not have to match** for hosts and images from version 1809 on. You can patch nodes and images at different times. Microsoft still recommends updating both.

> [!question] Can Windows Server 2022 images run on Windows Server 2025 nodes?
> Microsoft's compatibility table marks this combination as supported with process isolation. The text on the same page names only Windows 11 as the exception to the matching rule, and the Kubernetes documentation demands a match. Treat a match as the rule. If you want to depend on the exception, test your own image on a Windows Server 2025 node first.

An image tag can cover several systems. A multi-platform image index lists one entry per operating system, architecture and, for Windows, version, and the runtime picks the fitting one ([[02 - Containers from First Principles]]). If you build your own images, build one per Windows version and publish them under one index. Then the same tag works on all nodes, and the pod needs no build selector.

## Scheduling in a mixed cluster

### Who looks at what

| Field or label | API server | Scheduler | Kubelet |
|---|---|---|---|
| `spec.os.name` | Validates other fields | **Ignores it** | Rejects a mismatch, reason `PodOSNotSupported` |
| `nodeSelector` on `kubernetes.io/os` | Stores it | Obeys it | Checks node affinity again |
| *Label* `kubernetes.io/os` on the Pod | Stores it | Ignores it | Rejects a mismatch, reason `PodOSSelectorNodeLabelDoesNotMatch` |
| Taint on the node | Stores it | Obeys `NoSchedule` | Checks only `NoExecute` |

The kubelet sets `kubernetes.io/os` and `kubernetes.io/arch` on every Node and `node.kubernetes.io/windows-build` on Windows nodes. You do not maintain them.

### The recommended pattern

A new cluster could give every Pod a node selector. In real clusters there are charts and operators that were written for Linux only and set nothing. The documented answer is to protect the Windows nodes with a taint, so that old Linux workloads stay away without a change. The kubelet sets it at registration:

```text
--register-with-taints=os=windows:NoSchedule
```

The flag acts only when the Node object is created. For an existing node, use `kubectl taint`. A Windows pod then needs both parts:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web-win
  namespace: shop
spec:
  replicas: 3
  selector:
    matchLabels:
      app: web-win
  template:
    metadata:
      labels:
        app: web-win
    spec:
      os:
        name: windows
      nodeSelector:
        kubernetes.io/os: windows
        node.kubernetes.io/windows-build: "10.0.20348"
      tolerations:
      - key: os
        operator: Equal
        value: windows
        effect: NoSchedule
      containers:
      - name: web
        image: registry.example.com/web-win:1.4.2-ltsc2022
        ports:
        - containerPort: 8080
        resources:
          requests:
            cpu: 500m
            memory: 1Gi
          limits:
            cpu: "2"
            memory: 1Gi
```

The toleration only *allows* the pod on the tainted nodes. The selector is what sends it there. See [[03 - Placement - Affinity, Taints and Topology Spread]].

### One RuntimeClass per Windows version

To avoid repeating this in every manifest, put it into a RuntimeClass. A RuntimeClass names a runtime configuration (the handler) and can carry scheduling rules. At admission its node selector and tolerations are merged into the Pod. If the selectors conflict, the Pod is rejected.

```yaml
apiVersion: node.k8s.io/v1
kind: RuntimeClass
metadata:
  name: windows-2022
handler: runhcs-wcow-process
scheduling:
  nodeSelector:
    kubernetes.io/os: windows
    kubernetes.io/arch: amd64
    node.kubernetes.io/windows-build: "10.0.20348"
  tolerations:
  - key: os
    operator: Equal
    value: windows
    effect: NoSchedule
```

Pods then set `runtimeClassName: windows-2022` and `os.name: windows`. The handler must exist in the runtime's configuration. `runhcs-wcow-process` is the default handler of containerd v2.4.4 on Windows. Its configuration also contains a Hyper-V handler, but remember that Kubernetes does not support that mode.

### DaemonSets

A DaemonSet runs a pod on every node it matches ([[06 - DaemonSets]]). In a mixed cluster this is the most common source of trouble, because a DaemonSet without a node selector matches the Windows nodes too. The taint helps only partly. Agents often tolerate everything with `operator: Exists`, in order to run on control plane nodes, and that includes your Windows taint.

What you see depends on `os.name`:

- **Not set.** The pod is bound to the Windows node and stays there, typically with `ErrImgPull` or `ImagePullBackOff`, or in `ContainerCreating`. The DaemonSet never becomes fully available, and a rolling update can stop there, because the unavailable pod uses up `maxUnavailable`.
- **`linux`.** The kubelet rejects the pod, and its phase becomes `Failed`. The DaemonSet controller deletes it, records the event `FailedDaemonPod`, and creates a new one, with a growing delay. This never ends.

The fix is one selector in every Linux DaemonSet:

```yaml
nodeSelector:
  kubernetes.io/os: linux
```

kubeadm does this for its own kube-proxy DaemonSet and for CoreDNS. As a result, **a kubeadm cluster has no kube-proxy on a new Windows node until you deploy a Windows version**, usually together with the network plugin.

An agent for both systems normally needs two DaemonSets, one per operating system, because mounts, security context and often the image differ.

## Node lifecycle

### Adding a node

The kubeadm page describes four steps, on Windows Server 2022 or later: install containerd, install kubeadm and the kubelet with the scripts of `kubernetes-sigs/sig-windows-tools`, run `kubeadm join`, and set up the network plugin. Unlike on Linux, the last step is more than one `kubectl apply`, and the plugin on the Linux nodes must be prepared to work with the one on Windows. The Linux side is in [[02 - Building a Cluster with kubeadm]] and [[04 - Node Operating System, Kernel and Runtime Setup]].

### Upgrading Kubernetes

The order is as on Linux: control plane first, then node by node. On each node replace `kubeadm.exe`, drain, run `kubeadm upgrade node`, replace `kubelet.exe` and restart its service, then uncordon. If kube-proxy runs as a Windows service, replace it as well. If it runs as a HostProcess pod, apply a new manifest. The version skew policy is the same ([[06 - Upgrades, Version Skew and API Deprecations]]).

### Patching Windows

There are two different events:

| Event | What changes | What you must do |
|---|---|---|
| Monthly update | The revision | Drain, patch, restart, uncordon. Images keep working. Rebuild them for their own security fixes |
| New Windows Server release | The build | Add new nodes, build images for the new version, move workloads, remove old nodes |

> [!tip] Replace nodes for a new release
> **Rule of thumb:** do not upgrade the operating system of a node in place. Add a pool of nodes with the new version and let the build label steer workloads across. Both versions then run side by side and you can go back. Test it with one Deployment first.

### Graceful shutdown

On Windows, graceful node shutdown needs three things: the gate `WindowsGracefulNodeShutdown` (on by default), a configured `shutdownGracePeriod`, and a kubelet that runs *as a Windows service*. The kubelet must itself be registered with the service manager, because it asks Windows to delay the shutdown. If it is not, it logs an error and continues without the feature. A started shutdown cannot be cancelled on Windows.

> [!warning] A service wrapper does not count
> The setup script to which the kubeadm page points starts the kubelet through PowerShell with a wrapper called nssm, and does not pass `--windows-service` (read 2026-12-28). In the v1.38.0 code the shutdown manager starts only if the kubelet has registered itself as a service, which this flag does. My reading is that nodes built this way do not shut down gracefully. Look for `Failed to start node shutdown manager` in the kubelet log, and drain nodes before you restart them.

Without graceful shutdown, a restart is a sudden failure from the view of the cluster. See [[10 - Disruptions, Eviction and Graceful Shutdown]].

## Worked examples

### Example 1: what a CPU limit becomes

> [!info] Illustrative, calculated with the formula in `calculateCPUMaximum` (`pkg/kubelet/kuberuntime/kuberuntime_container_windows.go`, v1.38.0).

The kubelet computes `cpuMaximum = 10 × limit in millicores ÷ number of logical processors`, as a whole number, and keeps it between 1 and 10,000. The value 10,000 means the whole node.

| Limit | Processors | Calculation | `cpuMaximum` | Share of the node | Effective CPU |
|---|---|---|---|---|---|
| `500m` | 8 | 10 × 500 ÷ 8 | 625 | 6.25% | 0.5 |
| `2` | 8 | 10 × 2000 ÷ 8 | 2500 | 25% | 2 |
| `100m` | 64 | 10 × 100 ÷ 64 = 15.6 | 15 | 0.15% | 0.096 |

The same limit gives a different number on a different node, but the same amount of CPU, apart from rounding. On very large nodes the rounding of small limits becomes visible. The CPU *request* appears nowhere in the formula.

### Example 2: memory on a node with a page file

> [!info] Illustrative numbers. Allocatable follows `GetNodeAllocatableReservation` in `pkg/kubelet/cm/container_manager_windows.go`, the eviction signal follows the documentation.

A node has 32 GiB of physical memory. `systemReserved` and `kubeReserved` are 1 GiB each. The hard eviction threshold is the default, 500Mi. Assume that Windows reports a commit limit of 40 GiB.

1. Capacity is the physical memory: 32,768 MiB.
2. Allocatable is 32,768 − 1,024 − 1,024 − 500 = **30,220 MiB**. The scheduler fills the node up to this sum of memory requests.
3. The kubelet evicts when commit limit minus total commit is below 500 MiB, so at a total commit above 40,960 − 500 = **40,460 MiB**.
4. Between 32,768 and 40,460 MiB lie about 7.5 GiB in which more memory can be committed than physically exists. Windows can page there, and no eviction happens.

If every container has a memory limit equal to its request, the pods together cannot commit more than 30,220 MiB, and the node stays out of this zone unless system processes use far more than their reserve. With requests of 1Gi and no limits, nothing stops the pods from entering it. That is the reason behind the advice to set limits.

### Example 3: a Linux agent meets a Windows node

> [!info] Illustrative sequence, derived from `pkg/kubelet/lifecycle/predicate.go`, `pkg/kubelet/kubelet.go` and `pkg/controller/daemon/daemon_controller.go`.

A log agent DaemonSet has `os.name: linux`, a toleration with `operator: Exists`, and no node selector. A Windows node joins.

```mermaid
sequenceDiagram
  participant D as "DaemonSet controller"
  participant A as "API server"
  participant S as "Scheduler"
  participant K as "kubelet (Windows)"
  D->>A: "create Pod for the new node"
  S->>A: "bind: taint tolerated, os.name not considered"
  A-->>K: "watch: Pod for this node"
  K->>K: "os.name is linux, node is windows"
  K->>A: "event PodOSNotSupported, status Failed"
  A-->>D: "watch: Pod failed"
  D->>A: "event FailedDaemonPod, delete Pod"
  Note over D,K: "repeats with a growing delay"
```

With `nodeSelector: {kubernetes.io/os: linux}` in the template, the controller no longer counts the node as eligible, and the first step never happens.

### Example 4: a HostProcess DaemonSet

> [!info] Illustrative manifest. It shows the required settings together, not a real product.

```yaml
apiVersion: apps/v1
kind: DaemonSet
metadata:
  name: win-node-agent
  namespace: node-agents
spec:
  selector:
    matchLabels:
      app: win-node-agent
  template:
    metadata:
      labels:
        app: win-node-agent
    spec:
      os:
        name: windows
      nodeSelector:
        kubernetes.io/os: windows
      tolerations:
      - key: os
        operator: Equal
        value: windows
        effect: NoSchedule
      hostNetwork: true
      securityContext:
        windowsOptions:
          hostProcess: true
          runAsUserName: "NT AUTHORITY\\Local service"
      containers:
      - name: agent
        image: registry.example.com/win-node-agent:2.0.0
        resources:
          limits:
            cpu: 200m
            memory: 256Mi
```

Remove `hostNetwork: true`, and the manifest is refused with `hostNetwork must be true if pod contains any hostProcess containers`. The API server refuses the DaemonSet itself, because its template passes the same validation as a Pod. Pod Security behaves differently: if the namespace enforces the Baseline level, the DaemonSet is accepted, but its Pods are not created.

## Good practice

| Advice | Kind |
|---|---|
| Set `os.name` and a node selector on `kubernetes.io/os` in every Pod template, for Linux as well | **Documented** |
| Taint Windows nodes when they register | **Documented** |
| Set CPU and memory limits on every Windows container and reserve at least 2 GiB | **Documented** |
| Restrict access to Secret files on the node and use BitLocker | **Documented** |
| Run HostProcess containers with the least privileged account | **Documented** |
| Set memory requests equal to limits on Windows. Reason: Example 2. Test: load the node fully and watch its paging | **Rule of thumb** |
| Run ordinary containers as `ContainerUser` with `runAsNonRoot: true`. Reason: Server Core images start as administrator. Test: run the application's tests under that account | **Rule of thumb** |
| Keep system components on Linux nodes and use Windows nodes only for applications that need Windows. Reason: most add-ons are built and tested on Linux. Test: list the add-ons that have a Windows build | **Rule of thumb** |
| Pull large base images in advance when you build the node image. Reason: a first pull of several gigabytes delays every new node. Test: measure the time from node Ready to pod Ready | **Rule of thumb** |

### When to avoid Windows nodes

Use them for software that needs Windows, such as applications on the older .NET Framework or IIS, Microsoft's web server. Look for another way when:

- the application can run on Linux, for example after a move to current .NET. Then a Linux image is smaller and has none of these limits;
- it needs a graphical desktop, a driver of its own, or a different Windows kernel. A virtual machine fits better ([[06 - Virtual Machines, Serverless and WebAssembly on Kubernetes]]);
- untrusted tenants share the nodes. Process isolation shares the kernel, and Hyper-V isolation is not supported ([[07 - Sandboxing and Runtime Security]]);
- you need features from the "not supported" lists above, such as more than 64 backends or IPv6 only;
- there are only one or two such applications and nobody in the team runs Windows servers. A mixed cluster means two operating systems to patch, two network data planes and two sets of agents.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Pod or Deployment rejected with `cannot be set for a windows pod` | A Linux security field in the template, often from a chart | Remove the field for Windows, even if its value is `false` |
| Pod `Failed`, reason `PodOSNotSupported` | `os.name` does not match the node | Add the node selector |
| `ErrImgPull` or `ImagePullBackOff` right after scheduling | A Linux image on a Windows node or the reverse, or no image for this Windows version | Fix the selector, or add the version to the image index |
| Container fails with `The operating system of the container does not match the operating system of the host` | The Windows build of the image differs from the node | Select nodes with `windows-build`, or rebuild the image |
| All pods on one node stay in `ContainerCreating` or restart | The pause image does not fit the Windows version, or the network plugin is not ready | Check the sandbox image in the containerd configuration, then the plugin |
| Pod stays in `ContainerCreating`, `os.name` not set | `runAsUser` on a Windows pod | Use `runAsUserName` and set `os.name` |
| A DaemonSet never becomes ready after a Windows node joined | It has no selector for Linux | Add `kubernetes.io/os: linux` |
| Service addresses do not work from pods on a new Windows node | No kube-proxy for Windows was deployed | Deploy it with the network plugin |
| `ping` to the internet fails, applications work | ICMP is not translated | Test with `curl` |
| A short name such as `db.data` does not resolve | A single DNS suffix on Windows | Use the full name |
| Node very slow, heavy disk activity, nothing killed | More memory committed than physically present | Set limits, raise the reservation, spread the pods |
| HostProcess container fails with `failed to logon user: Access is denied` | containerd runs under a user account | Run containerd as `LocalSystem` or `LocalService` |
| GMSA pod starts, but `nltest.exe /parentdomain` fails | The credential spec did not reach the container | Check the GMSA webhooks and the ServiceAccount's permission |
| kube-proxy or the kubelet does not start after an upgrade, `unrecognized feature gate` | A removed gate such as `WinDSR` is still set | Delete it |

## Debugging

Work from the outside inwards:

1. **Is it the right node?** `kubectl get pod -o wide`, then `kubectl get nodes -L kubernetes.io/os,node.kubernetes.io/windows-build`.
2. **What do the events say?** `kubectl describe pod`. A mismatch of operating system or version shows here.
3. **One pod or all pods on the node?** All pods points to the pause image, the network plugin or kube-proxy. One pod points to its image or its fields.
4. **Name, address or application?** From a Windows pod, test the full DNS name with `Resolve-DNSName`, then the Service address with `curl.exe`, then a pod address.

**Application logs.** Many Windows applications write to the event log or to ETW (Event Tracing for Windows), and not to standard output, so `kubectl logs` is empty. The documentation recommends Microsoft's LogMonitor. It runs as the entry point in the container and copies such sources to standard output. See [[01 - Logging]].

**Node logs.** The kubelet writes to files, because there is no journal. The documentation gives `C:\var\logs` as the default and mentions that many tools use `C:\var\log\kubelet`. Container logs are under `C:\var\log\pods`. With the node log query enabled on the kubelet, you can read service logs from the Windows application log without logging on to the node.

**A shell on the node.** Since v1.38, `kubectl debug node/<name> --profile=sysadmin` recognises a Windows node and starts the debug pod as a HostProcess container with the account `NT AUTHORITY\SYSTEM`. You still have to choose an image that contains Windows tools. The pod has full control of the node, so delete it afterwards.

**The network.** In an administrator's PowerShell on the node, `Get-HnsNetwork` lists the HNS networks. An empty list means that the network plugin has not created its network. If virtual adapters of containers disappear, the debugging page suggests setting `--hostname-override` on kube-proxy. On virtual machines, MAC address spoofing must be allowed on the network adapters.

**The node as a whole.** The project provides a test suite, Windows Operational Readiness, that checks a mixed cluster.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Pause image | Recommended is `pause:3.6` (Windows containers in Kubernetes) | Windows Server 2025 was added in 3.10.2 (`build/pause/CHANGELOG.md`) | On Windows Server 2025 use a newer pause image |
| `WinDSR`, `WinOverlay` gates | DSR requires enabling the gate `WinDSR` (Virtual IPs and Service Proxies) | Both gates were removed in v1.38 (`CHANGELOG/CHANGELOG-1.38.md`) | Set only `--enable-dsr` or `winkernel.enableDSR`. With the gate, kube-proxy does not start |
| Rejected fields | A list of 21 fields (Windows containers in Kubernetes) | Also rejects `hostUsers`, pod-level `resources`, AppArmor, `supplementalGroupsPolicy`, `seLinuxChangePolicy`, `cgroupOptions` and swap limits (`pkg/apis/core/validation/validation.go`) | Use the table in this file |
| Memory eviction | "The kubelet does not take OOM eviction actions" (Windows containers in Kubernetes). Another page describes the signal and the 500Mi default (Node-pressure Eviction) | Evicts on `memory.available` (`pkg/kubelet/eviction/helpers_windows.go`, `defaults_windows.go`) | Expect evictions, but late |
| Swap | The kubelet does not start on a Windows node with swap disabled (Swap memory management) | No such check found in the Windows container manager (`pkg/kubelet/cm/container_manager_windows.go`) | Keep the page file on. Do not rely on the kubelet to notice that it is missing |
| GMSA names | An example uses `gmsaCredentialSpecName: gmsa-Webapp1` and a resource named `gmsa-WebApp1` (Configure GMSA) | The name must be a DNS subdomain in lower case (`pkg/apis/core/validation/validation.go`) | Use lower case names |
| `subPath` | Not supported on Windows (Windows Storage) | Contains a Windows implementation (`pkg/volume/util/subpath/subpath_windows.go`) | It may work. Do not build on it |
| In-tree volumes | `azureFile` and `vsphereVolume` are supported in-tree plugins (Windows Storage) | Both drivers were removed in v1.30, as the Volume Types page and the source tree show. Operations go to CSI drivers | Install the CSI driver |

Two examples in the user guide also need care. The RuntimeClass named `windows-2019` selects the build of Windows Server 2022, and its Deployment uses an image for 2019, which does not fit.

## Checklist

- [ ] The control plane, CoreDNS and other system components have Linux nodes to run on.
- [ ] All Windows nodes run Windows Server 2022 or 2025.
- [ ] Every Windows Pod template sets `os.name: windows`, a node selector and the toleration.
- [ ] Every Linux DaemonSet selects `kubernetes.io/os: linux`.
- [ ] Windows nodes register with a taint.
- [ ] Image versions, node builds and the pause image fit together.
- [ ] Every Windows container has CPU and memory limits, and each node reserves at least 2 GiB.
- [ ] The network plugin supports both systems, and kube-proxy for Windows is deployed.
- [ ] No Service that Windows nodes handle has more than 64 backends.
- [ ] Applications use full DNS names.
- [ ] The storage driver documents Windows support.
- [ ] HostProcess pods are limited to a few namespaces and use the weakest possible account.
- [ ] Secret files on Windows nodes are protected by access rights and disk encryption.
- [ ] Alerts on Windows memory were reviewed for v1.38.
- [ ] Nodes are drained before every restart.

## Try it yourself

These need a throwaway cluster with at least one Linux and one Windows node that you can afford to break.

1. **Trigger each rejection.** Goal: learn which component says no. Create a Pod with `os.name: windows` and `privileged: false`, then one without a node selector that lands on a Linux node. Observe where each error appears: in the answer to `kubectl apply`, in an event, or in the Pod's status.
2. **Break a DaemonSet.** Goal: recognise the pattern. Run a Linux DaemonSet that tolerates everything, first without `os.name`, then with `os.name: linux`. Compare Pods and events on the Windows node.
3. **Fill the memory.** Goal: see the missing out-of-memory killer. Run a pod that allocates memory, once with a limit and once without. Watch the container, the node's paging and the response time of other pods.

## Sources

Official Kubernetes documentation (kubernetes.io, repository state of 2026-12-27):

- Windows containers in Kubernetes: `/docs/concepts/windows/intro/`
- Guide for Running Windows Containers in Kubernetes: `/docs/concepts/windows/user-guide/`
- Networking on Windows: `/docs/concepts/services-networking/windows-networking/`
- Windows Storage: `/docs/concepts/storage/windows-storage/`
- Security For Windows Nodes: `/docs/concepts/security/windows-security/`
- Resource Management for Windows nodes: `/docs/concepts/configuration/windows-resource-management/`
- Create a Windows HostProcess Pod: `/docs/tasks/configure-pod-container/create-hostprocess-pod/`
- Configure RunAsUserName for Windows pods and containers: `/docs/tasks/configure-pod-container/configure-runasusername/`
- Configure GMSA for Windows Pods and containers: `/docs/tasks/configure-pod-container/configure-gmsa/`
- Adding Windows worker nodes: `/docs/tasks/administer-cluster/kubeadm/adding-windows-nodes/`
- Upgrading Windows nodes: `/docs/tasks/administer-cluster/kubeadm/upgrading-windows-nodes/`
- Windows debugging tips: `/docs/tasks/debug/debug-cluster/windows/`
- Virtual IPs and Service Proxies: `/docs/reference/networking/virtual-ips/`
- DNS for Services and Pods: `/docs/concepts/services-networking/dns-pod-service/`
- IPv4/IPv6 dual-stack: `/docs/concepts/services-networking/dual-stack/`
- Pods (Pod OS): `/docs/concepts/workloads/pods/`
- Pod Security Standards: `/docs/concepts/security/pod-security-standards/`
- Runtime Class: `/docs/concepts/containers/runtime-class/`
- Volumes (Windows CSI proxy): `/docs/concepts/storage/volumes/`, and Volume Types: `/docs/reference/storage/volume-types/`
- Projected Volumes: `/docs/concepts/storage/projected-volumes/`
- Node-pressure Eviction: `/docs/concepts/scheduling-eviction/node-pressure-eviction/`
- Node Shutdowns: `/docs/concepts/cluster-administration/node-shutdown/`
- Swap memory management: `/docs/concepts/cluster-administration/swap-memory-management/`
- Logging Architecture: `/docs/concepts/cluster-administration/logging/`, and System Logs: `/docs/concepts/cluster-administration/system-logs/`
- Well-Known Labels, Annotations and Taints: `/docs/reference/labels-annotations-taints/`

KEPs, in the GitHub repository `kubernetes/enhancements`:

- KEP-1981: Windows Privileged Container Support
- KEP-2802: Identify Pod's OS during API Server admission
- KEP-3503: Host Network Support for Windows Pods (withdrawn)
- KEP-4802: Windows Graceful Node Shutdown
- KEP-4885: Windows CPU and Memory Affinity
- KEP-5100: DSR and Overlay support in Windows kube-proxy

The GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/apis/core/validation/validation.go` (`validateWindows`, `validateLinux`, `validatePodResources`, `validateWindowsSecurityContextOptions`, `validateWindowsHostProcessPod`, `validateStopSignal`)
- `pkg/kubelet/kuberuntime/kuberuntime_container_windows.go`, `security_context_windows.go`
- `pkg/kubelet/lifecycle/predicate.go`, `pkg/kubelet/kubelet.go`, `pkg/kubelet/kubelet_node_status_windows.go`
- `pkg/kubelet/eviction/defaults_windows.go`, `helpers_windows.go`
- `pkg/kubelet/cm/container_manager_windows.go`, `pkg/kubelet/winstats/perfcounter_nodestats_windows.go`
- `pkg/kubelet/nodeshutdown/nodeshutdown_manager_windows.go`, `pkg/windows/service/service.go`, `cmd/kubelet/app/init_windows.go`, `cmd/kubelet/app/options/osflags_windows.go`
- `pkg/proxy/winkernel/`, `cmd/kube-proxy/app/server_windows.go`, `cmd/kube-proxy/app/init_windows.go`
- `pkg/controller/daemon/daemon_controller.go`, `cmd/kubeadm/app/phases/addons/`
- `staging/src/k8s.io/kubectl/pkg/cmd/debug/profiles.go`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`, `build/pause/CHANGELOG.md`, `CHANGELOG/CHANGELOG-1.38.md`

Other projects and vendors, read 2026-12-28:

- Microsoft Learn: Windows container version compatibility; Isolation modes; Base image servicing lifecycles; Implementing resource controls; JOBOBJECT_EXTENDED_LIMIT_INFORMATION
- The GitHub repository `kubernetes-csi/csi-proxy`, `README.md` on the main branch
- The GitHub repository `kubernetes-sigs/sig-windows-tools`, `hostprocess/PrepareNode.ps1` on the main branch
- The GitHub repository `containerd/containerd` at tag v2.4.4, `internal/cri/config/config.go` and `config_windows.go`
- Calico 3.33 documentation: limitations and known issues of Calico for Windows

## Self-check questions

1. A Pod has `os.name: windows` and no node selector. Which component places it wrongly, which one notices, and what does the Pod show?
2. A chart sets `allowPrivilegeEscalation: false` everywhere. Why does the API server refuse its Windows Deployment, although the setting is harmless?
3. Why does a HostProcess Pod need `hostNetwork: true`, although it could not have another network?
4. You taint the Windows nodes. Why can a Linux DaemonSet still end up on them, and what is the reliable fix?
5. A container has a CPU limit of 1 on a node with 16 logical processors. What is `cpuMaximum`? What does a CPU request of 500m add on a busy node?
6. A Windows node pages heavily and answers slowly. No pod is evicted. Explain it with the eviction signal.
7. You install the monthly update on the nodes. Must you rebuild the images? And when you move to Windows Server 2025?
8. An application in namespace `shop` reaches `web` but not `orders.sales`. Why?

> [!success]- Answers
> 1. The scheduler, because it ignores `os.name`. The kubelet of the Linux node notices and rejects the Pod. The phase is `Failed` with the reason `PodOSNotSupported`.
> 2. With `os.name: windows`, validation refuses the field whenever it is set, whatever its value, and Pod templates are validated like Pods. Remove it for Windows.
> 3. The API demands it, so that existing policy tools which look at `hostNetwork` detect these powerful Pods without changes.
> 4. Agents often tolerate all taints with `operator: Exists`. A node selector `kubernetes.io/os: linux` makes the Windows nodes ineligible.
> 5. 10 × 1000 ÷ 16 = 625, or 6.25% of the node. The request adds nothing at run time. It only counted when the scheduler placed the Pod.
> 6. The signal is the commit limit minus the total commit, and the commit limit includes the page file. Physical memory can be exhausted while more than 500Mi can still be committed.
> 7. Not for compatibility, because only the revision changes. You should still rebuild them for their own security fixes. A new release changes the build, so plan images for it.
> 8. A Windows pod has one DNS suffix, that of its own namespace, and treats a name with a dot as complete. Use `orders.sales.svc.cluster.local`.

**Next:** [[Kubernetes/12 Platforms/_landing]]
