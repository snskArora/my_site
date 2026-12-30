#kubernetes #networking

# Services and EndpointSlices

> [!abstract] What you will learn
> - What a Service is, field by field, and which parts are decided by you, by the API server and by controllers.
> - How a cluster IP and a node port are allocated, step by step, and how ServiceCIDR and IPAddress objects let you see and extend the range.
> - How the EndpointSlice controller turns a selector into a list of addresses: its triggers, its three conditions, its packing rules and its retries.
> - What each variant really means: headless, NodePort, LoadBalancer, ExternalName, external IPs, Services without selectors.
> - How session affinity, traffic policies and traffic distribution narrow down the choice of endpoint, and when the client's source address survives.
> - What dual-stack changes, and what you can and cannot change on an existing Service.
> - How to find out, from the API alone, why a Service has no working backend.

## Summary

Pods come and go, and each new pod gets a new address. A **Service** gives a changing set of pods one stable identity: a name, usually a virtual IP address, and one or more ports. Clients use the Service. The cluster works out which pods stand behind it at each moment.

Two kinds of object carry this:

- **Service** (`v1`) is the desired state. You write a selector, ports and a type. When you create it, the API server itself allocates an address, the **cluster IP**, and if needed a **node port**.
- **EndpointSlice** (`discovery.k8s.io/v1`) is the observed list of backends. The **EndpointSlice controller** in kube-controller-manager writes it. Each slice holds up to 100 endpoints by default, with address, ports, node, zone and three conditions: `ready`, `serving` and `terminating`.

A third party reads both and steers the packets: kube-proxy on every node, or a replacement. This is the **service proxy**, and it is the subject of [[05 - kube-proxy and the Service Data Plane]].

```mermaid
flowchart LR
  U["You"] -- "Service: selector, ports, type" --> A["API server"]
  A -- "allocates clusterIP, nodePort" --> A
  C["EndpointSlice controller"] -- "reads Services, Pods, Nodes" --> A
  C -- "writes EndpointSlices" --> A
  P["Service proxy on each node"] -- "watches Services, EndpointSlices" --> A
  D["Cluster DNS"] -- "watches Services, EndpointSlices" --> A
```

The most useful thing to remember is this split. A Service that has an address but no usable endpoints accepts your `kubectl apply` without any complaint. The Service object does not tell you whether it works. The EndpointSlices do.

This file covers the API and the control plane. How packets are rewritten is in [[05 - kube-proxy and the Service Data Plane]], how a cloud or bare-metal load balancer is attached is in [[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]], and DNS names are in [[07 - Cluster DNS and Service Discovery]]. It describes Kubernetes v1.38.0.

## Why Services exist

The network model promises that every pod can reach every other pod at its address ([[01 - The Network Model and CNI]]). It does not promise that the address stays the same. A client that remembers a pod address is wrong after the next rollout.

One answer would be to let DNS return pod addresses directly. That is possible, and it is what a headless Service does. But the documentation of virtual IPs explains why it is not the default: some DNS implementations do not respect record lifetimes and cache results after they expire, some applications look a name up once and keep the result forever, and very short lifetimes would put a heavy load on DNS. A virtual address avoids all three. The name resolves to an address that never changes, and the change of backends happens behind it.

This gives an invariant that explains many rules below: **once a Service has a cluster IP, that address stays the same for the life of the Service.** Clients may cache it as long as they like.

A cluster IP does not belong to one host, unlike a pod address. It exists as an entry in the API and as packet-processing rules on every node, for the ports that the Service declares. So test a Service by connecting to its port. A `ping` to the address proves nothing either way.

## The Service object

```yaml
apiVersion: v1
kind: Service
metadata:
  name: web
  namespace: shop
spec:
  type: ClusterIP
  selector:
    app: web
  ports:
    - name: http
      port: 80
      targetPort: http
```

This is the Service of the example application from [[01 - How Kubernetes Works - From kubectl apply to a Running Container]].

The name must be a valid RFC 1123 label: at most 63 lower-case letters, digits and hyphens, starting and ending with a letter or digit. A name that starts with a digit is allowed since the feature `RelaxedServiceNameValidation` (stable since v1.37). Older clusters refuse it.

### The fields and who sets them

| Field in `spec` | Meaning | Default, and who sets it |
|---|---|---|
| `selector` | Label keys and values. A pod must match all of them. Set-based expressions are not possible here | None. You |
| `ports` | Up to one entry per combination of port number and protocol | Required, except for headless and ExternalName Services |
| `type` | `ClusterIP`, `NodePort`, `LoadBalancer`, `ExternalName` | `ClusterIP` |
| `clusterIP`, `clusterIPs` | The virtual address or addresses. `clusterIP` always equals `clusterIPs[0]` | Allocated by the API server |
| `ipFamilies`, `ipFamilyPolicy` | IPv4, IPv6 or both | From the cluster's first Service range, `SingleStack` |
| `internalTrafficPolicy`, `externalTrafficPolicy` | `Cluster` or `Local` | `Cluster`. The external one exists only on externally reachable Services |
| `trafficDistribution` | A preference for near endpoints | Unset |
| `sessionAffinity` | `None` or `ClientIP` | `None` |
| `publishNotReadyAddresses` | Treat all endpoints as ready | `false` |
| `healthCheckNodePort` | Health port for load balancers | Allocated only for `LoadBalancer` with `externalTrafficPolicy: Local` |
| `allocateLoadBalancerNodePorts` | Whether a LoadBalancer Service also gets node ports | `true` for `LoadBalancer` |
| `loadBalancerClass` | Which implementation is responsible | Unset, meaning the default one |

### Selectors

The selector works only inside the Service's own namespace. The controller lists pods in that namespace whose labels contain every pair in the selector. Nothing else connects a Service to a workload: not the name, not an owner reference. It has three consequences.

- A selector that is too broad collects pods you did not mean, for example the pods of a Job that carry the same `app` label.
- A selector that matches nothing is valid. No error appears.
- Two Services can select the same pods, and one Service can select pods of two Deployments. Simple canary releases use this.

### Ports

Three or four port numbers are involved, and mixing them up is the most common mistake with Services.

| Field | Whose port it is |
|---|---|
| `port` | The port of the Service on its cluster IP. Clients connect to it |
| `targetPort` | The port in the pod. A number or a name. Defaults to the value of `port` |
| `nodePort` | The port on every node, for `NodePort` and `LoadBalancer` |
| `containerPort` in the Pod | Needed here only if `targetPort` is a name |

A **named** `targetPort` is looked up in each pod separately, in the regular containers first and then in sidecars. Name *and* protocol must match. This allows the port number to change between versions: during a rollout, old pods can serve `http` on 8080 and new pods on 9090, and both are correct.

A **numeric** `targetPort` is copied as it is. Nobody checks that a container listens there.

> [!warning] A misspelled port name produces an endpoint without a port
> Derived from `getEndpointPorts` in `staging/src/k8s.io/endpointslice/utils.go`. If a pod has no port with the requested name and protocol, the controller logs this at a high verbosity level and leaves the port out. The pod's address still appears in an EndpointSlice, with `ready: true`, but that slice has no entry for the port. The list of addresses looks healthy, and connections fail. Always look at the `ports` of a slice as well as at its addresses.

If a Service has more than one port, every port needs a unique name. The name is what connects a Service port to the port in the EndpointSlice, so do not treat it as decoration. A single port may be unnamed, and then the name in the slice is the empty string.

`protocol` is `TCP` (default), `UDP` or `SCTP` ([[26 - SCTP, MPTCP and Other Transports]]). `appProtocol` (stable since v1.20) is a hint about what runs on top, for implementations that understand it. Its value is either a standard IANA service name such as `https`, one of `kubernetes.io/h2c`, `kubernetes.io/ws` and `kubernetes.io/wss`, or an own prefixed name such as `example.com/custom`. It is copied into the EndpointSlices. By itself it changes nothing.

### The four types

The types were designed to nest: each level adds something to the previous one.

