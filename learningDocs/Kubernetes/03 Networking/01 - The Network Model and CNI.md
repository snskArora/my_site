#kubernetes #networking

# The Network Model and CNI

> [!abstract] What you will learn
> - What the Kubernetes network model promises, what it leaves open, and why it gives every pod its own IP address.
> - Who builds the pod network, step by step: kubelet, container runtime, CNI plugin, IPAM plugin.
> - The CNI contract in full: configuration lists, chaining, ADD, DEL, CHECK, STATUS, GC and VERSION, results and errors, and which of these containerd and CRI-O really use.
> - How an address is chosen and released, how addresses leak, and how a node gets its range from the node IPAM controller.
> - How to size pod ranges, with arithmetic, and which of these choices you cannot change later.
> - What MTU, dual-stack, `hostPort`, `hostNetwork` and extra network interfaces mean at this layer.
> - How a broken plugin shows up in nodes, events and logs, and how to find the failing step.

## Summary

Kubernetes makes one simple promise about pods: every pod gets its own IP address, and every pod can reach every other pod at that address, on any node, without address translation. This is the **network model**. Kubernetes states the promise but does not implement it. A separate product, the **network plugin**, does.

The connection between the two is the **Container Network Interface (CNI)**, a specification for small programs that attach a container to a network. The chain of calls is short:

1. The scheduler binds a pod to a node. The kubelet there asks the container runtime for a sandbox.
2. The runtime creates a Linux network namespace, which is a private copy of the network stack.
3. The runtime, not the kubelet, runs the CNI plugins named in a configuration file on the node, with the command `ADD`.
4. A plugin creates the interface `eth0` in the namespace. It usually asks a second plugin for the address. That job is called **IPAM**, IP address management.
5. The runtime returns the address to the kubelet, which writes it to `status.podIPs`.

When the pod ends, the same plugins run with `DEL`, in reverse order.

A CNI plugin is not in the path of packets. It runs, changes the kernel's configuration, and exits. What carries the packets is the state it leaves behind: interfaces, routes, rules, eBPF programs. Those data paths are the subject of [[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]], and the common products are compared in [[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]]. This file covers the model, the contract and the addresses.

This file describes Kubernetes v1.38.0, the CNI specification 1.1.0 (library release v1.3.1), the CNI project's reference plugins v1.10.0, containerd v2.4.4 and CRI-O v1.37.5.

## The network model

### The rules

The documentation page "Services, Load Balancing, and Networking" defines the model. The rules about pods are:

| Rule | Meaning in practice |
|---|---|
| Each pod gets its own unique, cluster-wide IP address | No two pods on the pod network share an address at the same time. Two pods on one node can both listen on port 80 |
| Containers in a pod share one network namespace | They reach each other on `localhost`, and they compete for ports ([[01 - Pods]]) |
| All pods can communicate with all other pods, on the same node or on different nodes, directly, without proxies or address translation (NAT) | The address a pod sees on its own interface is the address its peers use to reach it, and the address its peers see as the source |
| Agents on a node, such as system daemons or the kubelet, can communicate with all pods on that node | HTTP, TCP and gRPC probes work, because the kubelet connects to the pod's address |

NAT (network address translation) means rewriting addresses in packets on the way ([[15 - NAT, Firewalls and Middleboxes]]).

Two exceptions are written into the same page. The rules hold "barring intentional network segmentation", which is what a NetworkPolicy does ([[10 - Network Policies]]). And on Windows, the pod-to-pod rule does not apply to host-network pods. A third exception is new: a pod with `podNetwork: Isolated` is not attached to the pod network at all. It is described further down.

### What the model does not promise

The following is my reading of the page. Each point is a frequent wrong assumption.

| Not promised | Consequence |
|---|---|
| That a pod keeps its address | A new sandbox can get a new address. Use a Service ([[04 - Services and EndpointSlices]]) |
| That pod addresses are reachable from outside the cluster | Depends on the plugin and on your routers |
| How pods reach the outside | Many setups replace the pod's source address with the node's. Others route pod addresses as they are |
| That all pods are on one Ethernet segment | Do not rely on broadcast, multicast or ARP between pods |
| That each node owns one block of pod addresses | It is a common design and Kubernetes can help with it, but it is optional |
| That traffic is encrypted, or restricted | Without a policy, any pod can connect to any other. NetworkPolicy needs a plugin that enforces it; otherwise the object exists and does nothing |
| That a Service address behaves like a pod address | A Service *is* implemented with rewriting, on top of the model ([[05 - kube-proxy and the Service Data Plane]]) |

### Why it is designed this way

The alternative was well known: give each container a private address on its machine, and publish chosen ports on the machine's address. The original networking design document of the project rejected it, for reasons that still explain the system:

- **Ports would become a scarce, shared resource.** Two applications that want port 80 cannot run on one node, so ports must be allocated dynamically, and the scheduler has to manage them.
- **Every client would have to discover ports, not only addresses.** An ordinary DNS address lookup returns no port. Standard software expects well-known ports.
- **Self-registration would break.** With NAT, an application that announces "my address is X" announces an address that nobody else can use.

With one address per pod, a pod behaves like a small virtual machine or physical host for port allocation, naming, load balancing and configuration. The document also considered an address per *container* and rejected it as more complex to build and to reason about.

The price is paid in addresses and in infrastructure. A cluster needs a large address range, and something must teach the network where each pod address lives. That is the network plugin's job.

### Who implements what

