#kubernetes #networking #security

# Network Policies

> [!abstract] What you will learn
> - What a NetworkPolicy means precisely: isolation per pod and per direction, and a union of allow rules.
> - How to evaluate any connection by hand, including empty and missing selectors, `ipBlock`, named ports, port ranges and replies.
> - Who enforces a policy, at which point of the packet's path, and what that means for Services, node ports and DNS.
> - What the API leaves undefined: hostNetwork pods, rewritten addresses, ICMP and existing connections.
> - What NetworkPolicy cannot express, and the state of its cluster-wide companion: AdminNetworkPolicy and BaselineAdminNetworkPolicy were replaced by ClusterNetworkPolicy.
> - How Calico and Cilium enforce policy, where they differ, and what each adds.
> - How to introduce, test and debug policies without cutting off your own workloads.

## Summary

By default every pod may connect to every other pod, and to anything outside that the network can reach ([[01 - The Network Model and CNI]]). A **NetworkPolicy** restricts this. It is an object in a namespace that selects pods in that namespace and lists the connections they may accept (*ingress*) or open (*egress*).

Four rules carry almost everything in this file:

1. **A policy isolates the pods it selects, per direction.** A pod that no policy selects for ingress accepts everything. As soon as one policy selects it for ingress, only listed connections are accepted. Egress works the same way, independently.
2. **Policies only add permissions.** There is no deny rule and no order. The allowed set is the union of all rules of all policies that apply to the pod in that direction.
3. **Both ends must agree.** A connection between two pods needs permission from the egress side of the source and from the ingress side of the destination.
4. **Replies are free.** Rules are about who may *open* a connection. Return packets of an allowed connection are allowed.

The API server only stores the object. The network plugin enforces it. If your plugin does not support NetworkPolicy, the object exists, `kubectl` shows it, and nothing is filtered.

This file describes Kubernetes v1.38.0, where NetworkPolicy is `networking.k8s.io/v1` and stable. It uses the Network Policy API project at v0.3.1, Calico v3.33.1 and Cilium v1.20.6.

## The object

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: web-from-frontend
  namespace: shop
spec:
  podSelector:
    matchLabels:
      app: web
  policyTypes:
    - Ingress
  ingress:
    - from:
        - podSelector:
            matchLabels:
              app: frontend
      ports:
        - protocol: TCP
          port: 8080
```

Read it from the point of view of the selected pods: "pods with `app: web` in `shop` are isolated for ingress, and accept TCP connections to port 8080 from pods with `app: frontend` in `shop`".

| Field | Meaning |
|---|---|
| `spec.podSelector` | The pods the policy applies to, called its *subject*. Always in the policy's own namespace. |
| `spec.policyTypes` | The directions in which the subject becomes isolated: `Ingress`, `Egress` or both. |
| `spec.ingress[]` | Rules for incoming connections. Each has `from` (sources) and `ports`. |
| `spec.egress[]` | Rules for outgoing connections. Each has `to` (destinations) and `ports`. |
| `from[]`, `to[]` | *Peers*: a `podSelector`, a `namespaceSelector`, both together, or an `ipBlock`. |
| `ports[]` | `protocol` (`TCP`, `UDP` or `SCTP`, default `TCP`), `port` (number or name) and `endPort`. |

How the parts combine:

- Rules in `ingress` or `egress` are combined with OR.
- Within one rule, the peers must match **and** the ports must match.
- Entries of `from`, `to` and `ports` are combined with OR.
- Within one peer, `namespaceSelector` **and** `podSelector` must both match.

There is no `status`. A status subresource was added as an alpha feature in v1.24, so that plugins could report "I cannot parse this". It was withdrawn in 2023. The proposal had named the risk that plugin authors may not want to use the field (KEP-2943). As a result, **the Kubernetes API cannot tell you whether a policy is in force.** The documentation says this openly.

## The semantics, precisely

### Isolation and the union

For one pod and one direction, let *A* be the set of policies in the pod's namespace whose `podSelector` matches the pod and whose `policyTypes` contains the direction.

- If *A* is empty, the pod is *not isolated* in that direction. Everything is allowed.
- If *A* is not empty, the pod is *isolated*. A connection is allowed if at least one rule of at least one policy in *A* matches it.

```mermaid
flowchart TD
  C["New connection from S to D"] --> E{"Any policy selects S for Egress?"}
  E -- "no" --> I{"Any policy selects D for Ingress?"}
  E -- "yes" --> E2{"Does any egress rule match D and the port?"}
  E2 -- "no" --> X["Blocked"]
  E2 -- "yes" --> I
  I -- "no" --> OK["Allowed"]
  I -- "yes" --> N{"Is the source D's own node?"}
  N -- "yes" --> OK
  N -- "no" --> I2{"Does any ingress rule match S and the port?"}
  I2 -- "no" --> X
  I2 -- "yes" --> OK
```

If one end is not a pod, for example an external client, only the pod's side is evaluated.

**Why it is designed this way.** A union does not depend on order. Two teams can add policies to the same pods and neither can break what the other allowed. No priority field is needed, and two policies can never conflict. The price is that nobody can take a permission away with another policy. KEP-2091 describes the reasoning: the application's owner can "simply refrain from allowing the things they want to deny". It also says that this model does not fit cluster administrators, which is why a second API exists (see below).

**The first policy is the dangerous one.** Adding a policy to a pod that had none does two things at once: it allows what it lists and blocks everything else in that direction. Adding a second policy can only open more.

### Exceptions that no policy can close

| Traffic | Rule |
|---|---|
| From the pod's own node to the pod | Always allowed. The kubelet's probes depend on it. |
| From a pod to itself | A pod cannot block access to itself. |
| Traffic over the pod's loopback interface | Never leaves the pod, so no policy sees it. Containers of one pod always reach each other on `localhost`. |

The first exception covers the node on which the pod *runs*, not all nodes. A connection from another node needs a rule.

> [!warning] Do not count on free egress to the pod's own node
> The introduction of the Network Policies page says that traffic "to and from" the pod's node is always allowed. The detailed section on the same page, and the API reference, list the exception for ingress only. Calico and Cilium both apply egress rules to traffic from a pod to its own node. If your pods need a service on the node, such as a DNS cache, write an egress rule for it.

### Defaults: `policyTypes`

If `policyTypes` is missing or empty, the API server fills it in when the object is written (`SetDefaults_NetworkPolicy` in `pkg/apis/networking/v1/defaults.go`):

- `Ingress` is always set.
- `Egress` is added only if the policy has at least one egress rule.

| You write | `policyTypes` becomes | Effect on the subject |
|---|---|---|
| Only `ingress` rules | `[Ingress]` | Ingress isolated. Egress not affected. |
| Only `egress` rules | `[Ingress, Egress]` | **Both isolated. All ingress is blocked**, because there is no ingress rule. |
| Neither | `[Ingress]` | All ingress blocked. |
| `egress: []`, meaning "deny egress" | `[Ingress]` | **Egress stays open**, and all ingress is blocked. |

The second and fourth rows are common mistakes. **Rule of thumb:** always write `policyTypes`, and make it agree with the sections you wrote. The API server does not reject a policy whose `policyTypes` leaves out a direction for which you wrote rules. By the definition above, such rules have no meaning. To test this, read the policy back and compare the two.

### Empty versus missing

This is where most wrong policies come from. An empty list of *rules* means nothing is allowed. An empty list *inside a rule* means there is no restriction.

| Where | Missing, `null` or `[]` | Present but empty (`{}`) |
|---|---|---|
| `spec.podSelector` | All pods in the namespace | All pods in the namespace |
| `spec.ingress`, with type `Ingress` | No rule: **all ingress blocked** | `ingress: [{}]` is one rule without restrictions: **all ingress allowed** |
| `spec.egress`, with type `Egress` | No rule: **all egress blocked** | `egress: [{}]`: **all egress allowed** |
| `from`, `to` | **All peers**, inside and outside the cluster | `from: [{}]` is rejected with `must specify a peer` |
| `ports` | All ports and all protocols | `ports: [{}]` means **all TCP ports**, because `protocol` defaults to `TCP` |
| Peer `podSelector`, alone | (the peer needs another field) | All pods in the policy's namespace |
| Peer `namespaceSelector`, alone | (the peer needs another field) | All pods in **all** namespaces |
| Peer `namespaceSelector`, beside a `podSelector` | Pods in the policy's **own** namespace | Matching pods in **all** namespaces |

> [!warning] Two templates that open a policy by accident
> A template that renders an empty list of sources produces `from: []`. That is not "nobody". It means *everybody*, the internet included. The intention "no source" can only be written by leaving out the whole rule.
>
> A template that renders `namespaceSelector: {}` where it should have left the field out turns "this namespace" into "every namespace".

An `ipBlock` cannot be combined with another field in the same peer (`may not specify both ipBlock and another peer`).

### AND or OR: one dash

```yaml
# One peer: pods labelled app=prometheus AND in namespace monitoring
from:
  - namespaceSelector:
      matchLabels:
        kubernetes.io/metadata.name: monitoring
    podSelector:
      matchLabels:
        app: prometheus