| Type | What it adds | Reachable from |
|---|---|---|
| `ClusterIP` | A virtual address | Inside the cluster |
| `NodePort` | The same port on every node | Wherever the nodes are reachable |
| `LoadBalancer` | A request to an external implementation. Its address appears in `status.loadBalancer` | Depends on the implementation |
| `ExternalName` | Nothing of the above. Only a DNS alias | Clients of the cluster's DNS |

"Headless" is not a type. It is a `ClusterIP` Service with `clusterIP: None`.

## How a Service gets its addresses

### Allocation is part of the create request

Most of Kubernetes is asynchronous: you store an intent, and a controller acts later. Cluster IPs are an exception. When `kubectl apply` returns, `spec.clusterIP` is already filled in. KEP-1880 (a Kubernetes Enhancement Proposal is the design document of a feature) states the reason: making this asynchronous would be a major semantic change and would almost certainly break clients. The API server therefore does the allocation itself, inside the request.

```mermaid
sequenceDiagram
  participant U as Client
  participant A as API server
  participant S as Storage
  U->>A: "POST Service web"
  A->>A: "Defaults, mutating admission"
  A->>A: "Choose IP families"
  A->>S: "Create IPAddress 10.96.0.87"
  A->>S: "Reserve node ports, if needed"
  A->>A: "Validation, validating admission"
  A->>S: "Create Service"
  A-->>U: "201 Created, clusterIP set"
  Note over A,S: "If the Service cannot be stored, the IPAddress is deleted and the ports are released"
```

The order has a visible effect: a mutating webhook sees an empty `clusterIP`, and a validating webhook sees the allocated one. A request that is rejected after the allocation gives its address back.

The storage layer has no transaction that covers several objects, so the code imitates one: each step registers how to undo itself, and a failure runs the undo functions (`pkg/registry/core/service/storage`). If the API server is killed between the steps, an address stays reserved without a Service. A repair loop finds such leftovers, as described below.

With `--dry-run=server`, nothing is reserved. For a dynamically allocated address, the API server puts a placeholder into the answer, the first address of the range (for example `10.96.0.0`). Do not use that value for anything.

### ServiceCIDR and IPAddress objects

The addresses come from the objects of two cluster-scoped kinds in `networking.k8s.io/v1`, stable since v1.33:

- A **ServiceCIDR** describes one or two ranges, at most one per IP family. A **CIDR** block is a range written as address and prefix length ([[09 - IPv4]]).
- An **IPAddress** records one allocated address. Its *name* is the address, and `spec.parentRef` names the Service that has it.

```yaml
apiVersion: networking.k8s.io/v1
kind: IPAddress
metadata:
  name: 10.96.0.87
  labels:
    ipaddress.kubernetes.io/ip-family: IPv4
    ipaddress.kubernetes.io/managed-by: ipallocator.k8s.io
spec:
  parentRef:
    resource: services
    namespace: shop
    name: web
```

The name is the trick. Two objects of one kind cannot have the same name, so two API servers that pick the same address at the same moment cannot both succeed: one create fails with "already exists", and that server tries the next address. Uniqueness comes from an ordinary rule of the API, without any additional lock.

Before this design, all API servers shared one bitmap, a single stored object in which each bit stood for one address. KEP-1880 lists its problems: the range could not grow, its content was not visible, API servers with different configurations could fight over it, addresses could leak, and an IPv6 range could not be larger than a /108. The bitmap allocator and both feature gates of the migration (`MultiCIDRServiceAllocator` and `DisableAllocatorDualWrite`) no longer exist in v1.38.0. The new model is always on.

On start, the API server creates the ServiceCIDR named `kubernetes` from its flag `--service-cluster-ip-range`, if it does not exist yet. It checks again every 10 seconds and recreates it when it is missing. If the flag now adds a second family to the same first range, it extends the object. It does not overwrite any other difference. In that case it records the event `KubernetesDefaultServiceCIDRInconsistent` once. All API servers must have the same value for the flag.

### Which address is chosen

You can leave `clusterIP` empty, or ask for a specific address. Both happen in the same range, so a dynamic allocation could take the address that you wanted to use tomorrow. The classic example is cluster DNS, whose address is written into every kubelet's configuration.

To reduce this risk, each range is divided into two bands (KEP-3070, stable since v1.26). The size of the lower band is:

```text
min(max(16, size of the range / 16), 256)
```

| Range | Lower band, for static choices | Upper band, for dynamic allocation |
|---|---|---|
| `10.96.0.0/24` | 16 addresses, `10.96.0.1` to `10.96.0.16` | 238 |
| `10.96.0.0/20` | 256, `10.96.0.1` to `10.96.1.0` | 3838 |
| `10.96.0.0/16` | 256, `10.96.0.1` to `10.96.1.0` | 65278 |

A dynamic allocation starts at a random address in the upper band and searches forward for a free one. Only when the upper band is full does it use the lower one. So the band is a preference and not a guarantee. **To have a predictable address, choose it from the lower band and create the Service early.**

The network address (`.0`) and, for IPv4, the last address are never given out. The first usable address belongs to the Service `kubernetes` in the namespace `default`.

### Growing the range

When the range is full, creation fails with `failed to allocate a serviceIP for Service "web": range is full`. The remedy is a second ServiceCIDR. No restart is needed:

```yaml
apiVersion: networking.k8s.io/v1
kind: ServiceCIDR
metadata:
  name: services-extra
spec:
  cidrs:
    - 10.96.4.0/22
```

Each API server watches ServiceCIDRs and creates an in-memory allocator per range. For a new Service it tries the allocators in no fixed order, until one has a free address. Rules that follow from the validation code and the allocator:

| Rule | Detail |
|---|---|
| `spec.cidrs` is immutable | One exception: a second family can be added to a single-family object |
| Ranges may overlap | An address does not belong to one ServiceCIDR, but to every one that contains it |
| Bands are per range | If a new range contains an old one, the old allocator still gives out addresses dynamically that lie in the lower band of the new range |
| IPv6 prefixes must be /64 or longer | See the warning below |
| No check against pods, nodes or your office network | The API server cannot know them. Overlaps show up as unreachable destinations |
| The IP *families* are fixed by the flag | An IPv6 ServiceCIDR in a cluster whose API server flag has only an IPv4 range does not make Services dual-stack |

> [!warning] A ServiceCIDR can be Ready and still useless
> Derived from the code. The API accepts an IPv6 range such as `2001:db8::/48`, and the controller sets `Ready: True`. The allocator then refuses it, because the shortest allowed prefix is /64, and only the API server's log says so. After you add a range, create a test Service with an explicit address from it.

Adding a range is an act with consequences for the whole cluster network. Other components may have the old range in their own configuration, for example the network plugin, a proxy exclusion list, or a firewall. Check them first. If you want to restrict who can choose which ranges, the documentation gives examples of a ValidatingAdmissionPolicy ([[05 - Admission Control, Webhooks and CEL Policies]]). The default roles `view`, `edit` and `admin` contain no rules for ServiceCIDRs and IPAddresses, so ordinary namespace users cannot even read them unless you allow it.

### Removing a range

A ServiceCIDR has the finalizer `networking.k8s.io/service-cidr-finalizer`. A finalizer is an entry that holds back the deletion until somebody has done its cleanup ([[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]]). After you delete the object:

1. The API servers see the deletion timestamp and stop allocating from this range, unless another ServiceCIDR has exactly the same range.
2. The **service CIDR controller** in kube-controller-manager checks whether every IPAddress in it is also covered by another ServiceCIDR.
3. If not, it sets the condition `Ready: False` and waits. An event on an IPAddress or ServiceCIDR wakes it up again.
4. If yes, it waits until 10 seconds have passed since the deletion, so that all API servers have noticed, and then removes the finalizer.

This protects one invariant: **every allocated cluster IP lies inside at least one ServiceCIDR.** Replacing the *default* range is much more work, because existing Services must be recreated. The documentation has a separate page for it.

### The repair loop

Each API server runs a repair loop over Services and IPAddresses. It works through all of them at startup and then follows changes, with a full pass every 3 minutes by default.