| Part | Implemented by |
|---|---|
| Network namespace of the pod | The container runtime, behind the CRI (Container Runtime Interface, the kubelet's API to the runtime) |
| Pod network, addresses | A network plugin. On Linux, most runtimes talk to it through CNI |
| Service addresses | kube-proxy, or a replacement that the network plugin brings |
| NetworkPolicy | The network plugin, if it supports it |
| Cluster DNS | An add-on ([[07 - Cluster DNS and Service Discovery]]) |

"CNI plugin" is therefore used for two things: the small executable that the runtime runs, and the whole product, which usually also has an agent on every node and a controller. This file says *plugin binary* or *agent* when the difference matters.

### Three address ranges

The page "Cluster Networking" names three sets of addresses, which must not overlap:

| Range | Assigned by | Configured in |
|---|---|---|
| Pods | The network plugin | The plugin, and often `--cluster-cidr` of kube-controller-manager |
| Services | kube-apiserver | `--service-cluster-ip-range`, and ServiceCIDR objects |
| Nodes | The kubelet or the cloud-controller-manager | Your network, `--node-ip` |

A **CIDR** (Classless Inter-Domain Routing) block such as `10.244.0.0/16` names a range by its first bits ([[09 - IPv4]]). The ranges must also not overlap with other networks that pods have to reach. If the office network is also `10.244.0.0/16`, pods cannot reach it, because the node's routing sends those packets to pods.

## From Pod to pod network

### The order of events

```mermaid
sequenceDiagram
  participant A as API server
  participant K as kubelet
  participant R as Container runtime
  participant P as CNI plugin
  participant I as IPAM plugin
  A-->>K: "Pod bound to this node"
  K->>K: "Is the runtime network ready?"
  K->>R: "RunPodSandbox (name, DNS, port mappings, annotations)"
  R->>R: "Create network namespace"
  R->>P: "ADD (environment and JSON on stdin)"
  P->>I: "ADD (same input)"
  I-->>P: "Address, gateway, routes"
  P->>P: "Create eth0, set address and routes"
  P-->>R: "Result as JSON on stdout"
  R->>R: "Start the sandbox"
  R-->>K: "Sandbox ID"
  K->>R: "PodSandboxStatus"
  R-->>K: "IP addresses"
  K->>A: "status.podIPs, PodReadyToStartContainers True"
```

Details that matter, from the v1.38.0 kubelet and the containerd v2.4.4 code:

1. **The kubelet checks first.** If the runtime reports that its network is not ready, the kubelet does not even try. The pod gets an event with the reason `NetworkNotReady`, and the kubelet tries again after 1 to 1.5 seconds. Pods with `hostNetwork: true` skip this check. That is how a network plugin's own agent can start on a node that has no network yet.
2. **The kubelet passes intent, not commands.** `RunPodSandbox` carries the pod's name, namespace and UID, its DNS settings, its annotations and its port mappings. It says nothing about which plugin to use.
3. **The network comes before the sandbox process.** containerd creates the network namespace, runs CNI, and only then creates and starts the sandbox container. The namespace is a file, by default under `/var/run/netns/` with a name that begins with `cni-`. It exists without any process in it.
4. **The runtime sets up loopback.** The specification of CNI does not cover `lo`. Kubernetes requires the runtime to provide it. containerd runs the CNI `loopback` plugin by default. CRI-O brings the interface up itself.
5. **The runtime needs an address for `eth0`.** If the result has none, containerd fails the call with `failed to find network info for sandbox`.
6. **The kubelet asks for the address afterwards** with `PodSandboxStatus`, keeps at most one address per IP family, and reports `PodReadyToStartContainers: True` (stable since v1.37). Images are pulled after this point.

A restart of a container does not touch any of this, because the network belongs to the sandbox. A new sandbox, for example after a reboot, runs everything again, usually with a new address.

### Why the runtime calls CNI, and not the kubelet

Up to v1.23 the kubelet could manage CNI plugins itself, with the flags `--network-plugin` and `--cni-bin-dir`. They were removed in v1.24, together with dockershim. According to the documentation, managing CNI has not been the job of the kubelet since then.

The practical effect: the kubelet has no CNI configuration. When you look for the CNI paths, look at the *runtime's* configuration. When you look for CNI errors, the full text is in the *runtime's* log, and the kubelet repeats it in an event.

This also keeps the Kubernetes API free of CNI. No field in the API mentions it. A runtime for virtual machines, or a Windows runtime, can build the same network model in another way.

## The CNI contract

The specification defines five things: a configuration format, an execution protocol, a procedure for running a list of plugins, a procedure for delegating to another plugin, and the result types.

### The configuration list

An administrator, or more often the plugin's agent, writes a JSON file into a directory on each node. This example uses the project's reference plugins. It is my example, built from the plugins' v1.10.0 options:

```json
{
  "cniVersion": "1.1.0",
  "name": "pod-network",
  "plugins": [
    {
      "type": "bridge",
      "bridge": "cni0",
      "isGateway": true,
      "ipMasq": true,
      "ipam": {
        "type": "host-local",
        "ranges": [[{ "subnet": "10.244.3.0/24" }]],
        "routes": [{ "dst": "0.0.0.0/0" }]
      }
    },
    {
      "type": "portmap",
      "capabilities": { "portMappings": true }
    }
  ]
}
```

| Key | Meaning |
|---|---|
| `cniVersion` | Version of the *specification* that this configuration follows. It is not the version of the plugins |
| `cniVersions` | Optional list of versions the configuration supports. The runtime must take the highest one it supports |
| `name` | Name of the network. It must be unique on the node. State on disk is filed under it |
| `disableCheck`, `disableGC` | Tell the runtime never to call `CHECK` or `GC` for this network |
| `plugins` | The list to execute, in order |
| `type` | The file name of the plugin binary. The runtime searches for it in its plugin directories |
| `ipam.type` | The file name of the IPAM plugin. The *main plugin* runs it, not the runtime |
| `capabilities` | Which run-time values this plugin wants, for example port mappings |

Any other key belongs to the plugin and is passed through unchanged. Note what the example does *not* contain: anything about other nodes. The `bridge` plugin connects pods on one node. Something else must add routes to the other nodes. That is why real products need an agent.

### How the runtime finds the configuration

| Behaviour | containerd v2.4.4 | CRI-O v1.37.5 |
|---|---|---|
| Configuration directory | `/etc/cni/net.d` (`conf_dir`) | `/etc/cni/net.d/` (`network_dir`) |
| Binary directory | `/opt/cni/bin` (`bin_dirs`) | `/opt/cni/bin/` (`plugin_dirs`) |
| Which file is used | The first one in lexical order (`max_conf_num = 1`) | The first valid one in lexical order, or the network named in `cni_default_network` |
| A file that cannot be parsed | Loading fails if it is reached before enough valid ones | It is skipped with a log message |
| Reaction to changes | Watches the directory and reloads | Watches the directory and reloads |

Both consider the endings `.conf`, `.conflist` and `.json`. The specification has only had lists since version 1.0.0, so use `.conflist`.

> [!warning] The first file wins, silently
> The specification does not say how to choose a default network. "First in lexical order" is a convention of the runtimes. A file left behind by a plugin that you removed, for example `05-old.conflist`, takes precedence over `10-new.conflist`. New pods then join a network that nobody maintains.

### How a plugin is executed

A plugin is an ordinary executable. Input arrives in two ways:

- **Environment variables** hold what is specific to this call.
- **Standard input** holds the configuration as JSON.

| Variable | Content |
|---|---|
| `CNI_COMMAND` | `ADD`, `DEL`, `CHECK`, `STATUS`, `GC` or `VERSION` |
| `CNI_CONTAINERID` | For Kubernetes, the sandbox ID |
| `CNI_NETNS` | Path of the network namespace |
| `CNI_IFNAME` | Name of the interface to create, `eth0` for the pod network |
| `CNI_ARGS` | Extra `key=value` pairs |
| `CNI_PATH` | Where to look for other plugin binaries |

An **attachment** is identified by the pair (`CNI_CONTAINERID`, `CNI_IFNAME`). All state is filed under it.

`CNI_ARGS` is how a plugin learns that it is serving a Kubernetes pod. containerd and CRI-O both pass `K8S_POD_NAMESPACE`, `K8S_POD_NAME`, `K8S_POD_INFRA_CONTAINER_ID` and `K8S_POD_UID`, plus `IgnoreUnknown=1`. A plugin that needs labels or annotations uses the name to look the Pod up in the API, or asks its local agent. This is one reason why pod creation can depend on the API server being reachable from the node.

The plugin runs in the *host's* network namespace, with the runtime's privileges, which normally means root. Exit code 0 means success, with a result on standard output. Any other exit code means failure, with an error object. One detail for plugin authors: the specification's overview says that errors go to standard error, but its result section, the reference library and the runtimes use standard output, and treat standard error as log text.

### Capabilities: values known only at run time

Port mappings differ from pod to pod, so they cannot stand in a static file. A plugin's entry in the list declares `"capabilities": {"portMappings": true}`. The runtime then inserts the values under `runtimeConfig`, but only for plugins that asked for them. containerd offers `portMappings`, `bandwidth`, `dns`, `cgroupPath` and the pod's annotations.

The consequence is easy to miss: **if no plugin in the list declares `portMappings`, CNI does nothing for a `hostPort`, and nobody reports an error.** The library copies only the capabilities that a plugin declares, and does not mention the ones that nobody wanted. The port then works only if the product's agent implements host ports by itself, outside CNI. Check its documentation.

### Chaining and the result

For `ADD`, the runtime runs the list from top to bottom. The result of each plugin becomes `prevResult` in the input of the next one. The last result is the final one.

- An **interface plugin** such as `bridge` creates the interface. It comes first.
- A **chained plugin** such as `portmap`, `bandwidth` or `tuning` adjusts what already exists. It must pass `prevResult` on, changed or not.

A result looks like this. I derived the values from the example configuration for the first pod on a fresh node. MAC addresses and the generated names are invented:

```json
{
  "cniVersion": "1.1.0",
  "interfaces": [
    { "name": "cni0", "mac": "02:00:00:00:00:01" },
    { "name": "veth1a2b3c4d", "mac": "02:00:00:00:00:02" },
    { "name": "eth0", "mac": "02:00:00:00:00:03", "sandbox": "/var/run/netns/cni-example" }
  ],
  "ips": [
    { "address": "10.244.3.2/24", "gateway": "10.244.3.1", "interface": 2 }
  ],
  "routes": [{ "dst": "0.0.0.0/0" }]
}
```

`interface: 2` is an index into `interfaces`, counted from 0. An entry with `sandbox` lives in the pod, and the others live on the host. The runtime stores the final result, because `DEL` and `CHECK` need it. The reference library `libcni`, which both runtimes use, keeps one file per attachment in `/var/lib/cni/results/`, named `<network>-<container ID>-<interface>`.

### The six commands

| Command | Purpose | Order | Rules worth knowing |
|---|---|---|---|
| `ADD` | Attach | Forward, stops at the first error | Must fail if the interface already exists. Must not be repeated for the same attachment without a `DEL` between |
| `DEL` | Detach, release everything | Reverse | Best effort. Must succeed if things are already gone, even if the namespace no longer exists. May be called many times |
| `CHECK` | Is this attachment still intact? | Forward | Since 0.4.0. Compares against `prevResult` |
| `STATUS` | Could you serve an `ADD` now? | Forward | Since 1.1.0. Error 50: not available. Error 51: not available, and existing containers may have limited connectivity |
| `GC` | Here are all attachments that are still valid. Remove the rest | Every plugin is called, errors are collected | Since 1.1.0. No `ADD` or `DEL` may run at the same time. It does not replace `DEL` |
| `VERSION` | Which specification versions do you support? | Per binary | |

The runtime has duties too. It must create the namespace before the first plugin runs. It must not run two operations for the same container in parallel, although different containers may be served in parallel. **It must call `DEL` even after a failed `ADD`.** And the configuration should not change between `ADD` and `DEL`.

### Which commands the runtimes really use

A command in the specification helps only if the runtime calls it and the plugin implements it.

| Command | containerd v2.4.4 | CRI-O v1.37.5 |
|---|---|---|
| `STATUS` | On every status request of the kubelet, if the configuration's version is 1.1.0 or higher | Every 500 ms until the first success. After that only if `cni_status_grace_period` is set (default `0s`, off) |
| `CHECK` | Not called by its CRI code | After each `ADD`, and when it reads the addresses of existing sandboxes, if the version is 0.4.0 or higher |
| `GC` | Not called by its CRI code | At startup, when the plugin is ready |
| Configuration used for `DEL` | The one loaded *now* | The one stored at `ADD`, if it is in the cache |

> [!info] How this table was made
> Derived from the source: `internal/cri/server` in containerd, `internal/config/cnimgr` and `server/sandbox_network.go` in CRI-O, and the libraries `go-cni` v1.1.14 and `ocicni` v0.5.1. Check it again for other versions.

The plugin side is also incomplete. In the reference plugins v1.10.0, `bridge`, `ptp`, `ipvlan` and `macvlan` implement `STATUS` and pass it to their IPAM plugin, but `host-local` does not implement it. So a node whose `host-local` range is exhausted still reports a healthy network. For `GC` it is the reverse: `host-local` implements it, but the four main plugins do not forward it, although the specification says they must.

### STATUS and node readiness

`STATUS` closes an old gap. Before it, "network ready" only meant that a configuration file existed. With version 1.1.0, a plugin can say "my agent is down" or "I have no addresses left".

This changes behaviour, so think about it before you raise `cniVersion`. Follow a failing `STATUS` on containerd:

1. The kubelet asks the runtime for its status every 5 seconds. containerd runs `STATUS` and reports `NetworkReady=false`.
2. The kubelet stops creating pods that need the pod network. With its next node status, at most about 10 seconds later by default, it reports the node as `Ready: False`.
3. The node lifecycle controller adds the taint `node.kubernetes.io/not-ready`. With the effect `NoSchedule`, it keeps new pods away. With the effect `NoExecute`, it evicts running pods whose toleration ends, after 300 seconds by default ([[05 - Node Lifecycle, Heartbeats and Failure Handling]]).

So a plugin that reports "no free addresses" for five minutes can cause the eviction of pods whose own network works perfectly. This follows from the code paths above. It is a consequence to plan for, not a bug.

## IP address management

### Delegation

Choosing an address is a separate problem from creating an interface, so CNI allows separate plugins. The main plugin runs the IPAM binary with the same environment and the same complete configuration. The IPAM plugin returns a shortened result with addresses, routes and DNS data, and touches no interface. The main plugin applies it.

If the main plugin fails after the address was allocated, it must release the address itself. `bridge` does so before it returns the error.

### host-local, step by step

`host-local` is the simplest useful IPAM plugin, and it shows what every IPAM system must solve.

- **State:** one file per address, `/var/lib/cni/networks/<network name>/<address>`. The content is the container ID and the interface name. The network name in the path is why a renamed network "forgets" its allocations.
- **Allocation:** it takes a lock on the directory, starts after the last address it gave out (stored in `last_reserved_ip.<n>`), and creates the first file that does not exist yet. Creating the file with an "only if new" flag *is* the reservation.
- **Reuse:** the search is round-robin. An address just released is normally used again only after the whole range has been tried. This protects against clients that still hold the old address.
- **Release:** `DEL` removes the files whose content matches the container ID and interface.
- **Exhaustion:** the error is `no IP addresses available in range set: 10.244.3.1-10.244.3.254`.

It knows only its own node. This is safe as long as **no two nodes have the same range**, which is exactly what per-node pod CIDRs guarantee.

### Other models

| Model | Where the state lives | Good | Bad |
|---|---|---|---|
| One fixed range per node (`host-local` with a pod CIDR) | Files on the node | Simple. One route per node. Works without the API server | Unused addresses on one node do not help another |
| Small blocks, assigned to nodes on demand | A cluster-wide store | Better use of the range | More routes. Allocation of a block needs the store |
| Addresses from the cloud network | The cloud provider's API, cached by an agent | Pods are ordinary members of the cloud network | Uses that network's address space, and its limits per machine |
| DHCP | A DHCP server | Fits existing networks | Needs a daemon to renew leases |

Which product does what is covered in [[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]].

### How addresses leak

An address leaks when its reservation outlives its pod. The range looks full although few pods run. The causes follow from the contract:

| Cause | Mechanism |
|---|---|
| `DEL` never arrived | The runtime was killed in the middle of a sandbox creation. The documentation names this as a possible resource leak |
| `DEL` failed after a failed `ADD` | containerd ignores this error, because the network was never complete, and removes the namespace. Nobody calls `DEL` again |
| The configuration changed | Sandboxes were created with network `a`. The file now describes network `b`. containerd sends `DEL` to `b`, which knows nothing about them |
| State was not removed with the node software | The files under `/var/lib/cni` outlive an uninstalled runtime |

`GC` was added for this purpose: the runtime states which attachments are valid, and everything else can go. `libcni` adds something useful for older plugins. When a runtime asks it for garbage collection, it first sends `DEL` for every attachment in its own cache that is no longer valid, and only then calls `GC`. But it writes the cache entry only after a *successful* `ADD`, so the second cause in the table is not covered by this step.

## Pod CIDRs and the node IPAM controller

### What it does

Kubernetes can divide one large range among the nodes. The **node IPAM controller** in kube-controller-manager does it, if `--allocate-node-cidrs` is `true` (the default is `false`). kubeadm sets this flag when you give it a pod subnet.

1. You set `--cluster-cidr`, for example `10.244.0.0/16`. This is the *cluster CIDR*.
2. The controller divides it into blocks of equal size, `/24` for IPv4 and `/64` for IPv6 by default. It keeps a bitmap of used blocks in memory.
3. When it sees a Node without a pod CIDR, it takes the next free block and patches `spec.podCIDRs` and `spec.podCIDR` of the Node.
4. When a Node object is deleted, it marks the block as free.
5. After a restart, it rebuilds the bitmap from the existing Nodes. The Node objects are the only lasting record.

It searches from the block after the last one it gave out, so a freed block is not used again immediately.

If a configured Service range overlaps the cluster CIDR, the controller marks the overlapping blocks as used. This is a safety net, not a design: keep the ranges apart.

### What it does not do

Writing `spec.podCIDRs` configures nothing on the node. Somebody has to read it:

- **The plugin's agent** reads its Node object and writes a CNI configuration. This is the usual way.
- **The kubelet** passes the value to the runtime with the CRI call `UpdateRuntimeConfig`. containerd uses it only if you configured a `conf_template` and no working CNI configuration exists. CRI-O v1.37.5 accepts the call and does nothing.
- **The route controller** in a cloud-controller-manager creates one route per node in the cloud network. Until that is done, it sets the node condition `NetworkUnavailable: True`, and the node lifecycle controller turns this into the taint `node.kubernetes.io/network-unavailable:NoSchedule`.

Many plugins ignore the field and do their own IPAM. Then `spec.podCIDRs` can be empty, or, worse, filled and misleading. **Always check which range the plugin really uses** before you draw conclusions from the Node object.

### What cannot be changed

| Fact | Source |
|---|---|
| `spec.podCIDRs` cannot be changed or cleared once set | API validation: `node updates may not change podCIDR except from "" to valid` |
| A Node has at most one pod CIDR per IP family | API validation |
| The cluster CIDR has at most two entries, one per IP family | kube-controller-manager refuses to start the controller otherwise |
| All nodes get blocks of the same size | One mask size per family |
| An IPv6 node mask may be at most 16 bits longer than the cluster mask | The bitmap would be too large |
| `kubeadm upgrade` does not support changing the pod range | Documentation of dual-stack support with kubeadm |

So the size of the pod range and the block size are decisions for the lifetime of the cluster, at least with the built-in controller.

**Multiple cluster CIDRs.** KEP-2593 (Kubernetes Enhancement Proposal) wanted to solve this with a `ClusterCIDR` object and several separate ranges with different block sizes. It was alpha from v1.25 to v1.28, and was then **withdrawn**. The KEP says that the feature will be developed outside the main repository. v1.38.0 has neither the object nor the feature gate `MultiCIDRRangeAllocator`. If you need separate ranges, choose a plugin whose own IPAM supports them. This is not the same as multiple *Service* CIDRs, which are part of Kubernetes ([[04 - Services and EndpointSlices]]).

## MTU basics

The **MTU** (maximum transmission unit) is the largest IP packet that a link carries, usually 1500 bytes on Ethernet. If the pod network wraps packets in an outer packet between nodes, the wrapping needs space:

```text
pod MTU = smallest MTU between the nodes - bytes added by the encapsulation
```

With VXLAN over IPv4, which adds 50 bytes, a 1500-byte network leaves 1450 for pods. A plain routed network adds nothing.

CNI has a place to *report* an MTU (`interfaces[].mtu` in the result), but no common way to *calculate* one. Each plugin decides. The reference plugins `bridge` and `ptp` have an `mtu` option. If you leave it out, they pass no value and the kernel's default applies. They do not look at the network between your nodes.

A wrong value has a typical signature: small requests work, connections open, and large responses hang. The interface works, so `kubectl get pods` shows nothing wrong. The overhead of each data path is worked through in [[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]]. Path MTU discovery is in [[11 - ICMP, Path MTU and Fragmentation]], and the full overhead table is in [[16 - Tunnels and Overlays]].

The MTU is set when the interface is created. Pods that already run normally keep the old value after a change of configuration.

## Dual-stack

**Dual-stack** means that each pod has one IPv4 and one IPv6 address. It is stable since v1.23. There is nothing to switch on, but every layer must be configured for both families:

| Component | Setting |
|---|---|
| kube-apiserver | `--service-cluster-ip-range=<IPv4>,<IPv6>` |
| kube-controller-manager | `--cluster-cidr` and `--service-cluster-ip-range` with both families, `--node-cidr-mask-size-ipv4`, `--node-cidr-mask-size-ipv6` |
| kube-proxy | `--cluster-cidr` with both families |
| kubelet | `--node-ip=<IPv4>,<IPv6>` on bare metal |
| Network plugin | Must assign both addresses and carry both families |
| Node | Forwarding enabled for both families |

In a dual-stack cluster, use the two flags with a family suffix. The controller rejects `--node-cidr-mask-size` there.

**The order matters.** The first family listed is the *primary* one, and the documentation requires all components to agree on it. The path of the primary pod address shows why:

1. The plugin returns the addresses in some order.
2. containerd chooses one as the main address, by default the first IPv4 address (`ip_pref`).
3. The kubelet sorts again. The first address of the *node's* primary family comes first, then the first address of the other family. All others are dropped.
4. `status.podIP` is the first entry of `status.podIPs`.

So the node's address family decides `status.podIP`, not the plugin. And if a plugin assigns three addresses, the API shows at most two. Kubernetes considers only the addresses in `status`, as the documentation says, whatever else exists on the interface.

What dual-stack means for a Service is in [[04 - Services and EndpointSlices]]. IPv6 itself is in [[10 - IPv6]].

## Ways around the pod network

### hostPort

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: edge
  namespace: shop
  labels:
    app: edge
spec:
  containers:
    - name: edge
      image: registry.example.com/edge:2.1.0
      ports:
        - containerPort: 8080
          hostPort: 80
```

Connections to port 80 of the node now reach port 8080 of the pod. Three parties are involved, and none of them checks the others:

| Party | Role |
|---|---|
| Scheduler | Keeps pods with the same `hostIP`, `hostPort` and protocol off one node. An empty `hostIP` counts as all addresses |
| kubelet and runtime | Pass the mapping on as the capability `portMappings` |
| A plugin in the list, for example `portmap` | Installs rules that rewrite the destination address |

`portmap` does not open the port on the host. Its source code states the limit clearly: it reserves nothing. If a process on the host already listens on port 80, the pod takes over its incoming traffic. Therefore `ss -ltn` on the node does not show a host port.

> [!warning] A hostPort on a sidecar container is reserved but not forwarded
> Derived from the v1.38.0 code. The scheduler counts the host ports of sidecars (init containers with `restartPolicy: Always`). The kubelet builds the port mappings only from `spec.containers` (`pkg/kubelet/kuberuntime/kuberuntime_sandbox.go`). Put a `hostPort` on a regular container.

> [!warning] The mark chain in older examples depends on the mode of kube-proxy
> The example in the documentation gives `portmap` the option `"externalSetMarkChain": "KUBE-MARK-MASQ"`. In v1.38.0, only the iptables and IPVS modes of kube-proxy create that chain. In nftables mode, or without kube-proxy, `portmap` has no such chain to jump to, and I expect the `ADD` of every pod with a `hostPort` to fail. The project's blog post "Kubernetes's IPTables Chains Are Not API" (2022) asks other components not to use these chains. Leave the option out, and `portmap` creates its own.

### hostNetwork

With `hostNetwork: true`, the runtime creates no network namespace and runs no CNI plugin. The pod uses the node's interfaces, and `status.podIPs` shows the node's addresses. The details for users are in [[01 - Pods]]. At this layer, three effects matter:

- The pod can run when the pod network is broken or missing.
- Many pods have the same address, so an address no longer identifies a pod. The documentation calls the behaviour of NetworkPolicy for such pods undefined.
- Every port the pod opens is open on the node.

### Bandwidth limits

The annotations `kubernetes.io/ingress-bandwidth` and `kubernetes.io/egress-bandwidth` limit a pod's traffic, in bits per second. They are marked experimental. They need the `bandwidth` plugin, or another plugin with that capability, in the list. As with `hostPort`, CNI does nothing with the value if no plugin asks for it. The values are read when the sandbox is created, so a later change of the annotation has no effect on a running pod.

### No pod network

`podNetwork: Isolated` asks for a sandbox with only `lo`. The runtime skips CNI, the pod has no Pod IP, and it is never a backend of a Service. The kubelet does not wait for the network to be ready for such pods. The field is alpha in v1.38 and off by default (feature gate `NetworkIsolatedPods`). It also needs a runtime that reports the capability; I found no support in the code of containerd v2.4.4 or CRI-O v1.37.5. If the node cannot isolate the pod, the kubelet rejects it with the reason `PodFeatureUnsupported`, so that it does not run with a network by accident.

### More than one network

The model knows exactly one pod network. Some workloads need more: a separate storage network, a hardware network for machine learning, a telecom application with several interfaces. The Kubernetes API has no general support for this. KEP-6313 describes the earlier attempt, the Multi-Network effort, as too complex: there was no clear answer for probes or DNS across several networks. What exists:

| Approach | How it works | Limits |
|---|---|---|
| Several configuration files (`max_conf_num` in containerd) | The runtime attaches every pod to every network, as `eth0`, `eth1` and so on | The same for all pods on the node |
| **Multus** (v4.3.2) | A CNI plugin that calls other CNI plugins. A pod selects extra networks with the annotation `k8s.v1.cni.cncf.io/networks`, which names NetworkAttachmentDefinition objects | Another component in the path of every pod creation |
| **Dynamic Resource Allocation (DRA)** network drivers | The pod claims a network device like any other device. The driver can report interface name and addresses in the claim's status (`networkData`; the status field is stable since v1.37) | Needs a driver for the hardware ([[08 - Devices, GPUs and Dynamic Resource Allocation]]) |

In all three cases, **only the primary network is part of Kubernetes networking.** Services, EndpointSlices, NetworkPolicy, cluster DNS and network probes work with `status.podIPs`. An address on an extra interface is invisible to them.

## Worked examples

> [!info] These examples are illustrative
> They are built from the CNI specification, the plugins' source and the v1.38.0 code. Nothing was captured from a cluster. Names and identifiers are invented.

### Example 1: how large a pod range do you need?

Cluster CIDR `10.244.0.0/16`, default node mask `/24`.

- Blocks: 2^(24 - 16) = 2^8 = **256 nodes**.
- Addresses per block for pods with `bridge` and `host-local`: 256 minus network address, broadcast address and gateway = **253**.
- The kubelet's default `maxPods` is 110, so 253 - 110 = 143 addresses are spare. The reserve helps when pods are replaced quickly and old addresses are not yet released.

Can you save addresses with smaller blocks?

| Node mask | Nodes in a /16 | Pod addresses per node | Enough for 110 pods? |
|---|---|---|---|
| `/23` | 128 | 509 | Yes |
| `/24` | 256 | 253 | Yes |
| `/25` | 512 | 125 | Yes, with only 15 spare |
| `/26` | 1024 | 61 | No. The scheduler still places up to 110 pods |

The last row is a trap. The scheduler does not know the size of the range. It places pods up to `maxPods`, and pod number 62 stays in `ContainerCreating` with an IPAM error. If you use small blocks, lower `maxPods` to match. (Pods with `hostNetwork` count towards `maxPods` but use no pod address.)

Now add IPv6: `2001:db8:42::/56` with node mask `/64` gives 2^(64 - 56) = 256 blocks. Each node needs one block of *each* family, so the smaller number decides: min(256, 256) = 256 nodes. A cluster range of `/48` with `/64` blocks is exactly at the limit of 16 bits. `/47` is refused with `New CIDR set failed; the node CIDR size is too big`.

If the Service range were `10.244.240.0/20`, inside the pod range, the controller would mark 2^(24 - 20) = 16 blocks as used, and 240 nodes would remain.

### Example 2: one pod, from ADD to DEL

The pod `edge` from above, on a node with the example configuration.

| # | Who | What happens |
|---|---|---|
| 1 | kubelet | `RunPodSandbox` with the port mapping 80 to 8080, TCP |
| 2 | containerd | Creates the namespace `/var/run/netns/cni-...`. Brings up `lo` and starts step 3 in parallel |
| 3 | containerd | Runs `/opt/cni/bin/bridge` with `CNI_COMMAND=ADD`, `CNI_IFNAME=eth0`. No `prevResult`, because it is the first plugin |
| 4 | `bridge` | Creates the bridge `cni0` if it is missing. Creates a veth pair, one end as `eth0` in the pod, the other end on the bridge |
| 5 | `bridge` | Runs `host-local` with the same input |
| 6 | `host-local` | Creates the file `/var/lib/cni/networks/pod-network/10.244.3.2`, returns `10.244.3.2/24` with gateway `10.244.3.1` |
| 7 | `bridge` | Sets the address and the default route in the pod, gives `10.244.3.1` to `cni0`, enables forwarding, adds the masquerade rule, returns the result |
| 8 | containerd | Runs `portmap` with `prevResult` and `runtimeConfig.portMappings` |
| 9 | `portmap` | Reads `10.244.3.2` from `prevResult`, installs the forwarding rules, returns `prevResult` unchanged |
| 10 | containerd | `libcni` stores the final result. containerd starts the sandbox |
| 11 | kubelet | Reads the address, writes `status.podIPs: [{ip: 10.244.3.2}]` |

The pod is deleted. The runtime stops the containers and the sandbox, and then runs:

| # | Plugin | With `DEL` |
|---|---|---|
| 1 | `portmap` | Removes the forwarding rules. It runs first because it was added last |
| 2 | `bridge` | Deletes `eth0`, which also removes the other end of the pair. Runs `host-local` with `DEL`, which deletes the address file. Removes the masquerade rule |
| 3 | containerd | Deletes the namespace |

Why reverse order? The later plugins depend on what the earlier ones built. If the address were released first, a new pod could receive it while the old forwarding rules still pointed to it.

### Example 3: a chain that fails in the middle

The pod has a `hostPort`, and `portmap` fails because the node has no usable `iptables` or `nftables` tooling.

1. `bridge` has succeeded. The interface exists, and `10.244.3.7` is reserved.
2. `portmap` returns an error. The runtime stops the list.
3. containerd runs `DEL` for the whole list, because the specification demands it even after a failed `ADD`. `portmap` fails on `DEL` for the same reason, and the list stops there: `libcni` runs in reverse order and returns at the first error. **`bridge` never gets its `DEL`.**
4. The network was never complete, so containerd ignores the error and removes the namespace. The kernel deletes the interfaces with it. The *file* for `10.244.3.7` stays.
5. The kubelet reports `FailedCreatePodSandBox` and tries again after 10 to 15 seconds, with a new sandbox ID. This time the pod reserves `10.244.3.8`.

At about one attempt every 12.5 seconds, 253 addresses are gone after 253 x 12.5 = 3163 seconds, less than an hour. One pod that cannot start can thus use up the addresses of its node, and then *other* pods fail with `no IP addresses available in range set`. The visible error is far away from its cause. This chain of steps is my derivation from the code of containerd v2.4.4, `libcni` v1.3.1 and `host-local` v1.10.0.

### Example 4: a new node becomes ready

| Moment | State |
|---|---|
| Node registers | Condition `Ready: False`, message contains `cni plugin not initialized` (the text of containerd). Taint `node.kubernetes.io/not-ready:NoSchedule` |
| Node IPAM controller | Sets `spec.podCIDRs: ["10.244.7.0/24"]` |
| DaemonSet controller | Creates the plugin's agent Pod for this node. It has `hostNetwork: true` and tolerates the taint ([[06 - DaemonSets]]) |
| Agent starts | Copies the binaries to `/opt/cni/bin`, prepares routes, and writes the file in `/etc/cni/net.d` **last** |
| Runtime | Sees the new file and loads it. It reports `NetworkReady=true` at the next request |
| kubelet | Sees the change within 5 seconds, and then reports `Ready: True` with its next node status. The taint is removed |
| Scheduler | Places ordinary pods |

The order inside the agent matters. The configuration file is the signal for "ready". If it appears before the binaries or the routes, the first pods fail or have no connectivity.

## Good practice

- **Plan the three ranges before you create the cluster.** Documented: they must not overlap. Rule of thumb: also write down every other network that pods must reach, and reserve several times the pod range you expect to need, because the built-in controller cannot extend it. To test it, calculate the maximum number of nodes as in example 1.
- **Match `maxPods` to the addresses per node.** Rule of thumb: usable addresses should exceed `maxPods` by a clear margin, because addresses of terminated pods are released with a delay. To test it, fill one node of a test cluster to `maxPods` and then replace all pods at once.
- **Use a plugin that supports the CNI specification 1.0.0.** Documented: 0.4.0 or later is required, and the project recommends 1.0.0.
- **Upgrade the runtime, the plugin binaries and the configuration as a unit.** Documented: the troubleshooting page asks for a runtime version that was tested with your Kubernetes version, and describes the errors of a mismatch.
- **Drain a node before you replace its network plugin.** Rule of thumb: the specification says that the configuration should not change between `ADD` and `DEL`, and containerd uses the current file for `DEL`. To test it, count the files or records of the old IPAM after the change.
- **Keep exactly one configuration file in the directory.** Rule of thumb: it removes the question of which one wins. To test it, list the directory on every node after an installation or removal.
- **Do not delete the CNI configuration while pods run.** Rule of thumb, derived from the code: without a configuration, containerd can neither create nor remove pod networks.
- **Prefer a Service to `hostPort`.** Documented: the blog post "Kubernetes Configuration Good Practices" advises against `hostPort` unless it is absolutely necessary.
- **Alert on address use per node.** Rule of thumb: `STATUS` may not tell you. Use your plugin's metrics, or compare the number of pods with the size of the range. For blocks per cluster, kube-controller-manager has the alpha metric `node_ipam_controller_cidrset_usage_cidrs`, a value between 0 and 1.
- **Protect the two CNI directories.** Rule of thumb: whoever can write to them can run programs as root on the node. Pods with a writable `hostPath` to `/etc/cni/net.d` or `/opt/cni/bin` belong in the same trust class as the node itself.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| All nodes `NotReady` after installation, `cni plugin not initialized` | No network plugin is installed, or its file has not been written | Install the plugin. If it is installed, read its agent's log |
| Only new nodes stay `NotReady` | The agent cannot start there: image, taint, or no free pod CIDR | Look at the agent's Pod, then at `spec.podCIDRs` of the node |
| Event `CIDRNotAvailable` on a Node | The cluster CIDR has no free block | Remove unused Node objects. In the long term, a larger range, which usually means a new cluster |
| `failed to find plugin "..." in path [...]` | A binary that the configuration names is missing | Install it. Check the runtime's plugin directory |
| `incompatible CNI versions` | The configuration's `cniVersion` is newer than the plugin supports | Upgrade the plugin, or lower `cniVersion` |
| `no IP addresses available in range set` | The range is really full, or addresses leaked | Compare reservations with running sandboxes. See Debugging |
| Pod stuck in `Terminating`, event `FailedKillPod` with `failed to destroy network for sandbox` | `DEL` fails: configuration or binary is gone, or the agent is down | Restore the configuration and binary. The kubelet tries again |
| New pods use the wrong network | A leftover file sorts first in the directory | Remove it. Recreate the affected pods |
| `hostPort` does nothing, no error | No plugin in the list declares `portMappings` and the agent does not implement host ports itself, or the port is on a sidecar | Add `portmap`, or enable the feature in your product, or move the port |
| Small requests work, large ones hang | The pod MTU is larger than the path allows | Correct the MTU in the plugin, then recreate the pods |
| Pods on one node reach each other, pods on other nodes are unreachable | CNI worked, but the routes or tunnels between nodes are missing | Read the agent's log. Continue with [[05 - Troubleshooting Cluster Networking]] |
| Pods cannot reach one external network | It overlaps with the pod or Service range | Renumber one side |
| `status.podIP` has the unexpected family | The node's primary address family differs from the plan | Set `--node-ip` with the right order |
| Pods evicted from nodes that seemed to work | `STATUS` failed for more than 300 seconds | Find out why the plugin reports an error |

## Debugging

### Find the failing step

```mermaid
flowchart TD
  A{"Is the node Ready?"} -- "no, network not ready" --> A1["No valid configuration, or STATUS fails: runtime status, agent log"]
  A -- "yes" --> B{"PodReadyToStartContainers True?"}
  B -- "no" --> C{"Event FailedCreatePodSandBox?"}
  C -- "yes" --> C1["ADD failed: the message names the plugin"]
  C -- "no" --> C2["Look at volumes first"]
  B -- "yes" --> D{"Does the pod reach a pod on the same node?"}
  D -- "no" --> D1["Interface, address or policy on this node"]
  D -- "yes" --> E["Routes, tunnels, MTU between nodes"]
```

The first three questions are about CNI. The last one is about the data path, and CNI is no longer involved.

### From the API

```bash
kubectl get nodes -o custom-columns='NAME:.metadata.name,PODCIDRS:.spec.podCIDRs'
kubectl describe node <node>
kubectl -n shop describe pod edge
kubectl -n shop get pod edge -o jsonpath='{.status.podIPs}'
kubectl get pods -A -o wide --field-selector spec.nodeName=<node>
```

Error texts are nested, from the outside in. In `Failed to create pod sandbox: ... failed to setup network for sandbox "...": plugin type="bridge" failed (add): failed to allocate for range 0: no IP addresses available in range set: ...`, the kubelet wrote the first part, the runtime the second, `libcni` the third, and the plugin the last. **Read from the right.** Note that `type="bridge"` is the plugin that the runtime called. The error itself comes from the IPAM plugin behind it.

### On the node

```bash
ls -l /etc/cni/net.d /opt/cni/bin
crictl info
crictl pods
ls /var/lib/cni/networks/*/ | head
ls /var/lib/cni/results | head
ip netns list
ip netns exec <cni-name> ip address
journalctl -u containerd --since "10 min ago"
```

- `crictl info` prints the runtime's status. With containerd, it includes the condition `NetworkReady`, the CNI configuration that is *loaded* (`cniconfig`), and the result of the last attempt to load it (`lastCNILoadStatus`). This is better evidence than the file on disk.
- **To find leaked addresses with `host-local`:** each file in the network's directory contains a container ID. An ID that `crictl pods` does not list belongs to a sandbox that no longer exists. Make sure that no pod is being created at that moment, and find the cause before you clean up.
- The CNI project's tool `cnitool` runs a configuration list by hand against a network namespace that you create. It separates "the plugin is broken" from "Kubernetes is broken".
- containerd counts its calls in the metrics `containerd_cri_network_plugin_operations_total` and `containerd_cri_network_plugin_operations_errors_total`, by `operation_type` (`set_up_pod`, `tear_down_pod`). The kubelet has `kubelet_run_podsandbox_duration_seconds` and `kubelet_run_podsandbox_errors_total`.

A configuration file that is moved into place can be missed. containerd v2.4.4 reacts to write, rename and remove events, and ignores create events. Moving a file in from *another* directory on the same filesystem produces only a create event. Writing a temporary file in the same directory and renaming it works. This is derived from `cni_conf_syncer.go` and the event library it uses. If a correct file is present and `crictl info` still shows an error, write the file again.

### Where the docs and the code differ

| Topic | What the docs say | What the code does | What it means for you |
|---|---|---|---|
| Taint `node.kubernetes.io/network-unavailable` | "Well-Known Labels, Annotations and Taints" says that the kubelet sets it initially | The v1.38.0 kubelet does not set it. The route controller sets the condition `NetworkUnavailable` (`staging/src/k8s.io/cloud-provider/controllers/route/route_controller.go`), and the node lifecycle controller turns the condition into the taint (`pkg/controller/nodelifecycle/node_lifecycle_controller.go`) | If the taint stays, look at the cloud-controller-manager or at the plugin that owns the condition, not at the kubelet |
| Egress bandwidth limit | The same page says that egress traffic is policed, which "simply drops packets" above the rate | The reference `bandwidth` plugin v1.10.0 redirects the traffic to an extra interface with a token bucket queue (`plugins/meta/bandwidth/ifb_creator.go`). Packets are queued first, and dropped only when the queue is full | Expect added delay as well as loss. Other plugins can behave differently |

## Checklist

- [ ] The pod, Service and node ranges do not overlap with each other or with any network that pods must reach.
- [ ] I have calculated the maximum number of nodes and the pod addresses per node.
- [ ] `maxPods` is lower than the usable addresses per node.
- [ ] I know whether my plugin uses `spec.podCIDRs` or its own IPAM.
- [ ] Every node has exactly one CNI configuration file, and I know who writes it.
- [ ] The plugin's `cniVersion` is supported by every binary in the list.
- [ ] I know what my runtime does with `STATUS`, `GC` and a changed configuration.
- [ ] The pod MTU fits the smallest link between nodes, minus the encapsulation.
- [ ] In a dual-stack cluster, all components list the families in the same order.
- [ ] If anyone uses `hostPort`, a plugin in the list declares `portMappings`, or the product documents another way.
- [ ] Address use per node is monitored.
- [ ] Nodes are drained before the network plugin is replaced.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Follow one address.** Goal: connect the API with the node. Create a pod and find its address in four places: the Pod's status, the interface in its network namespace, the stored CNI result, and the records of the IPAM plugin. Delete the pod and observe in which order they disappear.
2. **Take the network away.** Goal: see what depends on the configuration file. Move the CNI configuration out of its directory on one node. Observe the node's conditions, a running pod's connectivity, the creation of a new pod, and the deletion of an old one. Put it back and observe the recovery.
3. **Run out of addresses.** Goal: recognise exhaustion. Give one node a very small pod range and create more pods than it can hold. Observe where the scheduler, the kubelet and the plugin each stop, and whether the node still reports that it is ready.
4. **Ask for a port nobody forwards.** Goal: see a silent failure. Remove the port mapping plugin from the list, then create a pod with a `hostPort`. Observe the Pod's status and events, and try to connect.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Services, Load Balancing, and Networking (the network model): `/docs/concepts/services-networking/`
- Network Plugins: `/docs/concepts/extend-kubernetes/compute-storage-net/network-plugins/`
- Cluster Networking: `/docs/concepts/cluster-administration/networking/`
- IPv4/IPv6 dual-stack: `/docs/concepts/services-networking/dual-stack/`
- Validate IPv4/IPv6 dual-stack: `/docs/tasks/network/validate-dual-stack/`
- Dual-stack support with kubeadm: `/docs/setup/production-environment/tools/kubeadm/dual-stack-support/`
- Creating a cluster with kubeadm: `/docs/setup/production-environment/tools/kubeadm/create-cluster-kubeadm/`
- Troubleshooting CNI plugin-related errors: `/docs/tasks/administer-cluster/migrating-from-dockershim/troubleshooting-cni-plugin-related-errors/`
- Pods (network isolated Pods): `/docs/concepts/workloads/pods/`
- Network Policies (hostNetwork pods): `/docs/concepts/services-networking/network-policies/`
- What Happens After A Node Restart: `/docs/reference/node/what-happens-on-restart/`
- Well-Known Labels, Annotations and Taints: `/docs/reference/labels-annotations-taints/`
- kube-controller-manager, kubelet and kube-proxy references: `/docs/reference/command-line-tools-reference/`
- Kubelet Configuration (v1beta1): `/docs/reference/config-api/kubelet-config.v1beta1/`
- Kubernetes's IPTables Chains Are Not API (blog, 2022)
- Kubernetes Configuration Good Practices (blog, 2025-11-25): `/blog/2025/11/25/configuration-good-practices/`

Enhancement proposals (the GitHub repository `kubernetes/enhancements`):

- KEP-2593: Enhanced NodeIPAM to support Discontiguous Cluster CIDR (withdrawn)
- KEP-6313: Network-Isolated Pod Sandboxes
- KEP-563: Kubernetes Dual-stack Support

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/controller/nodeipam/node_ipam_controller.go`, `pkg/controller/nodeipam/ipam/range_allocator.go`, `pkg/controller/nodeipam/ipam/cidrset/cidr_set.go`, `cmd/kube-controller-manager/app/core.go`
- `pkg/kubelet/kubelet.go`, `pkg/kubelet/pod_workers.go`, `pkg/kubelet/kubelet_node_status.go`, `pkg/kubelet/kubelet_network.go`, `pkg/kubelet/kuberuntime/kuberuntime_sandbox.go`, `pkg/kubelet/kuberuntime/kuberuntime_manager.go`
- `pkg/apis/core/validation/validation.go`, `pkg/scheduler/util/utils.go`, `staging/src/k8s.io/kube-scheduler/framework/types.go`
- `pkg/controller/nodelifecycle/node_lifecycle_controller.go`, `staging/src/k8s.io/cloud-provider/controllers/route/route_controller.go`
- `pkg/proxy/iptables/proxier.go`, `pkg/proxy/ipvs/proxier.go`, `cmd/kubeadm/app/phases/controlplane/manifests.go`
- `staging/src/k8s.io/cri-api/pkg/apis/runtime/v1/api.proto`, `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`

CNI and runtimes:

- The GitHub repository `containernetworking/cni` at tag v1.3.1: `SPEC.md` (specification 1.1.0), `CONVENTIONS.md`, `libcni/api.go`, `libcni/conf.go`, `pkg/skel/skel.go`, `pkg/invoke/raw_exec.go`
- The GitHub repository `containernetworking/plugins` at tag v1.10.0: `plugins/main/bridge`, `plugins/ipam/host-local`, `plugins/meta/portmap`, `plugins/meta/bandwidth`
- The GitHub repository `containerd/containerd` at tag v2.4.4: `internal/cri/server/sandbox_run.go`, `sandbox_stop.go`, `status.go`, `cni_conf_syncer.go`, `update_runtime_config.go`, `metrics.go`, `internal/cri/config`; and `containerd/go-cni` at tag v1.1.14
- The GitHub repository `cri-o/cri-o` at tag v1.37.5: `internal/config/cnimgr/cnimgr.go`, `server/sandbox_network.go`, `docs/crio.conf.5.md`; and `cri-o/ocicni` at tag v0.5.1
- The GitHub repository `k8snetworkplumbingwg/multus-cni` at tag v4.3.2: `README.md`, `docs/how-to-use.md`

History:

- The original networking design document: the GitHub repository `kubernetes/design-proposals-archive`, `network/networking.md`

## Self-check questions

1. Two pods on the same node both listen on port 80. Why is this not a conflict, and what would the older port-publishing model have required?
2. Which component runs the CNI plugin, and where do you look for the full error text when it fails?
3. A list contains `bridge`, `tuning` and `portmap`. In which order do they run for `ADD` and for `DEL`, and why?
4. The cluster CIDR is `10.0.0.0/18` with a node mask of `/24`. How many nodes can the cluster have? What happens to the next one?
5. A node reports `Ready`, but every new pod on it fails with `no IP addresses available in range set`. Only 40 pods run there, and the block is a `/24`. What do you suspect, and how do you prove it?
6. You replace the network plugin on a node without draining it. The runtime is containerd. What goes wrong when the old pods are deleted?
7. A pod has a `hostPort`, it is running, there are no events, and connections to the port are refused. Name two causes at this layer.
8. In a dual-stack cluster, `status.podIP` is an IPv6 address, although the plugin returns the IPv4 address first. Why?

> [!success]- Answers
> 1. Each pod has its own network namespace and its own address, so the two listeners are on different addresses. With published ports, both would need different ports on the node's address, somebody would have to allocate them, and clients would have to discover them.
> 2. The container runtime. The full text is in the runtime's log. The kubelet repeats it in the event `FailedCreatePodSandBox`.
> 3. `ADD`: `bridge`, `tuning`, `portmap`. `DEL`: the reverse. Later plugins build on earlier ones, so their changes must be removed before the interface and the address go away.
> 4. 2^(24 - 18) = 64 nodes. The 65th Node gets no `spec.podCIDRs` and an event `CIDRNotAvailable`. If the plugin depends on the pod CIDR, that node has no working pod network.
> 5. Leaked addresses: a `/24` offers 253 with `host-local`, and only 40 are in use. Compare the container IDs in the IPAM records with the sandboxes that the runtime lists. Then look for a pod that has failed to start again and again. The node is `Ready` because `host-local` does not implement `STATUS`.
> 6. containerd sends `DEL` with the configuration that is loaded now. The new plugin does not know the old attachments, so the old addresses and rules are not released. If no valid configuration exists at all, `DEL` fails and the pods stay in `Terminating`.
> 7. No plugin in the list declares the capability `portMappings` (and the product has no own implementation), or the port is declared on a sidecar container, which the kubelet does not pass on in v1.38.0.
> 8. The kubelet sorts the addresses by the node's primary family. The node's first address is IPv6.

**Next:** [[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]]