---
# Two peers: ANY pod in monitoring, OR pods labelled app=prometheus in the policy's own namespace
from:
  - namespaceSelector:
      matchLabels:
        kubernetes.io/metadata.name: monitoring
  - podSelector:
      matchLabels:
        app: prometheus
```

Both are valid, so nothing warns you. The second form is wider in two ways, as the second worked example shows.

### Selecting namespaces

A peer cannot name a namespace. It selects namespaces by label. The control plane sets the label `kubernetes.io/metadata.name` on every namespace, with the name as its value, and it cannot be changed. Use it when you mean one particular namespace.

Every other namespace label is only as trustworthy as the people who may edit it. The RBAC good practices page warns that a user who may patch a Namespace can set labels that give access to services the administrator did not intend. The same is true for pod labels: whoever may create pods in an allowed namespace can give them the allowed label. A NetworkPolicy therefore trusts *everyone who can create pods in the selected namespaces*. See [[07 - Namespaces, Labels, Annotations and Selectors]].

### `ipBlock`

`ipBlock` matches addresses instead of labels. `cidr` is a range in CIDR (Classless Inter-Domain Routing) notation, and `except` removes parts of it.

- **It is meant for addresses outside the cluster.** The documentation says the ranges "should be cluster-external IPs, since Pod IPs are ephemeral and unpredictable".
- **It has no built-in exception for pods.** The API does not say that pod addresses are excluded, and the Kubernetes test suite checks that an `ipBlock` with a pod's address allows traffic to that pod. In plain API semantics, `0.0.0.0/0` therefore includes all pods. Cilium differs by default (see the comparison below).
- **`except` is not a deny.** It makes this one peer smaller. If another rule or policy allows an excepted address, the address is allowed.
- **IPv4 and IPv6 are separate.** `0.0.0.0/0` matches no IPv6 address. A dual-stack cluster needs `::/0` as a second peer.
- **Each `except` must be a strict part of `cidr`**, otherwise the API server answers ``must be a strict subset of `cidr` ``.

Since v1.36 new values are also validated strictly (feature gate `StrictIPCIDRValidation`, stable and locked on in v1.38). `10.0.0.5/8` is rejected with `must not have bits set beyond the prefix length`, and leading zeros are rejected too. Values that were stored before are accepted unchanged when you update the object, and the server returns a warning. Correct them when you see that warning: a plugin has to guess what an ambiguous value means.

To say "the internet, but not my cluster", subtract the internal ranges:

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-internet-https
  namespace: shop
spec:
  podSelector:
    matchLabels:
      app: web
  policyTypes:
    - Egress
  egress:
    - to:
        - ipBlock:
            cidr: 0.0.0.0/0
            except:
              - 10.0.0.0/8
              - 172.16.0.0/12
              - 192.168.0.0/16
              - 169.254.0.0/16
      ports:
        - protocol: TCP
          port: 443
```

The last exception keeps out the link-local range, in which clouds serve instance metadata ([[01 - The Kubernetes Threat Model and Attack Paths]]).

### Ports, names and ranges

`ports` always describes the **destination** port, in both directions. The source port cannot be matched.

**Named ports.** `port: http` refers to the `name` of an entry in a container's `ports` list on the *destination* pod. The number is looked up per pod, so two versions of an application may use different numbers for one name. Consequences:

- For ingress, the name is looked up in the policy's subject. For egress, it is looked up in the peer.
- If the destination pod does not declare the name, the rule does not match, and an isolated pod stays closed. The Kubernetes test suite calls it a "security hole" if a plugin allows all ports in this case.
- An address outside the cluster has no port names. A rule with an external `ipBlock` and a named port has nothing to match (derived from the field's definition, "named port on a pod").

**Ranges.** `endPort` (stable since v1.25) makes a range that includes both ends. It needs a numeric `port`, and must be equal or greater. The API server enforces this with three messages: ``must be greater than or equal to `port` ``, ``may not be specified when `port` is non-numeric`` and ``may not be specified when `port` is not specified``.

> [!warning] A plugin without `endPort` support narrows the range silently
> The documentation says that such a plugin applies the policy only to the single `port`. You get no error.

**Protocols.** A rule without `protocol` means TCP. DNS needs both UDP and TCP, so it needs two entries. NetworkPolicy is defined for TCP, UDP and, if the plugin supports it, SCTP (Stream Control Transmission Protocol). For everything else, including ICMP (the protocol behind `ping` and path error messages), the behaviour is *undefined*. A "deny all" policy is not guaranteed to stop `ping`, and an allow rule is not guaranteed to permit it. Do not use `ping` to test a policy.

### Replies

The specification says that reply traffic of an allowed connection is implicitly allowed. In practice the plugin keeps a table of connections, called *connection tracking* or conntrack ([[15 - NAT, Firewalls and Middleboxes]]), and accepts packets that belong to an entry.

- `web` needs no egress rule to answer `frontend`.
- The permission to reply is not a permission to connect. If `web` opens a *new* connection to `frontend`, it is evaluated as a new connection.
- UDP has no connections of its own. The plugin treats packets with the same addresses and ports as one flow while the table entry lives. A reply that comes after the entry has expired looks like a new flow and can be dropped (derived from how connection tracking works).

### Changes and time

- **A policy is not effective at once.** The plugin handles it "eventually", and the API does not say when.
- **After the plugin has handled a policy, new pods are isolated before they start.** This includes init containers and sidecars. The *allow* rules may arrive later. In the worst case a new pod has no network at all for a moment. Clients should retry, or an init container can wait for a destination.
- **Each node learns separately.** The same new pod may reach a server on one node immediately and a server on another node a few seconds later, because the second node does not know the pod's address yet.
- **Existing connections are implementation-defined.** After a change, a connection that is no longer allowed may be cut or may continue.

> [!warning] A new policy may not end an existing connection
> If you add a policy to contain a compromised pod, connections that are already open can survive in some plugins. Replace the pod, or end the connections, in addition to writing the policy.

## Default policies

These are the building blocks. The empty `podSelector` selects every pod in the namespace, including pods created later.

| Goal | `policyTypes` | Rules |
|---|---|---|
| Deny all ingress | `[Ingress]` | none |
| Deny all egress | `[Egress]` | none |
| Deny both | `[Ingress, Egress]` | none |
| Allow all ingress | `[Ingress]` | `ingress: [{}]` |
| Allow all egress | `[Egress]` | `egress: [{}]` |

An "allow all" policy beats everything, because policies are additive. While it exists, no other policy can block that direction for those pods. When you search for the reason why a restriction has no effect, look for one of these first.

The default-deny policy is a normal object. Whoever may write NetworkPolicies in the namespace can delete it or add an allow-all policy beside it. The built-in roles `edit` and `admin` include that permission (`plugin/pkg/auth/authorizer/rbac/bootstrappolicy/policy.go`). NetworkPolicy is therefore a tool *for* the namespace's owner. It does not control the owner.

## Who enforces it, and where

### From object to packet filter

1. The API server validates and stores the NetworkPolicy. No controller in the control plane acts on it.
2. The plugin's agent on each node watches NetworkPolicies, Pods and Namespaces.
3. The agent finds the local pods that a policy selects, and resolves the peers. Selectors become sets of addresses, or numeric identities.
4. It programs the kernel: iptables or nftables rules, or eBPF programs, on the path between the pod's interface and the rest of the node ([[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]]).
5. When a peer pod starts, stops or changes labels, the agent updates the set, on every node with a pod that refers to it.

Egress is enforced on the node of the source pod, ingress on the node of the destination pod. `kube-proxy` takes no part in this. It only translates Service addresses ([[05 - kube-proxy and the Service Data Plane]]).

Because the filter sits outside the pod's network namespace, a process in the pod cannot remove it. A process with sufficient rights on the *node* can. Policy enforcement is only as strong as the node.

NetworkPolicy enforcement is not part of the certified conformance test list (`test/conformance/testdata/conformance.yaml` in v1.38.0 contains no NetworkPolicy test). "Conformant cluster" does not mean "enforces policies".

### Services: write rules for pods, not for the Service

A client connects to the Service `web` on port 80, and the cluster translates this to a pod on port 8080. Which address and port does the policy see?

The documentation leaves the order of rewriting and policy open. The common data paths translate first:

- With `kube-proxy`, the destination is rewritten before routing, and filter rules run after it. The filter sees the pod's address and port.
- Cilium's documentation says that layer 4 policies "apply to ports after service port mapping has been applied".

So an egress rule for `web` must allow **8080, the container's port**, and not 80, the Service's port. And it must select the *pods*, because NetworkPolicy has no way to name a Service. An `ipBlock` with the cluster IP matches nothing in these data paths.

The same trap waits at the API server. Pods reach it through the Service `kubernetes` on port 443, but the endpoints are addresses of the control plane, often on port 6443. Under a default-deny egress policy, a controller pod needs an `ipBlock` rule with the *endpoint* addresses and port. Read them from the EndpointSlice of the Service `kubernetes` in the namespace `default`. With Cilium's defaults, an `ipBlock` does not match node addresses, so for an API server on cluster nodes its documentation points to the `kube-apiserver` entity in a `CiliumNetworkPolicy`, or to a changed `policyCIDRMatchMode`.

### Traffic from outside: node ports and load balancers

Here the *source* address is the problem. With `externalTrafficPolicy: Cluster`, the node that receives the packet hides the client's address behind its own, so that the reply comes back through it ([[04 - Services and EndpointSlices]]).

| Path | Source seen on the pod's side | What an `ipBlock` for the client matches |
|---|---|---|
| `externalTrafficPolicy: Local` | The client | Yes |
| `Cluster`, pod on another node | The receiving node's address (with an overlay, the address of its tunnel device) | No |
| `Cluster`, pod on the receiving node | Depends on whether the filter runs before the masquerade | Depends on the plugin |
| Through an ingress controller or gateway | The proxy's pod or node | No. Select the proxy instead. |
| Load balancer that sends to pods directly | The client, or the load balancer, depending on its settings | Depends |

The documentation says plainly that this is not defined and varies by plugin, cloud and Service implementation. Two conclusions follow:

- To filter by client address, use `externalTrafficPolicy: Local`, or filter before the cluster, at the load balancer or in the proxy ([[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]]).
- If you allow the *nodes'* addresses so that `Cluster` traffic works, you allow everyone who can reach the node port.

NetworkPolicy also cannot protect the node port itself. It applies to pods, and never to the node's own address.

### hostNetwork pods

A pod with `hostNetwork: true` has the address of its node. The documentation calls the behaviour of NetworkPolicy for such pods undefined, and limits it to two possibilities:

1. The plugin can tell the traffic of each hostNetwork pod apart, and applies policies as for other pods.
2. The plugin cannot, and ignores hostNetwork pods in every `podSelector` and `namespaceSelector`. Their traffic counts as traffic of the node. This is the most common implementation.

Under the second model:

| Situation | Result |
|---|---|
| A policy *selects* a hostNetwork pod | No effect. The pod stays open. |
| A rule allows `podSelector: app=agent`, and `agent` uses the host network | The rule does not match the agent. |
| The agent runs on the same node as the destination pod | Allowed anyway, as traffic from the pod's own node. |
| The agent runs on another node | Blocked, unless an `ipBlock` allows that node's address. |

The third and fourth rows together produce a confusing symptom: a monitoring agent reaches the pods on its own node and no others. A default-deny policy also gives no protection *from* hostNetwork pods on the same node. This is one more reason to restrict who may create them ([[06 - Pod Security - Security Contexts and Pod Security Standards]]).

Pods with `podNetwork: Isolated` (feature gate `NetworkIsolatedPods`, alpha in v1.38 and off by default) have no pod network and no pod address. NetworkPolicy does not apply to them (KEP-6313).

### DNS

Default-deny egress blocks DNS, and then almost everything fails with name errors instead of connection errors. The documentation has a caution about it. Every egress policy set needs a rule like `allow-dns` in the worked example. Points to check:

- **UDP and TCP.** Large answers are repeated over TCP ([[07 - Cluster DNS and Service Discovery]]).
- **The pod's port, not the Service's.** For cluster DNS both are normally 53. If your DNS pods listen on another port, the rule must use that one.
- **NodeLocal DNSCache.** The cache runs on the host network of the pod's own node. A selector on the CoreDNS pods may not match it. Add an `ipBlock` for the address the pods use, by convention `169.254.20.10/32`. With Cilium check first whether `ipBlock` can match an address of the node.
- **DNS is also a way out.** A pod that may query cluster DNS can usually send data to the outside world inside queries. NetworkPolicy cannot look into them. Cilium's DNS rules can.

## What NetworkPolicy cannot express

| Missing | What to use instead |
|---|---|
| An explicit deny, or priorities | ClusterNetworkPolicy, or the plugin's own policies |
| Rules for the whole cluster, or a default for new namespaces | ClusterNetworkPolicy, the plugin's own policies, or a policy engine that creates a NetworkPolicy in each namespace ([[10 - Policy Engines - Kyverno and Gatekeeper]]) |
| A Service or node by name | Select the pods by label; use `ipBlock` for nodes |
| DNS names such as `api.example.com` | The plugin's own policies, or an egress proxy |
| HTTP methods and paths, TLS | [[11 - Service Mesh]], an ingress or gateway, or Cilium's layer 7 rules |
| Encryption | WireGuard or IPsec in the plugin, or a mesh |
| Logs of blocked connections | The plugin's flow logs |
| Blocking loopback, or the pod's own node | Not possible |

The first two rows are deliberate. The API was made for application owners. The next section is about the API for administrators.

## Cluster-wide policy: from AdminNetworkPolicy to ClusterNetworkPolicy

### What exists, and in which version

This API is **not part of Kubernetes itself**. It is a set of CustomResourceDefinitions (CRDs, objects that add new types to the API) from the SIG Network project `kubernetes-sigs/network-policy-api`, in the group `policy.networking.k8s.io`. You or your plugin's installer must install it, and the plugin must implement it. KEP-2091 planned a built-in type with a feature gate `AdminNetworkPolicy`, but v1.38.0 contains no such gate.

| Release | Date | Kinds in the release | API version |
|---|---|---|---|
| v0.1.0 to v0.1.8 | 2023-05 to 2025-12 | `AdminNetworkPolicy`, `BaselineAdminNetworkPolicy` | `v1alpha1` |
| v0.2.0, v0.2.1 | 2026-04, 2026-10 | `ClusterNetworkPolicy` | `v1alpha2` |
| v0.3.0 | 2026-11 | `ClusterNetworkPolicy` | `v1beta1` (stored) and `v1alpha2`, with identical schemas |
| v0.3.1 | 2026-11-19 | The same, without the short name `cnp` | The same |

So in December 2026:

- **`AdminNetworkPolicy` and `BaselineAdminNetworkPolicy` are superseded.** They never left alpha. Their CRDs are not in any release since v0.2.0. The project keeps the branch `release-0.1` for them. v0.1.7 is the last one published as a release; the tag v0.1.8 changes only the conformance tests.
- **`ClusterNetworkPolicy` is the current API, and it is beta.** Its field `tier` replaces the two kinds: `Admin` for the first, `Baseline` for the second. The action `Allow` was renamed to `Accept`, and `ports` became `protocols`.
- **Support varies.** Both Calico 3.33 and Cilium 1.20 read the `v1alpha2` version, which v0.3.1 still serves.

| Implementation | State |
|---|---|
| Calico | Enforces ClusterNetworkPolicy since v3.32. From the same version AdminNetworkPolicy and BaselineAdminNetworkPolicy are ignored, without any error. |
| Cilium | Since v1.20, **off by default**: `k8sClusterNetworkPolicy.enabled=true`. You install the CRD yourself. For full conformance, set `policyCIDRMatchMode` to match pods and nodes. |
| `kube-network-policies` (Kubernetes SIGs) | Implements it. It is the only project with a conformance report for a ClusterNetworkPolicy release (v0.2.0) in the repository at v0.3.1. |
| OVN-Kubernetes, Antrea | Listed by the project only for the old `v1alpha1` kinds. Check their own documentation. |

> [!warning] An old AdminNetworkPolicy can stop working without a message
> After an upgrade to Calico 3.32 or later the objects stay in the cluster, `kubectl` still shows them, and nothing enforces them. Replace them *before* the upgrade. For any other plugin, find out which of the two APIs your version reads.

### How it is evaluated

ClusterNetworkPolicy works differently from NetworkPolicy. Do not carry the intuition over.

| | NetworkPolicy | ClusterNetworkPolicy |
|---|---|---|
| Scope | One namespace | The cluster. `subject` selects namespaces, or pods in namespaces. |
| Selecting a pod | Isolates it | **Has no effect by itself.** Only matching rules act. |
| Actions | Allow | `Accept`, `Deny`, `Pass` |
| Order | None | `priority` 0 to 1000, lowest first, then rule order within a policy |
| Peers | Pods, namespaces, CIDRs | Pods and namespaces. For egress also `networks` (CIDRs). |
| hostNetwork pods | Undefined | Never selected, neither as subject nor as `pods` or `namespaces` peer |

For each direction the tiers are evaluated in a fixed order:

```mermaid
flowchart TD
  A["Admin tier: first matching rule by priority"] -- "Accept" --> OK["Allowed"]
  A -- "Deny" --> X["Dropped"]
  A -- "Pass, or no match" --> N{"Does a NetworkPolicy select the pod in this direction?"}
  N -- "yes" --> N2["NetworkPolicy decides, finally"]
  N -- "no" --> B["Baseline tier: first matching rule by priority"]
  B -- "Accept" --> OK
  B -- "Deny" --> X
  B -- "Pass, or no match" --> OK
```

- **Admin** holds what namespace owners must not change. `Accept` here cannot be blocked by a NetworkPolicy, and `Deny` cannot be opened by one.
- **`Pass`** leaves the tier, and gives the decision to the next one. Use it to make an exception from a later `Deny`.
- **Baseline** is the default for pods that have *no* NetworkPolicy in that direction. As soon as a NetworkPolicy selects the pod, Baseline is not read.
- **Both ends still count.** An `Accept` for egress does not skip the ingress rules at the destination.
- **Same tier, same priority, both match:** the result is undefined. Give each policy its own priority.

Three limits matter. Ingress peers can only be pods and namespaces, so an ingress rule cannot match external clients or nodes. A policy has at most 25 rules per direction, with at most 25 peers each. And `networks` *does* include pods: the API text warns that a rule for `0.0.0.0/0` also accepts or denies all IPv4 traffic between pods.

The CRD has two channels. The experimental one adds the egress peers `nodes` and `domainNames`, and `destinationNamedPort`. The standard one does not have them.

```yaml
apiVersion: policy.networking.k8s.io/v1alpha2
kind: ClusterNetworkPolicy
metadata:
  name: essentials
spec:
  tier: Admin
  priority: 10
  subject:
    namespaces: {}
  egress:
    - name: allow-dns
      action: Accept
      to:
        - pods:
            namespaceSelector:
              matchLabels:
                kubernetes.io/metadata.name: kube-system
            podSelector:
              matchLabels:
                k8s-app: kube-dns
      protocols:
        - udp:
            destinationPort:
              number: 53
        - tcp:
            destinationPort:
              number: 53
    - name: block-instance-metadata
      action: Deny
      to:
        - networks:
            - 169.254.169.254/32
---
apiVersion: policy.networking.k8s.io/v1alpha2
kind: ClusterNetworkPolicy
metadata:
  name: default-deny-between-pods
spec:
  tier: Baseline
  priority: 100
  subject:
    namespaces:
      matchExpressions:
        - key: kubernetes.io/metadata.name
          operator: NotIn
          values:
            - kube-system
  ingress:
    - name: deny-from-pods
      action: Deny
      from:
        - namespaces: {}
```

The example uses `v1alpha2`, because that is what both plugins read today. With the CRD of v0.3.x you can write `v1beta1` with the same content.

> [!tip] One owner for the CRD
> Calico's manifests for v3.33.1 contain this CRD at v0.2.0. If you install v0.3.x yourself, decide which of the two sources manages it, or each upgrade will fight the other.

## How Calico and Cilium differ

[[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]] describes both architectures. This section covers only what changes the meaning of a policy. Rows without a named document are derived from the source at the stated tags.

| Question | Calico v3.33.1 | Cilium v1.20.6 |
|---|---|---|
| What a peer becomes | A set of addresses | A numeric identity for each set of labels |
| Does `ipBlock` match pods and nodes? | Yes. It compares addresses. | **No, by default** (documented). `policyCIDRMatchMode` changes it, for `pods`, `nodes` or both. |
| hostNetwork pods | Not selectable. Their traffic is node traffic. | Not selectable. They have the identity `host` (own node) or `remote-node`. |
| Traffic from the pod's own node | Not filtered | Allowed by an added rule for `host` |
| Egress to the pod's own node | Filtered by egress policy | Filtered by egress policy |
| Policy change and open connections | An existing connection continues: connection tracking is checked before policy | Packets in the opening direction are checked again, so the connection stops. Replies are not checked. |
| Blocked packet | Dropped silently, by default | Dropped silently, by default |

"Dropped silently" means that a client sees a *timeout*, not `connection refused`. A refusal usually means that the packet arrived and nothing listened on the port.

> [!warning] An `ipBlock` policy can change meaning when you change plugins
> `ipBlock: 0.0.0.0/0` in an egress rule allows pods, nodes and the internet with Calico. With Cilium's defaults it allows only destinations outside the cluster. The reverse case is worse: a policy that seems tight under Cilium becomes wide open to pods elsewhere. Write pod peers with selectors, and subtract internal ranges with `except`.

### What each adds

| Need | Calico | Cilium |
|---|---|---|
| Cluster-wide policy | `GlobalNetworkPolicy` | `CiliumClusterwideNetworkPolicy` |
| Explicit deny | `action: Deny`, with `order` and tiers | `ingressDeny`, `egressDeny`: deny always wins over allow |
| Protect nodes | `HostEndpoint` with policies, also before address translation for node ports | Policies with a `nodeSelector` (host firewall) |
| Select by service account | Yes | Yes |
| HTTP rules | Through Istio integration | Yes, with Envoy |
| DNS names in egress rules | Not in the open source resources read for this file | `toFQDNs` |
| ICMP rules | Yes | Yes |
| Trial without enforcement | Staged policies | Policy audit mode, which switches off **all** enforcement for the node or endpoint |

These policies are combined with NetworkPolicy, not separate from it:

- Calico places each NetworkPolicy in its `default` tier with `order` 1000. A Calico policy with a lower order in that tier, or in an earlier tier, is read first and can deny what your NetworkPolicy allows.
- A Cilium deny rule beats an allow rule in a NetworkPolicy or in another Cilium policy. If ClusterNetworkPolicy is enabled, its Admin tier is read before all of them, and its Baseline tier after them.
- A Cilium allow rule *adds* to the NetworkPolicies of the same pod.

Reading only `networkpolicies.networking.k8s.io` is therefore not enough to know what a pod may do.

**Rule of thumb:** use NetworkPolicy for everything it can express, and a plugin's own kinds only for the rest. Selector-based standard policies keep their meaning when you change the plugin; `ipBlock` is the exception shown above. To test how far you depend on one, count the objects of each kind.

## Worked examples

### 1. A complete policy set, evaluated

> [!info] Illustrative evaluation
> Built from the semantics in the documentation. The results were checked with a small model of the rules in this file, not on a cluster. They assume that Services are translated before policy.

The namespace `shop` has three workloads. Prometheus runs in `monitoring`.

| Pod | Address | Node | Declared ports |
|---|---|---|---|
| `frontend` | `10.244.1.20` | `node-1` (`192.0.2.11`) | |
| `web` (first) | `10.244.1.5` | `node-1` | `http` 8080, `metrics` 9090 |
| `web` (second) | `10.244.2.7` | `node-2` (`192.0.2.12`) | `http` 8080, `metrics` 9090 |
| `db` | `10.244.3.12` | `node-3` (`192.0.2.13`) | `postgres` 5432 |
| `prometheus`, in `monitoring` | `10.244.3.30` | `node-3` | |

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: default-deny
  namespace: shop
spec:
  podSelector: {}
  policyTypes:
    - Ingress
    - Egress
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-dns
  namespace: shop
spec:
  podSelector: {}
  policyTypes:
    - Egress
  egress:
    - to:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: kube-system
          podSelector:
            matchLabels:
              k8s-app: kube-dns
      ports:
        - protocol: UDP
          port: 53
        - protocol: TCP
          port: 53
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: frontend
  namespace: shop
spec:
  podSelector:
    matchLabels:
      app: frontend
  policyTypes:
    - Egress
  egress:
    - to:
        - podSelector:
            matchLabels:
              app: web
      ports:
        - port: http
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: web
  namespace: shop
spec:
  podSelector:
    matchLabels:
      app: web
  policyTypes:
    - Ingress
    - Egress
  ingress:
    - from:
        - podSelector:
            matchLabels:
              app: frontend
      ports:
        - port: http
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: monitoring
          podSelector:
            matchLabels:
              app: prometheus
      ports:
        - port: metrics
  egress:
    - to:
        - podSelector:
            matchLabels:
              app: db
      ports:
        - port: 5432
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: db
  namespace: shop
spec:
  podSelector:
    matchLabels:
      app: db
  policyTypes:
    - Ingress
  ingress:
    - from:
        - podSelector:
            matchLabels:
              app: web
      ports:
        - port: 5432
```

"Open" means that no policy selects that end in that direction. `web` is the second pod unless stated otherwise.

| # | Connection | Egress side | Ingress side | Result |
|---|---|---|---|---|
| 1 | `frontend` to Service `web` port 80, translated to `10.244.2.7:8080` | Allowed by `frontend` | Allowed by `web` | Allowed |
| 2 | `frontend` to `web`, port 9090 | No rule | No rule | Blocked |
| 3 | `frontend` to DNS, UDP 53 | Allowed by `allow-dns` | Open | Allowed |
| 4 | `web` to `db`, port 5432 | Allowed by `web` | Allowed by `db` | Allowed |
| 5 | `web` answers connection 1 | Reply | Reply | Allowed |
| 6 | `web` opens a new connection to `frontend` | No rule | No rule | Blocked |
| 7 | `web` to the first `web` pod, port 8080 | No rule | No rule | Blocked |
| 8 | `prometheus` to `web`, port 9090 | Open | Allowed by `web` | Allowed |
| 9 | `prometheus` to `web`, port 8080 | Open | No rule | Blocked |
| 10 | A pod with `app: frontend` in `dev` to `web`, port 8080 | Open | No rule: the peer means `shop` only | Blocked |
| 11 | kubelet on `node-2` probes `web`, port 8080 | Not a pod | The pod's own node | Allowed |
| 12 | A process on `node-1` to `web` on `node-2`, port 8080 | Not a pod | No rule | Blocked |
| 13 | `frontend` to `203.0.113.50`, port 443 | No rule | Not a pod | Blocked |

Row 7 deserves a thought. Replicas of one application are strangers to each other. If they form a cluster, for example for a cache or a database, they need a rule in both directions.

If you removed the policy `frontend`, row 1 would fail although `web` still allows it. The pod would still be isolated for egress by `default-deny`.

### 2. One dash, evaluated

> [!info] Illustrative evaluation
> Same method. The policy is in `shop` and selects `web`. Only the `from` list changes.

| `from` | `prometheus` in `monitoring` | Another pod in `monitoring` | Pod with `app: prometheus` in `shop` | Pod with `app: prometheus` in `dev` | External address |
|---|---|---|---|---|---|
| One peer: `monitoring` and `app: prometheus` | Yes | No | No | No | No |
| Two peers: `monitoring`; `app: prometheus` | Yes | **Yes** | **Yes** | No | No |
| `podSelector: app=prometheus` alone | No | No | Yes | No | No |
| `namespaceSelector: {}` with `podSelector: app=prometheus` | Yes | No | Yes | Yes | No |
| `namespaceSelector: {}` alone | Yes | Yes | Yes | Yes | No |
| `podSelector: {}` alone | No | No | Yes | No | No |
| `from: []` | Yes | Yes | Yes | Yes | **Yes** |

### 3. `except` is not a deny

> [!info] Illustrative evaluation
> Plain API semantics, in which `ipBlock` also compares pod addresses.

Two egress policies select `web`. Policy A allows `10.0.0.0/8` except `10.20.0.0/16`. Policy B allows `10.20.5.0/24`.

| Destination | A | B | Result |
|---|---|---|---|
| `10.30.1.1` | In `cidr`, not in `except`: match | No | Allowed |
| `10.20.1.1` | In `except`: no match | No | Blocked |
| `10.20.5.9` | In `except`: no match | Match | **Allowed** |
| `10.244.3.12`, the pod `db` | Match | No | Allowed. With Cilium's defaults: blocked. |

To guarantee that nobody reaches `10.20.0.0/16`, you need a real deny: an Admin tier ClusterNetworkPolicy, or a plugin's own policy.

### 4. A port range

> [!info] Illustrative evaluation

The rule is `protocol: TCP`, `port: 32000`, `endPort: 32768`. It covers 32768 - 32000 + 1 = 769 ports.

| Connection | Result |
|---|---|
| TCP 32000 and TCP 32768 | Match. Both ends are included. |
| TCP 32769 | No match |
| UDP 32100 | No match. The protocol differs. |
| TCP 32100, with a plugin that does not support `endPort` | No match. Only 32000 is allowed. |

### 5. A node port and one `ipBlock`

> [!info] Illustrative trace
> Built from the `kube-proxy` rules in [[05 - kube-proxy and the Service Data Plane]] and the order of hooks in Linux. It assumes a plugin that filters in the iptables `FORWARD` chain.

A policy on `web` allows port 8080 from `203.0.113.0/24`. The client `203.0.113.50` connects to node port 30080 on `node-1`. The Service has `externalTrafficPolicy: Cluster`.

1. `node-1` receives the packet. In `PREROUTING`, `kube-proxy`'s rules choose a pod and rewrite the destination.
2. **If the pod is `10.244.1.5` on `node-1`:** the packet passes `FORWARD` with the source `203.0.113.50`. The policy matches, and the connection is allowed. The source is masqueraded later, in `POSTROUTING`.
3. **If the pod is `10.244.2.7` on `node-2`:** `node-1` masquerades the source and forwards the packet. `node-2` sees the source `192.0.2.11` (or a tunnel address of `node-1`). This is not in the range, and it is not the pod's *own* node. The packet is dropped.

With one pod on each node, about half of the connections time out, and which half looks random. With `externalTrafficPolicy: Local`, only the local pod is used and the client's address survives, so the policy means what it says.

### 6. Three tiers

> [!info] Illustrative evaluation
> The two ClusterNetworkPolicies `essentials` and `default-deny-between-pods` from above, together with the NetworkPolicies of the first example. The namespace `dev` has no NetworkPolicy.

| Connection | Egress | Ingress | Result |
|---|---|---|---|
| `frontend` to `web`, 8080 | Admin: no match. NetworkPolicy `frontend`: allowed. | Admin: none. NetworkPolicy `web`: allowed. Baseline is not read. | Allowed |
| Pod in `dev` to another pod in `dev` | No tier matches: default allow | Admin: none. No NetworkPolicy. Baseline: `Deny`. | Blocked |
| Pod in `dev` to DNS, UDP 53 | Admin: `Accept` | `kube-system` is not a subject of the Baseline policy: default allow | Allowed |
| Any pod to `169.254.169.254`, port 80, although its NetworkPolicy has `egress: [{}]` | Admin: `Deny` | Not a pod | Blocked |
| An external client to a pod in `dev` | Not a pod | Baseline rule matches only pods: no match, default allow | **Allowed** |

The second row shows the point of Baseline: new namespaces start closed between pods. The owner of `dev` opens them with an ordinary NetworkPolicy. The last row shows its limit: ingress from outside cannot be matched.

## Good practice

- **Documented: check that something enforces your policies.** The security checklist asks for a CNI plugin with policy support. Prove it with a test connection that must fail.
- **Documented: default-deny in every namespace**, for ingress and egress, selecting all pods. The security checklist asks for it. Ship the DNS rule with it.
- **Rule of thumb: start with ingress, then add egress.** Ingress rules follow from "who are my clients?", which the owner knows. Egress has hidden needs: DNS, the API server, telemetry, cloud APIs. Test egress in one namespace first and collect the drops for a full business cycle.
- **Rule of thumb: put allow rules in place before the default-deny.** An allow policy already isolates the pods that it selects, so write its rules completely before you apply it. To test, compare the observed flows with the rules.
- **Documented: do not use `namespaceSelector: {}`** to allow traffic between namespaces in a multi-tenant cluster (Multi-tenancy page). Name the namespaces.
- **Rule of thumb: match one namespace with `kubernetes.io/metadata.name`.** Use your own labels for groups of namespaces, and restrict who may patch Namespace objects.
- **Rule of thumb: write `policyTypes` explicitly and use named ports for your own pods.** Names survive a change of the port number. Test that each name exists in the pod template.
- **Rule of thumb: allow both ends in one change.** Keep the client's egress rule and the server's ingress rule in one repository, or agree on a label such as `web-client: "true"` that carries the permission on both sides.
- **Rule of thumb: protect the policies themselves.** If owners must not weaken a rule, it does not belong in a NetworkPolicy. Use the Admin tier or an admission policy.
- **Documented: avoid changes that affect open connections**, because the result is up to the plugin.
- **Rule of thumb: combine layers.** NetworkPolicy limits who can connect. It does not authenticate the client. Keep authentication and TLS in the application or the mesh.

### Testing policies

| Method | What it tells you | Limits |
|---|---|---|
| `kubectl describe networkpolicy` | How the API reads your YAML | Not whether it is enforced. See the note on `<none>` below. |
| Real connections from pods with the right labels, both allowed and forbidden | The truth, for this path at this time | You must test through the Service *and* across nodes. |
| Policy Assistant, a command-line tool from the Network Policy API repository | Static analysis: simulates the policies for a given connection, without a cluster | First release only (v0.0.1). Its README covers NetworkPolicy and the old AdminNetworkPolicy kinds, not ClusterNetworkPolicy. |
| Calico staged policies | What a policy *would* do to real traffic | Calico only |
| Cilium policy audit mode | What would be dropped | Disables enforcement while active. Not recommended for production. |
| The `Netpol` tests in the Kubernetes end-to-end suite | Whether a plugin implements the semantics | For evaluating a plugin, not your policies |

A useful test set has one connection for each rule, and at least as many that must fail: the wrong namespace, the wrong port, the wrong label, a node other than the pod's own, an external address. Tests that check only allowed connections also pass when nothing is enforced.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| A policy has no effect at all | The plugin does not support NetworkPolicy | Use one that does, or add an enforcing component |
| A restriction has no effect on some pods | Another policy allows the traffic, or the labels do not match | List all policies that select the pod. Look for `ingress: [{}]`, `from: []`. |
| A new egress policy also blocks ingress | `policyTypes` was left out and defaulted to both | Set `policyTypes: [Egress]` |
| "Deny egress" does nothing | An empty `egress` without `policyTypes: [Egress]` | Set it |
| Names do not resolve after default-deny | DNS egress is missing, or only UDP is allowed, or a node-local cache is used | Allow UDP and TCP 53 to the resolver that is really used |
| Allowed by both policies, still a timeout | The rule names the Service port, not the pod port | Use the container's port, or its name |
| A named port never matches | The destination pod does not declare the name | Add `ports[].name` to the pod template |
| An operator or controller pod cannot reach the API server | Egress to the endpoints of the `kubernetes` Service is blocked | Allow the endpoint addresses and port |
| Creating objects fails with webhook timeouts | Ingress to the webhook pod from the API server's address is blocked | Allow the control plane's addresses on the webhook's port |
| Works for some replicas or nodes and not for others | Source is a node address, or a hostNetwork client on another node | Compare same-node and cross-node connections. Allow the node ranges, or change the path. |
| An `ipBlock` for clients does not match | The source address was rewritten | `externalTrafficPolicy: Local`, or filter earlier |
| An `ipBlock` with pod or node addresses does not match | Cilium's default | Use selectors, a Cilium entity, or `policyCIDRMatchMode` |
| The first connections of a new pod fail | The allow rules or the pod's address have not arrived everywhere | Retry, or wait in an init container |
| AdminNetworkPolicy is ignored | The plugin moved to ClusterNetworkPolicy | Convert the policies |
| A blocked client keeps its connection | The plugin does not re-evaluate open connections | Restart one side |

## Debugging

### A method

```mermaid
flowchart TD
  A["Connection fails"] --> B{"Refused or timeout?"}
  B -- "refused" --> B1["Packet arrived: look at the application and port"]
  B -- "timeout" --> C{"Does it work by pod address and port?"}
  C -- "yes, only the Service or name fails" --> C1["DNS or Service problem"]
  C -- "no" --> D["List policies selecting the source for Egress"]
  D --> E["List policies selecting the destination for Ingress"]
  E --> F{"Does one rule on each side match?"}
  F -- "no" --> F1["Missing rule found"]
  F -- "yes" --> G["Look at the plugin: drops, own policy kinds, stale state"]
```

1. **Write down the real connection**: source pod, namespace, node; destination *pod* address, port and protocol after Service translation. Most errors become visible here.
2. **List the labels** of both pods and both namespaces: `kubectl get pod <name> --show-labels`, `kubectl get namespace <name> --show-labels`.
3. **List every policy in both namespaces**: `kubectl get networkpolicy -n shop`. The output shows the pod selector of each. Then evaluate both sides with the flow chart above.
4. **List the other kinds** that can decide: ClusterNetworkPolicy, and the plugin's own. Use full resource names, because short ones can be ambiguous.
5. **Ask the plugin for drops.** With Cilium, `hubble observe --verdict DROPPED` shows dropped flows, and `Policy denied` is the reason. With Calico, use flow logs or a rule with `action: Log`.
6. **Compare paths**: same node and other node, pod address and Service address. A difference between them points to the source address or to stale state on one node.

[[05 - Troubleshooting Cluster Networking]] continues where policy is ruled out.

> [!warning] `<none>` in `kubectl describe` can mean "all"
> For an empty selector, `kubectl describe networkpolicy` prints `<none>`. This is how the common formatting function prints any empty selector. A rule with `namespaceSelector: {}` appears as below, and it allows **every namespace**. The same command prints clear text for empty `from` lists: `From: <any> (traffic not restricted by source)`.
>
> ```text
>     From:
>       NamespaceSelector: <none>
> ```

The snippet is derived from `printNetworkPolicySpecIngressFrom` in the `kubectl` source, not captured.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Egress to the pod's own node | Network Policies page, introduction: traffic "to and from" the node is always allowed. The section on isolation on the same page mentions the exception only for ingress. | The API comments list the exception only for ingress (`staging/src/k8s.io/api/networking/v1/types.go`). Calico and Cilium filter this egress traffic. | Write an egress rule for services on the node, for example a DNS cache |
| Reading a policy with `kubectl describe` | Network Policies page: when in doubt, use `kubectl describe` to see how Kubernetes interpreted the policy | An empty selector is printed as `<none>` (`FormatLabelSelector` in `apimachinery/pkg/apis/meta/v1/helpers.go`) | `NamespaceSelector: <none>` means all namespaces. Check with `-o yaml`. |
| Maturity of egress and `policyTypes` | API reference: "This field is beta-level in 1.8" | The same old comment is in the types. The fields are part of the stable `v1` API. | Ignore the remark |
| AdminNetworkPolicy in Kubernetes | KEP-2091 lists a feature gate `AdminNetworkPolicy` in the API server | No such gate and no such built-in type | Install the CRD from the Network Policy API project |

## Checklist

- [ ] A test proves that the plugin enforces policy: a forbidden connection fails.
- [ ] Every namespace has a default-deny policy for both directions, or a recorded reason not to.
- [ ] DNS is allowed on UDP and TCP, for the resolver that the pods really use.
- [ ] `policyTypes` is written in every policy and agrees with its sections.
- [ ] No policy contains `from: []`, `to: []` or `namespaceSelector: {}` by accident.
- [ ] Peers with a namespace and a pod selector are one list entry, if AND is meant.
- [ ] Rules use the pod's port, and every named port exists in the pod template.
- [ ] Dual-stack clusters have IPv6 peers beside the IPv4 ones.
- [ ] Clients on the host network, webhooks and access to the API server were considered.
- [ ] `ipBlock` rules for clients were tested on the real path, across nodes.
- [ ] No AdminNetworkPolicy or BaselineAdminNetworkPolicy is left without a plugin that enforces it.
- [ ] The rights to write NetworkPolicies and to patch Namespaces are reviewed.
- [ ] After a change of plugin or a major upgrade, the full test set ran again.

## Try it yourself

These need a throwaway cluster with a plugin that enforces NetworkPolicy, one that you can afford to break.

1. **Find the edges of isolation.** Goal: see that directions are independent. Give one of two pods an ingress policy and test both directions. Then add an egress policy that forgets `policyTypes`, and observe what else stops.
2. **Predict, then test.** Goal: practise the evaluation. Take the table for "one dash", write down your prediction for each row, and check it with real pods. Explain every difference.
3. **Two nodes, one node port.** Goal: see the source address change. Allow a client by `ipBlock`, connect many times to a node port with pods on two nodes, and observe the share that fails. Change `externalTrafficPolicy` and compare.
4. **Cut an open connection.** Goal: learn what your plugin does. Hold a connection open, then apply a policy that forbids it. Observe the open connection and a new one.

## Sources

Kubernetes documentation (kubernetes.io):

- Network Policies: `/docs/concepts/services-networking/network-policies/`
- Declare Network Policy: `/docs/tasks/administer-cluster/declare-network-policy/`
- NetworkPolicy API reference: `/docs/reference/kubernetes-api/networking/network-policy-v1/`
- Multi-tenancy: `/docs/concepts/security/multi-tenancy/`
- Role Based Access Control Good Practices: `/docs/concepts/security/rbac-good-practices/`
- Security Checklist: `/docs/concepts/security/security-checklist/`

Kubernetes Enhancement Proposals:

- KEP-2079: Allow a Network Policy to contemplate a set of ports in a single rule
- KEP-2091: Add support for AdminNetworkPolicy resources
- KEP-2943: Network Policy status subresource (withdrawn)
- KEP-4858: IP/CIDR Validation Improvements
- KEP-6313: Network-Isolated Pod Sandboxes

Source code:

- The GitHub repository `kubernetes/kubernetes` at tag v1.38.0: `staging/src/k8s.io/api/networking/v1/types.go`, `pkg/apis/networking/v1/defaults.go`, `pkg/apis/networking/validation/validation.go`, `pkg/registry/networking/networkpolicy/strategy.go`, `staging/src/k8s.io/apimachinery/pkg/util/validation/ip.go`, `staging/src/k8s.io/kubectl/pkg/describe/describe.go`, `plugin/pkg/auth/authorizer/rbac/bootstrappolicy/policy.go`, `test/e2e/network/netpol/network_policy.go`, `test/conformance/testdata/conformance.yaml`
- The GitHub repository `kubernetes-sigs/network-policy-api` at tag v0.3.1: `CHANGELOG.md`, `apis/v1beta1/clusternetworkpolicy_types.go`, `config/crd/`, `site-src/api-overview.md`, `site-src/implementations.md`, `site-src/getting-started.md`, `site-src/blog/posts/ClusterNetworkPolicy.md`, `npeps/npep-285-combine-crds.md`, `conformance/reports/`, `cmd/policy-assistant/README.md`; also `site-src/implementations.md` on the main branch, state of 2026-12-15, and the tags v0.1.0 to v0.3.0
- The GitHub repository `projectcalico/calico` at tag v3.33.1: `libcalico-go/lib/backend/k8s/conversion/`, `felix/rules/endpoints.go`, `felix/rules/static.go`, `felix/bpf-gpl/tc.c`, `manifests/`
- The GitHub repository `cilium/cilium` at tag v1.20.6: `Documentation/network/kubernetes/policy.rst`, `Documentation/security/policy/`, `Documentation/security/policy-creation.rst`, `pkg/k8s/network_policy.go`, `pkg/k8s/cluster_network_policy.go`, `pkg/policy/repository.go`, `daemon/cmd/daemon.go`, `bpf/bpf_lxc.c`, `install/kubernetes/cilium/values.yaml`

Calico documentation:

- Calico Open Source 3.33 (docs.tigera.io), from the GitHub repository `tigera/docs`, state of 2026-12-26: "Upgrade notes", "Get started with policy tiers", "Stage, preview impacts, and enforce policy", "Enable a default deny policy for Kubernetes pods", "Apply Calico policy to Kubernetes node ports", "Global network policy"

## Self-check questions

1. A pod is selected by one policy with `policyTypes: [Ingress]` and no rules, and by a second one that allows TCP 8080 from `podSelector: {}`. Who can connect to the pod, and on which ports?
2. You apply a policy with only an `egress` section and no `policyTypes`. Which directions are isolated, and what does the pod accept?
3. What is the difference between `ingress: []`, `ingress: [{}]` and `ingress: [{from: []}]`, in a policy with type `Ingress`?
4. A rule has `podSelector: {matchLabels: {app: agent}}`. The agent is a DaemonSet with `hostNetwork: true`. It reaches only the pods on its own node. Explain.
5. The Service `web` has `port: 80` and `targetPort: 8080`. Which port belongs in the client's egress rule, and why?
6. Policy A allows `10.0.0.0/8` except `10.20.0.0/16`. Can you be sure that the pod cannot reach `10.20.5.9`?
7. An administrator wants a rule that namespace owners cannot override, and a default that they can. Which API and which two settings fit, and what is the state of that API?
8. A cluster with AdminNetworkPolicy objects is upgraded from Calico 3.31 to 3.33. What happens?

> [!success]- Answers
> 1. All pods in the same namespace, on TCP 8080 only. The first policy isolates the pod and allows nothing; the union with the second gives its rule. In addition, the pod's own node can always connect, on any port.
> 2. Both, because `Ingress` is always added and `Egress` is added when there is an egress rule. There is no ingress rule, so the pod accepts nothing except connections from its own node (and replies).
> 3. The first has no rule: nothing is allowed. The second has one rule without restrictions: everything is allowed. The third also has one rule, and an empty `from` means all sources: everything is allowed.
> 4. Most plugins ignore hostNetwork pods in selectors and see the node's address instead. Traffic from the destination's own node is always allowed. Traffic from other nodes needs a matching `ipBlock`, or a plugin-specific rule.
> 5. 8080. In the common data paths the Service address and port are translated before the policy is applied, and `ports` describes the port on the pod.
> 6. No. `except` only makes that peer smaller. Another rule or policy may allow the address. Only an API with a deny action can guarantee it.
> 7. ClusterNetworkPolicy, with `tier: Admin` for the first and `tier: Baseline` for the second. It is a CRD from the Network Policy API project, `v1beta1` since v0.3.0, not part of Kubernetes itself. The plugin must implement it.
> 8. The objects remain, but since 3.32 Calico does not enforce them, and it reports no error. They must be replaced by ClusterNetworkPolicy before the upgrade.

**Next:** [[11 - Service Mesh]]