| It finds | It does | Event reason |
|---|---|---|
| A Service whose address has no IPAddress | Creates the IPAddress | `ClusterIPNotAllocated` on the Service |
| An IPAddress whose Service does not exist, older than 60 seconds | Deletes it | `IPAddressNotAllocated` |
| Two Services with the same address | Reports it. You must recreate one | `ClusterIPAlreadyAllocated` |
| A Service whose address is outside all ranges | Reports it. The Service keeps its address | `ClusterIPOutOfRange` |

The 60 seconds are the default timeout of an API request. A younger IPAddress may belong to a Service that is still being created.

Do not delete an IPAddress by hand. Until the next pass, another Service can receive the same address.

### Node ports

For `NodePort`, and by default for `LoadBalancer`, the API server also reserves a port on *every* node from `--service-node-port-range` (default 30000-32767). The range must not overlap the ephemeral port range of the nodes, from which the kernel takes ports for outgoing connections.

Node ports still use the bitmap model, one shared object for the whole range. The same idea of two bands applies (KEP-3668, stable since v1.29), with other constants. For the default range, 30000-30085 is for static choices and 30086-32767 for dynamic allocation.

Details from the allocator code:

- The reservation is per *number*, not per protocol. Two different Services cannot share port 30053, even if one uses TCP and the other UDP. Inside *one* Service, a TCP and a UDP port with the same `port` number can share it. If you create a Service with port 53 for both TCP and UDP, both get the same node port automatically.
- `healthCheckNodePort` comes from the same range and counts against it.
- A leaked port is released in the third repair pass that sees it. The loop runs every 3 minutes.

## What you can change later

| Change | Allowed? |
|---|---|
| `selector`, `ports`, policies, affinity | Yes, at any time. The change reaches running clients within moments |
| `clusterIP` to another address, or between an address and `None` | No: `may not change once set`. Delete and recreate the Service |
| `type` among `ClusterIP`, `NodePort`, `LoadBalancer` | Yes. The cluster IP stays. Node ports are allocated or released |
| `type` to or from `ExternalName` | Yes. The cluster IP is released or newly allocated |
| Adding or removing the *second* IP family | Yes, through `ipFamilyPolicy` |
| The primary IP family | No, except on a headless Service |
| `loadBalancerClass` while the type stays `LoadBalancer` | No, not even adding it to a Service without one |
| `healthCheckNodePort` while it is needed | No |

You can apply a manifest without `clusterIP` or `nodePort` again and again. If an update leaves out a value that was allocated earlier, the API server fills in the old one (`patchAllocatedValues`). This is why declarative tools need no special handling for these fields. It also means that you cannot release an address by leaving it out.

## EndpointSlices

### The object

```yaml
apiVersion: discovery.k8s.io/v1
kind: EndpointSlice
metadata:
  name: web-x7k2p
  namespace: shop
  labels:
    kubernetes.io/service-name: web
    endpointslice.kubernetes.io/managed-by: endpointslice-controller.k8s.io
addressType: IPv4
ports:
  - name: http
    protocol: TCP
    port: 8080
endpoints:
  - addresses: ["10.244.3.17"]
    conditions:
      ready: true
      serving: true
      terminating: false
    nodeName: node-a
    zone: zone-1
    targetRef:
      kind: Pod
      namespace: shop
      name: web-6d5f7c9b8-abcde
```

| Part | Meaning |
|---|---|
| Label `kubernetes.io/service-name` | The *only* link from a slice to its Service. Consumers look slices up by it. The object's name means nothing |
| Label `endpointslice.kubernetes.io/managed-by` | Who writes this slice. Controllers leave the slices of others alone |
| `addressType` | `IPv4` or `IPv6`. Immutable. One slice, one family. (`FQDN` exists, is deprecated, and has no defined meaning) |
| `ports` | Applies to *every* endpoint in the slice |
| `endpoints[].addresses` | The API allows up to 100, but only the first one is used. The controller writes exactly one |
| `nodeName`, `zone` | Where the endpoint is. The zone comes from the node's label `topology.kubernetes.io/zone` |
| `hostname` | Set if the pod's `hostname` is set and its `subdomain` equals the Service name. DNS uses it |
| `hints` | Which zones or nodes should use this endpoint. Described below |

Slices of a selector-based Service have an owner reference to the Service, so the garbage collector removes them after it. They also copy the Service's labels.

### Why slices and not one list

The predecessor, the `Endpoints` object, held all addresses of a Service in one object. Each time one pod changed, the entire list was written again and sent to every node. KEP-752 calculates a rolling update of a Service with 20,000 endpoints in a cluster of 5,000 nodes: about 200 TB of transfer with one object, and about 1 TB with slices of 100. There was also a hard limit, because etcd does not accept objects above 1.5 MB by default.

Slices of 100 are a compromise. Smaller slices mean less data per change but more objects. The flag `--max-endpoints-per-slice` of kube-controller-manager sets the size, from 1 to 1000.

The price is paid by consumers: **you must read all slices of a Service and merge them.** The same endpoint may appear in two slices for a short time, because changes to different objects arrive separately. The documentation asks clients to remove duplicates.

### The three conditions

| Condition | For a pod, it is true when |
|---|---|
| `serving` | The Pod's `Ready` condition is `True` |
| `terminating` | The Pod has a deletion timestamp |
| `ready` | `serving` and not `terminating`. Always true if the Service has `publishNotReadyAddresses: true` |

A consumer must read a missing `ready` or `serving` as true and a missing `terminating` as false.

Why three? With only `ready`, a pod disappears from the list the moment it is deleted, although it can still answer for its whole grace period. Consider a node with a single local pod that is shutting down: there is something better to do than to drop the traffic. With `serving` and `terminating`, the proxy can fall back to pods that are terminating but still serving when no ready endpoint is left. KEP-1672 introduced the conditions for this purpose. The price is at least one more write per terminating pod.

Which pods are in a slice at all?

| Pod | In a slice? |
|---|---|
| Without an IP address, for example unscheduled | No |
| Running, not ready | Yes, with `ready: false` |
| Being deleted, containers still running | Yes, with `terminating: true` |
| Phase `Succeeded` or `Failed` | No |

So the presence of an address says little. The conditions matter.

### What the controller does

The EndpointSlice controller (`pkg/controller/endpointslice`, with the core logic in `staging/src/k8s.io/endpointslice`) watches Services, Pods, Nodes and EndpointSlices.

```mermaid
flowchart TD
  P["Pod changed: readiness, IPs, labels, deletion, phase"] --> F["Find Services in the namespace whose selector matches the old or new labels"]
  S["Service changed"] --> Q["Queue of Services"]
  F --> Q
  E["Own slice changed by somebody else"] --> Q
  Q --> R["List matching pods and own slices from the cache"]
  R --> X{"Cache older than my last write?"}
  X -- "yes" --> B["Retry with backoff"]
  X -- "no" --> G["Group pods by address type and set of ports"]
  G --> D["Compare with existing slices"]
  D --> W["Create, update, delete slices"]
```

In detail:

1. **Only relevant pod changes count.** The controller ignores a pod update that changes neither readiness, addresses, deletion, phase nor labels.
2. **It works per Service.** The pod event only determines which Services to queue. The sync then computes the complete desired state, in the level-triggered style of all controllers ([[01 - Controllers, Informers and the Reconciliation Loop]]).
3. **It groups.** Each combination of address type and resolved ports needs its own slices. A rolling update that changes the port behind a named `targetPort` therefore produces two groups while it lasts.
4. **It repairs.** If somebody edits or deletes one of its slices, the controller restores it, after a delay of at least one second.
5. **It protects itself from its own stale cache.** It remembers the generation of each slice it wrote. If the cache does not show that version yet, the sync stops with an error and is tried again. Without this, it could create duplicates.

If a sync fails, it is repeated after 1 s, 2 s, 4 s and so on, up to 1000 s, and given up after 15 retries. A later event starts it again. Repeated failures are visible as the event `FailedToUpdateEndpointSlices` on the Service.

Five Services are processed in parallel by default (`--concurrent-service-endpoint-syncs`). `--endpointslice-updates-batch-period` can delay syncs after pod changes to collect several into one write. The default is no delay.

**An empty Service still has a slice.** If no pod matches, the controller writes a placeholder with no endpoints and no ports. So "the Service has an EndpointSlice" is not a sign of health.

**The zone can lag behind.** Derived from the code: a change of a Node's zone label does not queue the Services with pods on it, except for Services that use the older topology annotation. The slice gets the new zone at the next sync of that Service. This matters if a cloud controller labels nodes after pods are already running there.

**A missing Node hides its pods.** If the Node object of a pod is gone, the controller leaves the pod out and tries again later. The exception is again `publishNotReadyAddresses: true`.

### How slices are filled

The controller tries to write as few slices as possible, because each write goes to every node. For each group:

1. Remove endpoints that are no longer wanted from the existing slices, and update changed ones.
2. If endpoints remain to be added, fill the slices that step 1 changed anyway, fullest first.
3. If some are still left, put them all into *one* unchanged slice that has room for all of them, choosing the one that will be fullest. If none has enough room, create a new slice.

It never rebalances. After many changes, a Service can have several half-empty slices, and that is intended. A rolling update repacks them as a side effect.

### Services without a selector

If a Service has no selector, the controller does nothing for it. You write the slices. This gives a cluster-internal name and address to something outside, for example a database on a fixed address:

```yaml
apiVersion: v1
kind: Service
metadata:
  name: orders-db
  namespace: shop
spec:
  ports:
    - name: postgres
      port: 5432
---
apiVersion: discovery.k8s.io/v1
kind: EndpointSlice
metadata:
  name: orders-db-1
  namespace: shop
  labels:
    kubernetes.io/service-name: orders-db
    endpointslice.kubernetes.io/managed-by: staff
addressType: IPv4
ports:
  - name: postgres
    protocol: TCP
    port: 5432
endpoints:
  - addresses: ["192.0.2.10"]
```

Points to watch:

- The port name must be the same in both objects.
- Loopback and link-local addresses are rejected. Another Service's cluster IP is not rejected, but it does not work, because kube-proxy does not support virtual addresses as a destination.
- Nobody checks the health of these endpoints. Without conditions, they count as ready until you change the slice.
- The API server refuses to proxy to endpoints that are not pods. `kubectl port-forward service/orders-db` fails.

> [!warning] Removing a selector freezes the endpoints
> Derived from the code. If you delete the selector from an existing Service, or change its type to `ExternalName`, the controller stops touching the slices, but it does not delete them. The last known addresses stay, also after those pods are gone and their addresses belong to other pods. Delete the old slices yourself. The reverse also needs care: if you add a selector to a Service with handwritten slices, both sets are used together, because the controller ignores slices with another `managed-by` value.

### Who may write EndpointSlices

A slice can name any address, also one in another namespace. Whoever can write slices can therefore point a Service, and a load balancer or ingress controller that uses it, at pods that a NetworkPolicy should protect. This is CVE-2021-25740. The mitigation is in the default roles: in clusters created with v1.22 or later, `edit` and `admin` do not allow writing EndpointSlices or Endpoints. A cluster that was created earlier and upgraded since still has the old permission until somebody removes it. See [[03 - Authorization and RBAC]].

### Endpoints, the deprecated predecessor

`v1` Endpoints is deprecated since v1.33. The API stays, and every request to it returns the warning `v1 Endpoints is deprecated in v1.33+; use discovery.k8s.io/v1 EndpointSlice`. Two controllers still serve it by default:

| Controller | Direction | Limits |
|---|---|---|
| `endpoints-controller` | Pods to Endpoints | At most 1000 addresses, then the annotation `endpoints.kubernetes.io/over-capacity: truncated`. Only the primary IP family. No zones, hints or terminating state |
| `endpointslice-mirroring-controller` | Handwritten Endpoints to EndpointSlices | Only for Services without a selector. At most 1000 addresses per subset. Not with the label `endpointslice.kubernetes.io/skip-mirror: "true"` or a leader election annotation |

Write new code only against EndpointSlices, and search your scripts for `endpoints`. KEP-4974 aims for clusters that can run without both controllers.

## Variants of a Service

### Headless Services

With `clusterIP: None`, no address is allocated, and the service proxy ignores the Service. The controller still writes EndpointSlices, with the additional label `service.kubernetes.io/headless`. DNS returns the addresses of the endpoints themselves, and the client chooses.

| Use it when | Do not use it when |
|---|---|
| Each pod is a separate identity, as in a StatefulSet ([[05 - StatefulSets]]) | You want connections to be spread by the platform |
| The client does its own load balancing, for example a gRPC library that opens a connection to every backend | Clients cache DNS answers for a long time |
| You need the list of peers | You need `port` and `targetPort` to differ. No rewriting happens, so the client must connect to the pod's real port |

A headless Service may have no ports at all. `sessionAffinity`, `externalIPs` and `loadBalancerIP` are ignored, and the API server warns about each.

`publishNotReadyAddresses: true` makes every endpoint `ready`. Its purpose is peer discovery: members of a cluster must find each other *before* they are ready. Two effects are easy to overlook. A terminating pod also stays `ready: true` until it is gone. And the field works on every Service, so on a normal Service it sends client traffic to pods that failed their readiness probe. Use a second Service for the clients.

### NodePort

A `NodePort` Service has a cluster IP as well. In addition, every node accepts connections to the allocated port and passes them to an endpoint, on whichever node it runs.

On which of the node's addresses the port is open depends on the proxy mode: by default all of them in kube-proxy's iptables mode, and only the primary address in nftables mode. kube-proxy's `--nodeport-addresses` controls it.

A node port is mainly a building block for something in front of it. If clients use node addresses directly, they need to know which nodes exist and which are healthy, and nobody tells them.

### LoadBalancer

`type: LoadBalancer` is a request. The API server allocates a cluster IP and node ports and stores the object. Then some controller *outside* the core has to act: a cloud-controller-manager, or a product such as MetalLB. It creates the load balancer and writes the result to `status.loadBalancer.ingress`, as an IP address or a host name. Until then `kubectl get service` shows `<pending>`. **In a cluster without such a controller it stays `<pending>` forever, and no error appears.**

| Field | Purpose |
|---|---|
| `loadBalancerClass` | Selects an implementation by name, for example `example.com/internal`. The default implementation ignores Services with a class. If no controller knows the class, nothing happens. Stable since v1.24 |
| `allocateLoadBalancerNodePorts: false` | Saves node ports when the load balancer sends directly to pods. If you set it on an existing Service, the ports stay until you remove the `nodePort` values. Stable since v1.24 |
| `loadBalancerSourceRanges` | Allowed client ranges, if the implementation supports it |
| `loadBalancerIP` | Deprecated since v1.24, because each implementation treated it differently. Use the annotations of your implementation |
| `status.loadBalancer.ingress[].ipMode` | Written by the controller. `VIP` (default): packets arrive at the node with the load balancer's address as destination. `Proxy`: they arrive addressed to the node or the pod. Stable since v1.32 |

One Service can use TCP and UDP ports together, if the implementation supports it. The rest of the story, including health checks and failover, is in [[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]].

### ExternalName

```yaml
apiVersion: v1
kind: Service
metadata:
  name: payments
  namespace: shop
spec:
  type: ExternalName
  externalName: payments.example.com
```

Cluster DNS answers a lookup for `payments.shop` with a CNAME record, an alias to `payments.example.com` ([[33 - DNS]]). There is no address, no proxy and no EndpointSlice, and `ports` have no effect on traffic.

The client still believes it is talking to `payments`. It sends that name in the HTTP `Host` header and expects it in the TLS certificate, and the remote server knows neither. The documentation warns about both. An IP address in `externalName` is accepted as text but never resolves. For a fixed address, use a Service without a selector.

### External IPs

`spec.externalIPs` tells every service proxy to accept traffic for additional addresses that you name. Kubernetes neither assigns nor checks them. Making the traffic arrive at a node is your job.

> [!danger] externalIPs lets a namespace user intercept traffic
> Anyone who may create or change a Service can name *any* address, also one that belongs to somebody else, such as a public DNS server. Nodes then redirect traffic for that address to the attacker's pods. This is CVE-2020-8554. The field is deprecated since v1.36, and the API server returns a warning when it is used. Turn it off with the admission plugin `DenyServiceExternalIPs`, which is disabled by default. It blocks new uses and leaves existing ones.

In v1.38, kube-proxy still implements the field. Its feature gate `AllowServiceExternalIPs` is on by default, and turning it off removes the behaviour. According to the project's announcement (May 2026), it will be off by default from v1.40 at the earliest and gone from v1.43 at the earliest.

The same risk exists in a smaller form with `status.loadBalancer.ingress[].ip`. The default roles do not let users write `services/status`, and you should keep it that way.

### The Service named kubernetes

The Service `kubernetes` in `default` is how pods reach the API server. It has no selector. Each API server registers its own address, and they maintain the EndpointSlice `kubernetes` together: every 10 seconds, with entries that expire after 15 seconds if a server stops renewing. If you delete the Service, it is created again. It is always single-stack, and its family must match the API server's advertised address.

## Which endpoint gets the connection

By default, each new connection goes to any ready endpoint in the cluster. Four settings narrow this down. All of them are *instructions to the service proxy*. The control plane only stores them and, for one of them, computes hints. Another proxy than kube-proxy can support them differently.

### Traffic policies: hard rules

| Field | Applies to traffic arriving for |
|---|---|
| `internalTrafficPolicy` | The cluster IP |
| `externalTrafficPolicy` | Node ports, load balancer addresses and external IPs |

With `Cluster`, all ready endpoints are candidates. With `Local`, only endpoints on the node that handles the packet. **If there is none, the traffic is dropped**, even if hundreds of endpoints run elsewhere.

`internalTrafficPolicy: Local` (stable since v1.26) fits an agent that runs on every node as a DaemonSet, where the local instance is the only right one. For ordinary Services it is a trap.

`externalTrafficPolicy: Local` has a different motive, the **client's source address**. With `Cluster`, the packet may have to go to a second node, and the first one replaces the source address with its own, so that the reply comes back the same way. With `Local`, there is no second hop and no replacement.

| Path | Policy | Source address that the pod sees |
|---|---|---|
| Pod to cluster IP | any | The client pod's address. The documentation states this for kube-proxy in iptables mode |
| Outside to node port, directly or through a load balancer that forwards packets | `Cluster` | An address of the node that received it |
| Outside to node port | `Local` | The client's address |
| Outside through a load balancer that forwards packets | `Local` | The client's address |
| Outside through a load balancer that is a proxy | any | The load balancer's address. The client's address needs an HTTP header or the PROXY protocol |

The cost of `Local` is that somebody must know which nodes have an endpoint. For `LoadBalancer`, the API server allocates `healthCheckNodePort`, and each node answers there whether it has a local endpoint. The load balancer then avoids the others. A plain `NodePort` Service gets no such port. The second cost is imbalance: a load balancer usually spreads over *nodes*, so with two pods on node A and one on node B, each pod on A receives 25% and the one on B 50%.

One exception is written in the API reference: traffic *from inside the cluster* to a load balancer address or external IP always gets `Cluster` semantics.

### Traffic distribution: a preference

`trafficDistribution` (stable since v1.33) asks for near endpoints and never drops traffic for lack of them.

| Value | Order of preference |
|---|---|
| unset | Any endpoint |
| `PreferSameZone` | Same zone, then anywhere |
| `PreferSameNode` | Same node, then same zone, then anywhere |
| `PreferClose` | Deprecated old name of `PreferSameZone`. The API server warns |

`PreferSameZone` and `PreferSameNode` are stable since v1.35.

The mechanism has two halves. The EndpointSlice controller writes a **hint** on each ready endpoint: its own zone in `hints.forZones`, and for `PreferSameNode` also its own node in `hints.forNodes`. The proxy then keeps only the endpoints whose hint names its own zone or node. In v1.38.0, kube-proxy uses the hints only if *every* ready endpoint has one. One endpoint on a node without a zone label is enough to switch the whole Service back to cluster-wide routing.

This keeps traffic cheap and fast, and it makes *you* responsible for balance. The rule is "if there are endpoints in the zone, they receive all traffic of that zone". One pod in a busy zone gets all of that zone's traffic, while pods elsewhere are idle. Combine it with topology spread constraints ([[03 - Placement - Affinity, Taints and Topology Spread]]), or with a Deployment per zone.

### The older topology annotation

The annotation `service.kubernetes.io/topology-mode: Auto` was the earlier attempt. The controller gives each zone a share of the endpoints according to its share of allocatable CPU, and may give endpoints of one zone to another. If the result would overload a zone by more than 20%, it sets no hints at all and records the event `TopologyAwareHintsDisabled`. Users found it hard to predict, which is why KEP-4444 introduced the field. If both are set, the annotation wins. Use the field.

### Session affinity

`sessionAffinity: ClientIP` sends connections from one client address to the same endpoint. `sessionAffinityConfig.clientIP.timeoutSeconds` sets the maximum time that this lasts (default 10800, three hours, maximum 86400). On Windows nodes, the timeout is not supported.

It works on addresses, so everyone behind one NAT gateway counts as one client. If the source address was replaced on the way, clients are mixed up. There is no affinity by cookie here. That belongs to the HTTP layer ([[08 - Ingress]], [[09 - The Gateway API]]). And it is a convenience and no guarantee: when the endpoint goes away, the session goes elsewhere. Do not keep the only copy of a session in a pod.

### How the settings combine

| Question, in this order | Answer |
|---|---|
| Is the policy for this kind of traffic `Local`? | Only local endpoints. `trafficDistribution` is ignored for this traffic |
| Otherwise, are there usable hints for this node or zone? | Only those endpoints |
| Otherwise | All ready endpoints |
| Is no ready endpoint left in the candidates? | Endpoints that are `serving` and `terminating` |
| Still none? | The connection fails |

This order is my summary of `pkg/proxy/topology.go`. The details are in [[05 - kube-proxy and the Service Data Plane]].

## Dual-stack Services

In a dual-stack cluster, pods have one IPv4 and one IPv6 address. A Service does not automatically have both. You ask for it:

| `ipFamilyPolicy` | Dual-stack cluster | Single-stack cluster |
|---|---|---|
| `SingleStack` (default) | One address, from the first configured range or the family in `ipFamilies` | One address |
| `PreferDualStack` | Two addresses | One address |
| `RequireDualStack` | Two addresses | Creation fails |

`ipFamilies` selects the families and their order. The first is the *primary* one: it decides `clusterIP` and cannot be changed later. To convert a Service, change only `ipFamilyPolicy`. The API server allocates or releases the second address.

- Each family has its own EndpointSlices. A dual-stack Service has at least two. A pod with only an IPv4 address is simply missing in the IPv6 slices.
- Existing `PreferDualStack` Services are not converted when the *cluster* becomes dual-stack. The code avoids such silent changes on purpose. Set the policy to `RequireDualStack` to trigger the change.
- A headless Service *without* a selector defaults to `RequireDualStack`, even in a single-stack cluster, because the API server cannot know which addresses you will write.
- The deprecated Endpoints object shows only the primary family.

## Worked examples

> [!info] These examples are illustrative
> They are built from the documentation and the v1.38.0 source code. Nothing was captured from a cluster. Names and addresses are invented.

### Example 1: from kubectl apply to the first endpoint

The Deployment `web` runs three ready pods. You apply the Service `web`. The range is `10.96.0.0/16`.

| # | Who | What happens |
|---|---|---|
| 1 | API server | Sets the defaults: `type: ClusterIP`, `sessionAffinity: None`, `internalTrafficPolicy: Cluster`, `protocol: TCP` |
| 2 | API server | Sets `ipFamilyPolicy: SingleStack` and `ipFamilies: [IPv4]` |
| 3 | API server | Picks a random free address above `10.96.1.0`, for example `10.96.143.12`, and creates the IPAddress with this name |
| 4 | API server | Validates and stores the Service. The client gets `201 Created` |
| 5 | EndpointSlice controller | Sees the Service, lists the pods with `app=web`, and finds three. All resolve `http` to 8080, so there is one group |
| 6 | EndpointSlice controller | Creates one slice, `web-<random>`, with three endpoints |
| 7 | Service proxy on each node | Sees both objects and programs its rules |
| 8 | Cluster DNS | Answers `web.shop.svc.cluster.local` with `10.96.143.12` |

Between steps 4 and 7 the address exists and leads nowhere. Clients must retry. This is normal and short.

### Example 2: range arithmetic

A cluster was installed with `10.96.0.0/24`.

- Usable: 2^(32 - 24) - 2 = 256 - 2 = **254** addresses.
- Lower band: min(max(16, 256 / 16), 256) = min(16, 256) = **16**, `10.96.0.1` to `10.96.0.16`.
- Upper band: 254 - 16 = **238**, `10.96.0.17` to `10.96.0.254`.
- `kubernetes` has `.1`, and DNS by convention `.10`. So 252 Services with a cluster IP can follow. Headless and ExternalName Services do not count.

After 238 dynamic allocations, the next ones come from the lower band. From then on, a static choice can collide.

You add `10.96.4.0/22`: 2^(32 - 22) - 2 = 1024 - 2 = 1022 addresses. Its lower band is max(16, 1024 / 16) = 64, so `10.96.4.1` to `10.96.4.64`. The total is 254 + 1022 = **1276**.

What if you add `10.96.0.0/16` instead, which contains the old range? The total is 65534 and not the sum, because the /24 lies inside it. The lower band of the /16 is `10.96.0.1` to `10.96.1.0`. But the allocator of the /24 still exists and still hands out `10.96.0.17` to `10.96.0.254` dynamically. For a predictable static address, use `10.96.0.1` to `10.96.0.16`, which is the lower band of *both* ranges.

### Example 3: packing slices

A Service with 250 ready pods, a maximum of 100 per slice. All changes of one row are handled in one sync.

| Event | Slices after it | Writes | Reasoning |
|---|---|---|---|
| Start | A 100, B 100, C 50 | 3 creates | |
| 10 pods added | A 100, B 100, C 60 | 1 update | C is the only slice with room for all 10 |
| 45 pods added | A 100, B 100, C 60, D 45 | 1 create | 60 + 45 = 105 does not fit. The controller does *not* split into 40 + 5, because that would be two writes |
| 30 pods of A removed, 20 added | A 90, B 100, C 60, D 45 | 1 update | A changes anyway, so it is filled first |
| 60 pods added | A 90, B 100, C 60, D 45, E 60 | 1 create | No slice has room for 60 |

At the end there are 355 endpoints in 5 slices. Perfect packing would need 4. The controller accepts one extra object to save writes. If the cluster has 1000 nodes, each avoided write saves 1000 transmissions.

### Example 4: one pod is deleted

The Service `web` has three endpoints. One pod is deleted during a rollout. Its application keeps serving for a few seconds and then closes.

| Moment | Pod | Its endpoint: ready, serving, terminating |
|---|---|---|
| Before | Running, `Ready: True` | true, true, false |
| Deletion timestamp is set | Still running, still ready | **false**, true, **true** |
| Readiness probe fails | Still running, `Ready: False` | false, **false**, true |
| Containers have ended | Phase `Succeeded` or `Failed`, or the object is gone | Removed from the slice |

That is up to three writes for one pod. In the second row, the proxies take the pod out of the choice for new connections, because two ready endpoints are left. If this pod were the only one, they would keep using it, since it is `serving` and `terminating`. This helps only as long as the application really still answers, which is why a `preStop` delay matters ([[02 - Pod Lifecycle, Probes and Termination]]).

### Example 5: two topology mechanisms compared

Three zones with equal allocatable CPU. The Service has 4 pods: 2 in zone a, 1 in b, 1 in c. Each zone sends 300 requests per second.

**`trafficDistribution: PreferSameZone`.** Each zone keeps its traffic. The pods in a get 150 each, the pod in b 300, the pod in c 300. Without the field, each pod gets 900 / 4 = 225. No traffic crosses zones, and two pods carry a third more than the average.

If the pod in c fails, zone c has no endpoint and its 300 requests go to the other three pods evenly, 100 each. Then a has 250 per pod and b 400. Without the field, the three pods would get 300 each. Plan the capacity for this case.

**`topology-mode: Auto`.** Each zone should get a third, 4 / 3 = 1.33 endpoints. The minimum per zone that keeps the overload below 20% is ceil(1.33 / 1.2) = ceil(1.11) = 2. Three zones need 6, and only 4 exist. The controller sets no hints and records `Unable to allocate minimum required endpoints to each zone without exceeding overload threshold (4 endpoints, 3 zones)`.

The same calculation for other sizes shows why users found this unpredictable:

| Ready endpoints | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 and more |
|---|---|---|---|---|---|---|---|---|---|---|
| Hints? | yes | no | no | yes | yes | no | yes | yes | no | yes |

An autoscaler that goes from 6 to 8 pods passes through both states.

## Good practice

- **Name every port, also when there is only one.** Rule of thumb: the name connects Service, EndpointSlice and policy objects, and adding a second port later forces you to name the first. To test it, look for unnamed ports in your manifests.
- **Prefer a named `targetPort`.** Documented: pods can then change their port number without breaking clients. Check the spelling against the container's `ports`, because the error is silent.
- **Let the cluster choose cluster IPs, and use the lower band for exceptions.** Documented: the band reduces the risk of a collision.
- **Alert before the Service range is full.** Rule of thumb: compare `kube_apiserver_clusterip_allocator_allocated_ips` with `kube_apiserver_clusterip_allocator_available_ips`. A full range stops every deployment that contains a new Service. To test it, count your Services against the size of the range.
- **Do not use `externalIPs`.** Documented: the project recommends moving away from the field and enabling `DenyServiceExternalIPs`.
- **Expect no source address unless you asked for it.** Documented: `externalTrafficPolicy: Local` preserves it. Access lists in the application that rely on addresses need this, or a header from a proxy in front.
- **Use `Local` policies only where an endpoint exists wherever traffic arrives.** Rule of thumb: with `internalTrafficPolicy: Local`, that means a DaemonSet. Otherwise use `PreferSameNode`, which falls back. To test it, delete the local pod and connect from the same node.
- **Set `trafficDistribution` together with topology spread.** Documented as a mitigation for overloaded endpoints. To test it, remove one zone's pods and watch the load of the others.
- **Set `managed-by` on slices that you write yourself.** Documented: use a value of your own, so that no controller and no colleague takes them for managed ones.
- **Migrate from Endpoints to EndpointSlice.** Documented since v1.33.
- **Allow writing EndpointSlices only to controllers.** Documented: this is the mitigation for CVE-2021-25740.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Connection to the Service fails at once or times out, the slice has no endpoints | The selector matches no pod | Compare `spec.selector` with the pod labels in the *same* namespace |
| Addresses are listed, all with `ready: false` | The pods fail their readiness probe | Fix the application or the probe ([[02 - Pod Lifecycle, Probes and Termination]]) |
| Addresses are ready, `ports` of the slice is empty or lacks the port | A named `targetPort` does not match name and protocol of a container port | Correct the name |
| Endpoints are correct, connection refused | A numeric `targetPort` on which nothing listens, or the application listens only on `127.0.0.1` | Connect to the pod address directly to confirm, then fix the port or the listen address |
| Some requests reach a wrong application | The selector is too broad, or handwritten slices share the label `kubernetes.io/service-name` | List all slices of the Service and check `targetRef` and `managed-by` |
| Traffic goes to addresses that no longer exist | The selector was removed and the old slices stayed | Delete the old slices |
| `failed to allocate a serviceIP for Service "...": range is full` | All ranges are used up | Add a ServiceCIDR, or delete unused Services |
| `provided IP is already allocated` | The static address is taken. The IPAddress object names the owner | Choose another one from the lower band |
| `the provided network does not match the current range` | The static address is in no range that is ready | Check the ServiceCIDRs |
| `provided port is already allocated` | Another Service has this node port, perhaps with another protocol | Choose another port |
| `may not change once set` on `clusterIPs` | You tried to change the address, or to switch to or from headless | Delete and recreate the Service, with a short outage |
| `EXTERNAL-IP` stays `<pending>` | No controller implements `LoadBalancer`, or none knows the `loadBalancerClass` | Install one, or correct the class |
| Works from some nodes only | A `Local` policy and no local endpoint | Use `Cluster` or `PreferSameNode`, or run a pod on each node |
| The application sees node addresses as clients | `externalTrafficPolicy: Cluster` | `Local`, or a proxy header |
| One zone's pods are overloaded | `PreferSameZone` with uneven pods or clients | Spread the pods, scale per zone, or remove the field |
| `PreferSameZone` has no effect | At least one ready endpoint has no zone, because its node lacks the label | Label the nodes, then check `hints` in the slices |
| A ServiceCIDR hangs in deletion | IPAddresses in it are not covered by another range | Recreate these Services, or add a covering range |
| `kubectl port-forward service/...` fails, the Service works | The Service has no selector. The API server only proxies to pods | Forward to a pod, or connect from inside the cluster |
| Traffic hits pods that are not ready | `publishNotReadyAddresses: true` | Use a separate Service for clients |

## Debugging

### Walk from the Service to the pod

```mermaid
flowchart TD
  A{"Does the Service have the address and type you expect?"} -- "no" --> A1["Events and status of the Service"]
  A -- "yes" --> B{"Do its slices contain addresses?"}
  B -- "no" --> B1["Selector and pod labels, namespace"]
  B -- "yes" --> C{"Is ready true for some of them?"}
  C -- "no" --> C1["Readiness of the pods"]
  C -- "yes" --> D{"Do the slices list the port, with the right number?"}
  D -- "no" --> D1["targetPort name and protocol"]
  D -- "yes" --> E{"Does a pod answer at address and port directly?"}
  E -- "no" --> E1["Application, NetworkPolicy, pod network"]
  E -- "yes" --> F{"Does the cluster IP answer?"}
  F -- "no" --> F1["Service proxy on the client's node, Local policies"]
  F -- "yes" --> G["DNS, or the path from outside"]
```

Up to question D, everything can be answered from the API. From E on, you need a connection from inside the cluster.

```bash
kubectl -n shop get service web -o yaml
kubectl -n shop describe service web
kubectl -n shop get pods -l app=web -o wide
kubectl -n shop get endpointslices -l kubernetes.io/service-name=web -o yaml
kubectl get servicecidrs
kubectl get ipaddresses
kubectl get ipaddress 10.96.143.12 -o yaml
```

Three traps when reading the output:

- **`kubectl get endpointslices` lists all addresses, also those that are not ready.** The table has no column for conditions. Use `-o yaml`. `kubectl describe service` is the opposite: its `Endpoints` line shows only ready ones.
- **Both show at most three addresses.** A longer list ends with a count of the rest.
- **The `EXTERNAL-IP` column mixes sources.** It shows load balancer addresses and `externalIPs` together.

A compact view of the conditions:

```bash
kubectl -n shop get endpointslices -l kubernetes.io/service-name=web \
  -o jsonpath='{range .items[*].endpoints[*]}{.addresses[0]}{"\t"}{.conditions}{"\t"}{.nodeName}{"\n"}{end}'
```

If the API looks right and connections still fail, continue with [[05 - Troubleshooting Cluster Networking]].

### Events and metrics

| Event reason | On | Meaning |
|---|---|---|
| `FailedToUpdateEndpointSlices` | Service | A sync failed. The message has the API error, for example from a quota or webhook |
| `TopologyAwareHintsEnabled`, `TopologyAwareHintsDisabled` | Service | The annotation is in use. The message gives the reason |
| `ClusterIPNotAllocated`, `ClusterIPAlreadyAllocated`, `ClusterIPOutOfRange` | Service | Findings of the address repair loop |
| `PortNotAllocated`, `PortAlreadyAllocated`, `PortOutOfRange` | Service | The same for node ports. The last one appears after the port range flag was changed |
| `KubernetesDefaultServiceCIDRInconsistent` | ServiceCIDR `kubernetes` | An API server's flag differs from the stored object |

| Metric | Component | Use |
|---|---|---|
| `kube_apiserver_clusterip_allocator_allocated_ips`, `..._available_ips` (label `cidr`) | kube-apiserver | How full each range is |
| `kube_apiserver_nodeport_allocator_allocated_ports`, `..._available_ports` | kube-apiserver | The same for node ports |
| `endpoint_slice_controller_syncs` (label `result`: `success`, `stale`, `error`) | kube-controller-manager | Whether syncs work. Some `stale` results are normal |
| `endpoint_slice_controller_num_endpoint_slices`, `..._desired_endpoint_slices` | kube-controller-manager | How far packing is from perfect |
| `endpoint_slice_controller_endpointslices_changed_per_sync` | kube-controller-manager | How many writes each change costs |

The controller also writes the annotation `endpoints.kubernetes.io/last-change-trigger-time` on slices. It is the time of the pod or Service change that caused the write. Service proxies can compare it with their own clock to measure the delay until a change takes effect.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Name of the reserved `managed-by` value | "Service" says to avoid the reserved value `controller` | The controller uses `endpointslice-controller.k8s.io` (`pkg/controller/endpointslice/endpointslice_controller.go`), as the "EndpointSlices" page says. The mirroring controller uses `endpointslicemirroring-controller.k8s.io` | Avoid these two values in slices that you write |
| Smallest lower band | "Service ClusterIP allocation" says never less than 16 | A range of 16 addresses or fewer, such as a /28, has no lower band at all (`calculateRangeOffset` in `pkg/registry/core/service/ipallocator/bitmap.go`) | In a tiny range, any address can be taken dynamically |
| `targetPort` on headless Services | The API reference says that the field is ignored if `clusterIP` is `None` | The controller resolves `targetPort` and writes it as the port in the EndpointSlice (`getEndpointPorts` in `staging/src/k8s.io/endpointslice/utils.go`) | Consumers of slices see the `targetPort`. Keep both fields equal, as the docs advise, and the question does not arise |
| Ports of a slice | The API reference says that slices from the controller always have at least one port, and that a slice may have at most 100 | A placeholder slice, a headless Service without ports and an unresolved port name give an empty list. Validation allows up to 20,000 ports (`pkg/apis/discovery/validation/validation.go`) | Client code must handle an empty `ports` list |
| Reason on a ServiceCIDR that cannot be deleted | "Extend Service IP Ranges" shows the reason `OrphanIPAddress` | The reason is `Terminating` (`pkg/controller/servicecidrs/servicecidrs_controller.go`) | Do not match on the reason from the example |
| Mixed protocols on `LoadBalancer` | "Service" says that by default all ports must have the same protocol, and names the feature gate `MixedProtocolLBService` | The gate no longer exists, and the API accepts mixed protocols always | Only your load balancer implementation can refuse them. Do not set the gate |
| Default of `--mirroring-max-endpoints-per-subset` | The kube-controller-manager reference shows the default 1000, and its text says 100 | 1000 (`pkg/controller/endpointslicemirroring/config/v1alpha1/defaults.go`) | Rely on 1000 |

## Checklist

- [ ] The selector matches exactly the pods I mean, in the same namespace.
- [ ] Every port has a name, and each named `targetPort` exists in the containers with the same protocol.
- [ ] The pods have an honest readiness probe, because `ready` in the slices depends on it.
- [ ] Clients do not use a Service with `publishNotReadyAddresses`.
- [ ] I know which `type` I need, and which component implements `LoadBalancer` in this cluster.
- [ ] `Local` policies are used only where an endpoint exists on each receiving node.
- [ ] If the application needs client addresses, I have checked which address really arrives.
- [ ] `trafficDistribution` is combined with a spread of pods over zones.
- [ ] Fixed cluster IPs and node ports come from the lower band.
- [ ] The Service range does not overlap other networks, and its use is monitored.
- [ ] `externalIPs` is blocked, and only controllers can write EndpointSlices.
- [ ] No script or controller of mine still depends on Endpoints.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Watch the conditions.** Goal: see `ready`, `serving` and `terminating` move separately. Watch the slices of a Service while you delete one pod whose application takes 20 seconds to stop. Then repeat it with a Deployment of one replica. Observe which conditions change and in which order.
2. **Break the port name.** Goal: recognise a silent failure. Change a named `targetPort` to a name that no container has. Observe the Service, its events, the addresses and the `ports` of the slice.
3. **Fill a range.** Goal: understand allocation. In a cluster with a very small Service range, create Services until creation fails. Observe the order of the addresses. Add a ServiceCIDR, continue, and then try to delete the new range.
4. **Change the port during a rollout.** Goal: see grouping. Change the number behind a named port in a Deployment with several replicas. Observe how many slices exist during and after the rollout.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Service: `/docs/concepts/services-networking/service/`
- EndpointSlices: `/docs/concepts/services-networking/endpoint-slices/`
- Service ClusterIP allocation: `/docs/concepts/services-networking/cluster-ip-allocation/`
- Service Internal Traffic Policy: `/docs/concepts/services-networking/service-traffic-policy/`
- Topology Aware Routing: `/docs/concepts/services-networking/topology-aware-routing/`
- IPv4/IPv6 dual-stack: `/docs/concepts/services-networking/dual-stack/`
- Virtual IPs and Service Proxies: `/docs/reference/networking/virtual-ips/`
- Protocols for Services: `/docs/reference/networking/service-protocols/`
- Extend Service IP Ranges: `/docs/tasks/network/extend-service-ip-ranges/`
- Kubernetes Default ServiceCIDR Reconfiguration: `/docs/tasks/network/reconfigure-default-service-ip-ranges/`
- Using Source IP: `/docs/tutorials/services/source-ip/`
- Create an External Load Balancer: `/docs/tasks/access-application-cluster/create-external-load-balancer/`
- Object Names and IDs: `/docs/concepts/overview/working-with-objects/names/`
- Using RBAC Authorization (write access for EndpointSlices): `/docs/reference/access-authn-authz/rbac/`
- Admission Controllers (DenyServiceExternalIPs): `/docs/reference/access-authn-authz/admission-controllers/`
- Well-Known Labels, Annotations and Taints: `/docs/reference/labels-annotations-taints/`
- kube-apiserver and kube-controller-manager references, Feature Gates (removed): `/docs/reference/command-line-tools-reference/`
- Kubernetes v1.33: Continuing the transition from Endpoints to EndpointSlices (blog, 2025-04-24)
- Kubernetes v1.36: Deprecation and removal of Service ExternalIPs (blog, 2026-05-14)
- Kubernetes 1.27: Avoid Collisions Assigning Ports to NodePort Services (blog, 2023-05-11)

Enhancement proposals (the GitHub repository `kubernetes/enhancements`, `keps/sig-network`):

- KEP-752 EndpointSlice API, KEP-4974 Deprecate v1.Endpoints
- KEP-1672 Tracking Terminating Endpoints in EndpointSlice
- KEP-1880 Multiple Service CIDRs, KEP-3070 Reserve Service IP Range For Dynamic and Static IP Allocation, KEP-3668 Reserve Nodeport Ranges
- KEP-2086 Service Internal Traffic Policy, KEP-2433 Topology Aware Hints, KEP-4444 Traffic Distribution for Services, KEP-3015 PreferSameZone and PreferSameNode Traffic Distribution
- KEP-563 Kubernetes Dual-stack Support, KEP-1864 Optionally Disable Node Ports, KEP-1860 load balancer IP mode
- KEP-5311 Relaxed validation for Services names, KEP-5707 Deprecate Service.spec.externalIPs

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `staging/src/k8s.io/api/core/v1/types.go`, `staging/src/k8s.io/api/discovery/v1/types.go`, `staging/src/k8s.io/api/networking/v1/types.go`
- `pkg/registry/core/service/storage/alloc.go`, `pkg/registry/core/service/storage/storage.go`, `pkg/registry/core/service/strategy.go`
- `pkg/registry/core/service/ipallocator/ipallocator.go`, `cidrallocator.go` and `controller/repairip.go`; `pkg/registry/core/service/portallocator/allocator.go` and `controller/repair.go`; `pkg/registry/core/rest/storage_core.go`
- `pkg/controller/servicecidrs/servicecidrs_controller.go`, `pkg/controlplane/controller/defaultservicecidr/default_servicecidr_controller.go`
- `pkg/controller/endpointslice/endpointslice_controller.go`, `staging/src/k8s.io/endpointslice/reconciler.go`, `utils.go`, `trafficdist/trafficdist.go`, `topologycache/`, `util/`
- `pkg/controller/endpointslicemirroring/`, `pkg/controller/endpoint/endpoints_controller.go`
- `pkg/controlplane/controller/kubernetesservice/controller.go`, `pkg/controlplane/reconcilers/`
- `pkg/apis/core/v1/defaults.go`, `pkg/apis/core/validation/validation.go`, `pkg/apis/discovery/validation/validation.go`, `pkg/apis/networking/validation/validation.go`, `pkg/api/service/warnings.go`
- `pkg/proxy/topology.go`, `pkg/proxy/serviceport.go`, `plugin/pkg/admission/network/denyserviceexternalips/admission.go`, `plugin/pkg/auth/authorizer/rbac/bootstrappolicy/policy.go`
- `pkg/printers/internalversion/printers.go`, `staging/src/k8s.io/kubectl/pkg/describe/describe.go`
- `pkg/features/kube_features.go`, `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`

## Self-check questions

1. `kubectl get service web` shows a cluster IP, and `kubectl get endpointslices` shows one slice for it. Can you conclude that the Service works? What else do you check?
2. Two API servers handle two create requests at the same moment and pick the same cluster IP. What prevents a duplicate?
3. A pod is `Running`, its readiness probe fails, and it is not being deleted. Is its address in an EndpointSlice, and with which conditions? What changes if the Service has `publishNotReadyAddresses: true`?
4. The Service range is `10.96.0.0/20`. Which address would you choose for a Service that needs a fixed one, and why not `10.96.9.9`?
5. A Service has 2 slices with 70 and 80 endpoints. 25 new pods become ready in one sync. What does the controller write?
6. You set `trafficDistribution: PreferSameZone`, but traffic still crosses zones. The slices show hints on all ready endpoints except one. Explain.
7. What is the difference between `internalTrafficPolicy: Local` and `trafficDistribution: PreferSameNode` when the local pod dies?
8. An operator removes the selector from a Service to "switch it off". What really happens?

> [!success]- Answers
> 1. No. The slice can be the empty placeholder, its endpoints can have `ready: false`, or its `ports` list can be empty. Check conditions and ports in the slices.
> 2. Each allocation creates an IPAddress object whose name is the address. Names are unique, so the second create fails with "already exists", and that API server tries another address.
> 3. Yes, with `ready: false`, `serving: false`, `terminating: false`. With `publishNotReadyAddresses: true`, `ready` becomes true and `serving` stays false.
> 4. One from `10.96.0.1` to `10.96.1.0`, the lower band of 256 addresses, except `.1` and the DNS address. `10.96.9.9` is in the upper band, where a dynamic allocation can take it at any time.
> 5. One update. Both slices are unchanged so far. 80 + 25 = 105 does not fit, 70 + 25 = 95 fits. All 25 go into the slice with 70.
> 6. kube-proxy uses zone hints only if every ready endpoint has one. The endpoint without a hint probably runs on a node without a zone label. Until that is fixed, routing is cluster-wide.
> 7. With `Local`, clients on that node get no connection until a local pod is back. With `PreferSameNode`, their traffic goes to the same zone, or anywhere.
> 8. The controller stops updating the slices, but they stay. Traffic continues to the last known addresses, which slowly become wrong. To stop traffic, delete the slices or the Service.

**Next:** [[05 - kube-proxy and the Service Data Plane]]
