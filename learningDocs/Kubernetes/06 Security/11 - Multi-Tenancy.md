#kubernetes #security #operations

# Multi-Tenancy

> [!abstract] What you will learn
> - What a tenant is, and why Kubernetes has no object for it.
> - The three models: a namespace per tenant, a virtual or hosted control plane per tenant, and a cluster per tenant.
> - Layer by layer, which control isolates tenants, how strong it is, and what it leaves open.
> - A complete namespace-per-team setup with the smallest useful set of objects, and why each one is there.
> - Exactly what a tenant in that setup can still affect outside its namespace.
> - How to stop one tenant from crowding out the others at the API server.
> - What vCluster, Kamaji, Capsule and hierarchical namespaces add, and which of them are still maintained.
> - When namespaces are no longer enough.

## Summary

**Multi-tenancy** means that several parties share one cluster. A **tenant** is one of these parties. Kubernetes does not know the concept. The documentation says so plainly: there are no first-class tenants, only features from which you can build tenancy.

The building block is the namespace. On its own it isolates almost nothing except names. It becomes a boundary only when you attach controls to it: permissions, quotas, network policies, pod security and admission rules. This file is about how these controls fit together. Each has its own file for the mechanism.

Five statements carry most of what follows:

1. **Tenants share three things: the API, the nodes and the services around the cluster.** Each needs its own controls. A strong control in one layer does not repair a weak one in another.
2. **A namespace with all controls is a good boundary between teams that trust each other's intentions but not each other's mistakes.** It is not a boundary against someone who may run arbitrary code and wants to break out. All containers on a node share its kernel.
3. **Cluster-scoped objects cannot be divided.** There is one set of CustomResourceDefinitions, one set of admission webhooks and one set of storage classes. A tenant who needs their own needs another control plane.
4. **Another control plane does not isolate nodes, and other nodes do not isolate the control plane.** These are two separate decisions.
5. **The strongest boundary is a separate cluster that shares no credentials.** It costs the most, because everything is multiplied.

This file describes Kubernetes v1.38.0. Projects are described at vCluster v0.38.1, Kamaji 26.12.4-edge, Capsule v0.16.1 and Hierarchical Namespace Controller v1.1.0.

## Tenants and trust

### Two situations

The documentation separates two cases, and they need different designs.

| | Multiple teams | Multiple customers |
|---|---|---|
| Who is the tenant? | A team in your organisation | A customer of a service that you sell |
| Does the tenant use the Kubernetes API? | Yes, with `kubectl` or through a delivery pipeline | Usually not. The vendor deploys for them |
| Who writes the manifests? | The tenant | The vendor |
| Whose code runs? | The tenant's | Usually the vendor's, with the customer's data |
| Main worry | Mistakes, unfair use of capacity | Leaks between customers, cost |
| Controls that matter most | Permissions, admission rules, quotas | Network policy, pod isolation, identity in the application |

The second row decides more than any other. If tenants never touch the API, most of the control plane section below does not concern them. If they do, everything in it does.

A third case exists, and it is the hardest: customers who run *their own code* or receive *their own API access*. Examples are a hosting platform, a build service or a notebook service. Treat these tenants as attackers in your design, even if none of them is one.

### Hard and soft

People speak of *soft* tenancy (tenants trust each other to some degree) and *hard* tenancy (they do not). The documentation warns that these words have no fixed definition and describe a spectrum. It is more useful to ask three questions for each pair of tenants:

1. What happens if tenant A makes a **mistake**? Can it stop B?
2. What happens if A is **greedy**? Can it slow B down?
3. What happens if A is **hostile**, or if an attacker takes over A's application? Can A read or change what belongs to B?

A quota answers the second question and says nothing about the third. A sandboxed runtime answers the third and says little about the second.

### Three models

```mermaid
flowchart TB
  subgraph M1["Namespace per tenant"]
    A1["One API server and etcd"] --> N1["Shared nodes"]
    N1 --> T1["Namespaces team-a, team-b"]
  end
  subgraph M2["Control plane per tenant"]
    A2["API server A"] --> N2["Shared or own nodes"]
    B2["API server B"] --> N2
    H2["Host cluster runs both API servers"] --> A2
    H2 --> B2
  end
  subgraph M3["Cluster per tenant"]
    A3["Control plane A"] --> N3["Nodes of A"]
    B3["Control plane B"] --> N4["Nodes of B"]
  end
```

| | Namespace | Virtual or hosted control plane | Separate cluster |
|---|---|---|---|
| API objects | Separated by permissions | Separate API server and data | Separate |
| Cluster-scoped objects | Shared | Own | Own |
| Nodes and kernel | Shared, unless you dedicate nodes | Depends on the product and mode | Own |
| Cost per tenant | Almost nothing | One small control plane, sometimes nodes | Control plane, nodes and every add-on |
| Working together (service to service) | Easy | Harder | Hardest |
| Who upgrades | Everybody at once | Per tenant | Per tenant |

The multi-tenancy documentation covers the first two in detail. It also says that with control planes per tenant the problems of the *data plane*, which means the nodes where pods run, remain and must be solved separately.

## The layers at a glance

The strength column is my own judgement. The sections after the table give the reasons.

| Layer | Control | Strength between tenants | What it does not isolate |
|---|---|---|---|
| API access | RBAC per namespace | Strong, if roles are narrow | Cluster-scoped objects. Anything a powerful controller does on the tenant's behalf |
| Rules for objects | Pod Security, admission policy | Strong for what you wrote a rule for | Objects that existed before. Anything without a rule |
| Capacity | ResourceQuota, LimitRange, priority | Medium. It limits sums, not places | Use above the request on a node. Disk and network speed |
| API server load | API Priority and Fairness | Medium | The size of the database. Controllers and the scheduler |
| Network | NetworkPolicy | Strong for pod traffic, if the plugin enforces it | DNS names, node traffic, bandwidth. Content of the traffic |
| Node | Dedicated nodes | Medium to strong | The API server, and what node credentials can reach |
| Kernel | Sandboxed runtimes, user namespaces | Medium to strong | Resource use. The API |
| Storage | Claims, one StorageClass per tenant | Medium | Pre-created volumes, shared storage back ends |
| Logs, metrics, traces | None in Kubernetes | Depends on your tools | Everything, by default |
| Cost | Quota as an upper limit, labels | Information, not isolation | Shared overhead |

## Layer 1: API access

RBAC (role-based access control) decides who may send which request. The documentation calls authorization the most important type of isolation in the control plane, for a simple reason: whoever can change the other controls can remove them. The mechanism is in [[03 - Authorization and RBAC]].

**The rule:** bind tenants with a RoleBinding in their own namespace, never with a ClusterRoleBinding. A RoleBinding may refer to a ClusterRole such as `edit`. It then grants these rights in one namespace only.

What the default role `edit` means for tenancy (derived from the bootstrap policy, `plugin/pkg/auth/authorizer/rbac/bootstrappolicy/policy.go`):

| Right in `edit` | Consequence for the platform |
|---|---|
| Write Pods, read Secrets, create tokens for and impersonate ServiceAccounts | Inside the namespace there are no secrets between its members. The strongest ServiceAccount in it defines what `edit` is worth |
| Write NetworkPolicies | A tenant can add a rule that allows everything, and so undo your default-deny |
| Write Services of any type | Load balancers and node ports, unless a quota forbids them |
| Write Ingresses | Any host name, including one that another team uses |
| Write Events | An unlimited number of small objects. The quota system ignores Events |
| Read ResourceQuota, LimitRange and the Namespace, but not write them | These controls hold. The tenant cannot raise its budget or change the namespace's labels |

The role `admin` adds Roles and RoleBindings. The escalation check prevents tenants from granting rights they do not have, so `admin` is safe across namespaces. But a tenant with `admin` decides alone who else gets in.

**What RBAC does not isolate:**

- **Cluster-scoped objects.** A tenant either has the right for all StorageClasses or for none. Without `list` on namespaces, `kubectl get namespaces` fails for tenants. There is no "list only mine", because authorization does not filter lists.
- **Rights that somebody else exercises.** If a tenant may write a custom resource and its operator acts with a cluster-wide account, the tenant can do whatever the operator can be told to do. Check every operator before you give tenants access to its resources ([[08 - Operators - Patterns, Pitfalls and Lifecycle]]).
- **The existence of APIs.** Every authenticated user may read the discovery endpoints, so tenants can see which resource types are installed.

> [!warning] Aggregation reaches all tenants at once
> `edit` and `admin` collect rules from every ClusterRole with the matching label. An add-on that ships such a role changes the rights of all tenants on the day you install it. Review these labels before an installation.

## Layer 2: rules for objects

RBAC knows verbs and kinds. It cannot say "Pods, but not privileged ones" or "Services, but no `externalIPs`". Admission does this ([[05 - Admission Control, Webhooks and CEL Policies]]).

**Pod Security Admission** is the minimum. Without it, `create` on Pods means root on a node, and a node holds the data of all tenants whose pods run there. The level is set with labels on the Namespace, which tenants cannot change with the default roles. Use `restricted` for tenants. [[06 - Pod Security - Security Contexts and Pod Security Standards]] explains the levels.

The Pod Security Standards stop at the container's privileges. They do not look at these fields, all of which matter between tenants:

| Field | Why it matters | Control |
|---|---|---|
| `priorityClassName` | A pod with a higher priority can push out other tenants' pods | Quota scope or admission policy |
| `tolerations`, `nodeSelector` | A pod can enter nodes that are reserved for someone else | Admission policy |
| `nodeName` | The pod skips the scheduler, and with it all `NoSchedule` taints | Admission policy |
| `runtimeClassName` | A pod can leave out the sandbox that you expect | Admission policy |
| `affinity` with `namespaces` or `namespaceSelector` | A pod can keep other tenants' pods away from it | Quota scope `CrossNamespacePodAffinity` |

A ValidatingAdmissionPolicy covers all of them inside the API server, without a webhook that can fail. The setup below contains one. Larger rule sets are the field of [[10 - Policy Engines - Kyverno and Gatekeeper]].

## Layer 3: capacity

### Quota and LimitRange

A **ResourceQuota** limits the sum in a namespace. A **LimitRange** sets defaults and bounds for single objects. [[08 - Resource Requests, Limits and Quality of Service]] explains both. For tenancy, four properties matter:

1. **A quota is a ceiling, not a reservation.** The documentation says that if the quotas add up to more than the cluster has, resources go to whoever comes first. If every tenant must be able to use its full quota at any time, the sum of the quotas must fit the cluster, with room for a failed node.
2. **A quota says nothing about nodes.** Pods of several namespaces run side by side, and the limits in the quota may add up to far more than one node has. Example 3 below shows the effect.
3. **Only what you list is counted.** A quota on CPU and memory leaves the number of ConfigMaps open. A quota on ConfigMaps leaves Leases open. List a `count/<resource>.<group>` entry for everything that a tenant can create in large numbers, custom resources included.
4. **Events are never counted.** The quota system ignores them (`pkg/quota/v1/install/registry.go`). They expire after one hour by default. The admission plugin `EventRateLimit` can limit them per namespace. It is alpha and off by default.

The quota plugin runs in the validating phase, after all changes by other plugins. For each request it looks up the quotas of the namespace, adds the difference to `status.used`, and refuses the request with 403 if a value passes `hard`. Two of its scopes exist mainly for shared clusters:

- **`PriorityClass`** counts only pods of certain priority classes.
- **`CrossNamespacePodAffinity`** counts pods whose affinity or anti-affinity terms name other namespaces. With `pods: "0"`, nobody in the namespace can use such terms. The documentation gives the reason: a pod with anti-affinity against all namespaces can keep everyone else out of a failure domain. The check looks at the fields `namespaces` and `namespaceSelector` in required and preferred terms (derived from `pkg/quota/v1/evaluator/core/pods.go`).

### Priority

Capacity rules are worth little if a tenant can choose its own priority. Any user who can create Pods can name any existing PriorityClass, and v1.38.0 does not limit even the two `system-` classes to `kube-system` (derived from `plugin/pkg/admission/priority/admission.go`). The documentation contains a warning about this. Control it in one of two ways:

- Put the class under `limitedResources` in the API server's admission configuration. The class is then usable only in namespaces with a matching quota ([[04 - Priority and Preemption]]).
- Allow a list of names with an admission policy. This works on managed clusters too, where you cannot set API server flags.

Pods of equal priority never preempt each other. So the simplest fair arrangement is the same priority for all tenants, and at most one lower class that they may choose.

### What no quota covers

The documentation names network traffic as an example that quotas do not cover. For a normal Linux node I would add more. The list is then: network bandwidth, disk operations per second, CPU caches and memory bandwidth, connection tracking entries, image storage, and process IDs. For process IDs the kubelet has `podPidsLimit`, a limit per pod. For the others, use dedicated nodes if they matter.

## Layer 4: load on the API server

All tenants talk to the same API servers. A script that lists all Pods in a loop, or a broken controller, can slow everyone down. **API Priority and Fairness** (APF, stable since v1.29) protects against this. It does not work with pod priorities. It classifies *requests*.

What a platform owner needs to know, in short:

- A **PriorityLevelConfiguration** is a pool with a share of the server's concurrency. Pools are isolated from each other, apart from capacity that an idle pool lends.
- A **FlowSchema** assigns requests to a pool, by user, group or service account, and by verb and resource. The schema with the lowest `matchingPrecedence` number that matches wins.
- Inside a pool, requests are split into **flows**, which are served fairly. The key of a flow is the name of the FlowSchema plus a *distinguisher*: the user, the namespace of the request, or nothing.

[[04 - API Priority and Fairness]] explains queues, seats and borrowing.

**What you get by default.** Two FlowSchemas catch tenants: `service-accounts` (all service accounts outside `kube-system`, pool `workload-low`) and `global-default` (everyone else, pool `global-default`). Both separate flows by user. So one noisy service account does not starve another one, and it cannot touch leader election, nodes or the built-in controllers.

**What this leaves open.** Fairness is per *user*, not per *tenant*. A tenant with fifty service accounts has fifty flows, and a tenant with one has one. And your own platform controllers outside `kube-system` share the pool `workload-low` with all tenants.

**A pool for tenants.** One FlowSchema per tenant without a distinguisher makes the whole tenant a single flow:

```yaml
apiVersion: flowcontrol.apiserver.k8s.io/v1
kind: PriorityLevelConfiguration
metadata:
  name: tenants
spec:
  type: Limited
  limited:
    nominalConcurrencyShares: 30
    lendablePercent: 50
    borrowingLimitPercent: 100
    limitResponse:
      type: Queue
      queuing:
        queues: 64
        handSize: 6
        queueLengthLimit: 50
---
apiVersion: flowcontrol.apiserver.k8s.io/v1
kind: FlowSchema
metadata:
  name: tenant-team-a
spec:
  priorityLevelConfiguration:
    name: tenants
  matchingPrecedence: 8001
  rules:
    - subjects:
        - kind: Group
          group:
            name: system:serviceaccounts:team-a
        - kind: Group
          group:
            name: oidc:team-a-developers
      resourceRules:
        - verbs: ["*"]
          apiGroups: ["*"]
          resources: ["*"]
          namespaces: ["*"]
          clusterScope: true
      nonResourceRules:
        - verbs: ["*"]
          nonResourceURLs: ["*"]
```

The value 8001 lies before `service-accounts` (9000) and `global-default` (9900). Give every tenant's schema its own number.

> [!tip] Why not the distinguisher ByNamespace?
> It looks made for tenants, but the documentation defines it as the namespace of the *target resource*, not the namespace that the caller comes from. Tie the flow to the identity instead.

**What APF does not isolate:**

- **Long-running requests.** The documentation says that requests such as remote command execution and following logs are not covered.
- **Storage.** The database has one size limit for everybody. Only object count quotas help (example 5).
- **Everything behind the API server.** The controllers have shared queues. The Deployment, ReplicaSet and Job controllers each work with 5 parallel workers by default, for all namespaces together (`pkg/controller/*/config/v1alpha1/defaults.go`). There is one default scheduler. A tenant that creates thousands of Jobs delays the Jobs of others, even if the API server remains fast. Quotas are the only brake.

## Layer 5: network

By default every pod can reach every other pod, whatever its namespace. **NetworkPolicy** changes this, if the network plugin enforces it. [[10 - Network Policies]] describes the rules. For tenancy, think in terms of who protects whom:

- **Your default-deny for ingress in namespace B protects B** against all other tenants. This is the important half.
- **Your default-deny for egress in namespace A limits A.** It protects the outside world, the cloud metadata service and any namespace without its own ingress rule.
- **Policies only add permissions.** If tenant A can write NetworkPolicies, it can open its own ingress and its own egress. The first endangers only A. The second removes your egress restriction. It does not open B.

So decide: either tenants may not write NetworkPolicies, or your restrictions live in a layer above them. That layer is a cluster-wide policy with precedence, such as ClusterNetworkPolicy (`v1beta1`, an add-on that your plugin must support) or the plugin's own cluster-wide policies.

**What it does not isolate:**

| Gap | What to do |
|---|---|
| DNS. The documentation says that cluster DNS answers queries for all namespaces, so Service names of other tenants can be looked up | Usually accept it. The CoreDNS `policy` plugin can restrict it |
| Traffic from the node to its own pods is always allowed | Keep tenants off the host network with Pod Security |
| Encryption. Traffic is not encrypted by default | A plugin with encryption, or a [[11 - Service Mesh]] |
| Bandwidth | The experimental CNI bandwidth plugin, or dedicated nodes |
| Shared entry points: node ports, load balancer addresses, host names in Ingresses | Quotas and admission rules. The [[09 - The Gateway API]] lets the platform own the entry point and decide which namespaces may attach to it |

A label detail matters here. A policy that admits "namespaces with label X" is only as good as the control over namespace labels. The label `kubernetes.io/metadata.name` is set by the API server and always equals the name.

## Layer 6: nodes and the kernel

### The kernel is shared

Two pods on one node use the same kernel. A kernel or runtime vulnerability that can be reached from a container can cross every boundary described so far. Three measures reduce this, and they combine:

| Measure | What it changes | Mechanism |
|---|---|---|
| `restricted` level, seccomp, user namespaces | Fewer ways to reach a bug, and less power after an escape | [[06 - Pod Security - Security Contexts and Pod Security Standards]] |
| Sandboxed runtimes (gVisor, Kata Containers) | Another kernel between container and node | [[07 - Sandboxing and Runtime Security]] |
| Dedicated nodes | No other tenant on the node | Below |

The documentation recommends sandboxing where untrusted code runs. It describes node isolation as easier to understand, easier to bill and with fewer compatibility problems.

### Dedicated nodes

**Dedicated nodes** need two parts. A **taint** keeps other pods away. A **label** with a node selector makes sure that the tenant's pods go nowhere else. One without the other is half a wall. Both are in [[03 - Placement - Affinity, Taints and Topology Spread]].

Three details decide whether this is a security control or only a scheduling hint:

1. **Tenants write their own tolerations.** So an admission rule must refuse foreign ones. The built-in plugins `PodNodeSelector` and `PodTolerationRestriction` can do it with namespace annotations, but both are alpha and off by default. The policy in the setup below does the same.
2. **Tolerations can be added later.** The API allows additions to `spec.tolerations` of an existing Pod, and an unscheduled pod can still use them (the second half is my inference from the scheduler reading the stored Pod). A rule that checks only `CREATE` has a hole. It must check `UPDATE` as well.
3. **Use a label that a node cannot give itself.** The admission plugin `NodeRestriction` stops kubelets from setting labels that contain the prefix `node-restriction.kubernetes.io/`. With an ordinary label, a compromised node could claim to belong to another tenant and attract its pods. `NodeRestriction` is not on by default in `kube-apiserver`. kubeadm enables it ([[01 - The Kubernetes Threat Model and Attack Paths]]).

`nodeName` deserves its own rule. A pod with `nodeName` set skips the scheduler. The kubelet then checks only `NoExecute` taints, not `NoSchedule` (derived from `pkg/kubelet/lifecycle/predicate.go`). A `NoSchedule` taint alone therefore does not stop such a pod.

**What dedicated nodes do not isolate:** the API server, and anything that credentials on the node can reach. The documentation warns that an attacker can use the permissions of the kubelet or of other pods on the node to move on. DaemonSets are the usual weak point: a logging or storage agent runs on every tenant's nodes with one shared account. Keep these accounts narrow.

### Images on the node

A private image that one tenant has pulled lies on the node for all. Since v1.35 the kubelet verifies that a pod has valid credentials for an image that is already present (feature `KubeletEnsureSecretPulledImages`, beta, on by default). By default it exempts images that something other than the kubelet put on the node. The admission plugin `AlwaysPullImages`, off by default, is the older answer. See [[09 - Image and Supply Chain Security]].

## Layer 7: storage

A PersistentVolumeClaim belongs to a namespace, and pods can use only claims of their own namespace. The PersistentVolume behind it is cluster-scoped, and the storage system behind that knows nothing of tenants. [[02 - Persistent Volumes, Claims and Storage Classes]] explains binding.

| Risk | Why | Control |
|---|---|---|
| A claim takes a volume that was prepared for someone else | A claim can name a volume in `spec.volumeName`. If the volume has no `claimRef` and class, size and access modes fit, it is bound. The tenant needs no right to read PersistentVolumes | Dynamic provisioning. For pre-created volumes, set `claimRef` with name *and* namespace |
| Old data reaches a new tenant | A retained volume that an administrator releases by hand still contains the data | Reclaim policy `Delete`, which the documentation recommends for shared classes |
| A tenant uses expensive or unsuitable storage | A claim may name any StorageClass | Quota per class: `<class>.storageclass.storage.k8s.io/requests.storage: "0"` |
| `create` on PersistentVolumes | A volume can point to a directory of a node | Never grant it to tenants |
| Snapshots | The default roles do not cover them | Grant deliberately ([[04 - Volume Snapshots, Clones and Data Sources]]) |

The documentation suggests one StorageClass per tenant for stronger isolation. This helps if the class selects something separate in the back end: another pool, another account, another encryption key. A second class with the same parameters separates only the accounting.

**Secrets** in etcd are protected by one encryption configuration for all namespaces. There is no key per tenant ([[08 - Secrets Management and Encryption at Rest]]).

## Layer 8: logs, metrics and traces

This layer is often forgotten, because the cluster itself does not contain it. Inside the API, observability respects namespaces: `pods/log`, Events and pod metrics are namespaced and follow RBAC. As soon as the data leaves the API, this ends. A log agent reads the files of all pods on a node and sends them to one store. From then on only that store decides who sees what.

Two examples show how different the stores are:

- **Prometheus** has no concept of tenants for reading. Its security documentation assumes that everybody who can reach the HTTP endpoint has access to all time series. Isolation needs separate instances or a filtering proxy in front.
- **Grafana Loki** (documentation read 2026-12-28) separates tenants by the request header `X-Scope-OrgID`. Something in front of it must set the header from a verified identity. If clients can set it freely, it separates nothing.

Two rules follow. Take the namespace label of a log line or metric from the collector, never from the application. And treat the audit log as platform data: it contains names and actions of all tenants. The systems are described in [[01 - Logging]], [[02 - Metrics and Monitoring]] and [[03 - Events, Audit Logs and Tracing]].

## Layer 9: cost

Cost needs attribution, not isolation. A namespace label such as `example.com/tenant` is the simplest key. Three amounts are worth separating per tenant: what it **reserved** (requests), what it **used**, and its share of what nobody ordered, such as the control plane and idle nodes. Charge by requests, or by the larger of request and use. Otherwise large requests with little use look free, although they block the capacity.

The documentation notes that dedicated nodes are easier to bill, because the unit is a node. Tools and methods are in [[09 - Cost and Efficiency]].

## What cannot be divided in one cluster

Some things exist once, whatever you configure:

| Shared thing | Effect on tenants |
|---|---|
| CustomResourceDefinitions | One set of versions for all. Two tenants cannot run two versions of an operator with different schemas. Deleting a definition deletes all its objects in every namespace |
| Admission webhooks and policies | A webhook that is down or slow affects everyone it matches |
| APIService objects | A failing aggregated API disturbs discovery and blocks the deletion of every namespace |
| ClusterRoles, and the aggregated `view`, `edit`, `admin` | A change applies to all |
| StorageClasses, IngressClasses, RuntimeClasses, PriorityClasses, DeviceClasses | One list and one default for all |
| Service IP range, node port range, pod IP ranges, cluster DNS | Finite, and used by all |
| The Kubernetes version and all feature gates | One upgrade date for all |
| etcd, the API servers, the controllers, the scheduler | One failure stops the management of everything |
| The kernel of a shared node | One vulnerability, all pods on the node |

If a tenant needs its own version of anything in the first four rows, no setting helps. That tenant needs its own API server.

## A namespace-per-team setup

This is the smallest set of objects that I would call a tenant boundary for teams of one organisation. The team is `team-a`. Its members are in the group `oidc:team-a-developers`. The platform team is in the group `platform-admins`. The network plugin enforces NetworkPolicy.

```mermaid
flowchart LR
  subgraph ONCE["Once per cluster"]
    P1["Policy tenant-pods"]
    P2["Policy tenant-objects"]
    PC["PriorityClass tenant-batch"]
  end
  subgraph NS["Once per tenant namespace"]
    N["Namespace with labels"]
    Q["Two ResourceQuotas"]
    L["LimitRange"]
    NP["NetworkPolicies"]
    RB["RoleBinding to edit"]
  end
  N --> Q --> L --> NP --> RB
  P1 -- "label example.com/tenant" --> N
  P2 -- "label example.com/tenant" --> N
```

The order matters. The RoleBinding comes last, so that nobody can create objects before the limits exist.

### Once per cluster

```yaml
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: tenant-batch
value: -5
preemptionPolicy: Never
description: Work that may wait and may be pushed out. The only class tenants may choose.
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata:
  name: tenant-pods.example.com
spec:
  failurePolicy: Fail
  matchConstraints:
    namespaceSelector:
      matchExpressions:
        - key: example.com/tenant
          operator: Exists
    resourceRules:
      - apiGroups: [""]
        apiVersions: ["v1"]
        operations: ["CREATE", "UPDATE"]
        resources: ["pods"]
  variables:
    - name: pool
      expression: >-
        has(namespaceObject.metadata.labels) && 'example.com/node-pool' in namespaceObject.metadata.labels
        ? namespaceObject.metadata.labels['example.com/node-pool'] : ''
    - name: tolerations
      expression: "has(object.spec.tolerations) ? object.spec.tolerations : []"
    - name: oldTolerations
      expression: "oldObject != null && has(oldObject.spec.tolerations) ? oldObject.spec.tolerations : []"
  validations:
    - expression: >-
        request.operation != 'CREATE' || !has(object.spec.priorityClassName)
        || object.spec.priorityClassName in ['', 'tenant-batch']
      message: Tenants may use no priority class or tenant-batch.
    - expression: "request.operation != 'CREATE' || !has(object.spec.nodeName) || object.spec.nodeName == ''"
      message: Tenants may not set nodeName.
    - expression: >-
        variables.tolerations == variables.oldTolerations
        || variables.tolerations.all(t, has(t.key) && (t.key.startsWith('node.kubernetes.io/')
        || (variables.pool != '' && t.key == 'example.com/pool' && has(t.value) && t.value == variables.pool)))
      message: This toleration is reserved for the platform or another tenant.
    - expression: >-
        request.operation != 'CREATE' || variables.pool == ''
        || (has(object.spec.nodeSelector)
        && 'example.com.node-restriction.kubernetes.io/pool' in object.spec.nodeSelector
        && object.spec.nodeSelector['example.com.node-restriction.kubernetes.io/pool'] == variables.pool)
      message: Pods in this namespace must select the node pool of their tenant.
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata:
  name: tenant-pods.example.com
spec:
  policyName: tenant-pods.example.com
  validationActions: ["Deny"]
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicy
metadata:
  name: tenant-objects.example.com
spec:
  failurePolicy: Fail
  matchConstraints:
    namespaceSelector:
      matchExpressions:
        - key: example.com/tenant
          operator: Exists
    resourceRules:
      - apiGroups: ["networking.k8s.io"]
        apiVersions: ["v1"]
        operations: ["CREATE", "UPDATE", "DELETE"]
        resources: ["networkpolicies"]
      - apiGroups: [""]
        apiVersions: ["v1"]
        operations: ["CREATE", "UPDATE"]
        resources: ["services"]
  validations:
    - expression: >-
        request.resource.resource != 'networkpolicies'
        || request.userInfo.username == 'system:kube-controller-manager'
        || request.userInfo.groups.exists(g, g in ['platform-admins', 'system:masters', 'system:serviceaccounts:kube-system'])
      message: Network policies in tenant namespaces are managed by the platform team.
    - expression: >-
        request.resource.resource != 'services' || !has(object.spec.externalIPs)
        || size(object.spec.externalIPs) == 0
      message: Tenants may not set externalIPs.
---
apiVersion: admissionregistration.k8s.io/v1
kind: ValidatingAdmissionPolicyBinding
metadata:
  name: tenant-objects.example.com
spec:
  policyName: tenant-objects.example.com
  validationActions: ["Deny"]
```

The CEL expressions in these two policies were checked by reading only. They were never compiled or run. Test them with `validationActions: ["Audit"]` before you deny with them.

Five points that are easy to miss:

- **Policies on Pods answer late.** The Deployment is accepted. The refusal appears as a `FailedCreate` event of the ReplicaSet.
- **The tolerations rule skips an update that leaves them unchanged.** Otherwise a controller could not remove a finalizer from a pod that is older than the policy. The prefix `node.kubernetes.io/` stays allowed, because Kubernetes adds such tolerations itself.
- **The network policy rule must let `kube-system` through.** When a namespace is deleted, the namespace controller deletes its contents, and admission checks each object. A rule that refuses this leaves the namespace in `Terminating`, with the condition `NamespaceDeletionContentFailure` (derived from the source, not run). With kubeadm this controller uses a service account in `kube-system`. Without `--use-service-account-credentials` it is the user `system:kube-controller-manager`.
- **`tenant-objects` handles two kinds in one policy.** Each rule first tests `request.resource.resource`, so that it applies to its own kind only. The type check can still report warnings in the policy's `status`, because a NetworkPolicy has no field `externalIPs`. Split the policy in two if they bother you.
- **If your cluster has a global default PriorityClass, add its name to the list.** The API server fills it in before this policy runs. If a pipeline deploys the network policies, add the group of its service account.

### Once per tenant

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: team-a
  labels:
    example.com/tenant: team-a
    pod-security.kubernetes.io/enforce: restricted
    pod-security.kubernetes.io/enforce-version: v1.38
---
apiVersion: v1
kind: ResourceQuota
metadata:
  name: tenant-budget
  namespace: team-a
spec:
  hard:
    requests.cpu: "20"
    requests.memory: 40Gi
    limits.memory: 60Gi
    requests.ephemeral-storage: 200Gi
    requests.storage: 500Gi
    persistentvolumeclaims: "20"
    pods: "100"
    services: "20"
    services.loadbalancers: "0"
    services.nodeports: "0"
    configmaps: "100"
    secrets: "100"
    count/deployments.apps: "50"
    count/jobs.batch: "200"
    count/cronjobs.batch: "20"
    count/ingresses.networking.k8s.io: "20"
---
apiVersion: v1
kind: ResourceQuota
metadata:
  name: no-cross-namespace-affinity
  namespace: team-a
spec:
  hard:
    pods: "0"
  scopeSelector:
    matchExpressions:
      - scopeName: CrossNamespacePodAffinity
        operator: Exists
---
apiVersion: v1
kind: LimitRange
metadata:
  name: tenant-defaults
  namespace: team-a
spec:
  limits:
    - type: Container
      defaultRequest:
        cpu: 100m
        memory: 256Mi
        ephemeral-storage: 1Gi
      default:
        memory: 512Mi
        ephemeral-storage: 4Gi
      max:
        memory: 8Gi
      maxLimitRequestRatio:
        memory: "2"
    - type: PersistentVolumeClaim
      max:
        storage: 100Gi
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: default-deny
  namespace: team-a
spec:
  podSelector: {}
  policyTypes: ["Ingress", "Egress"]
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-same-namespace-and-dns
  namespace: team-a
spec:
  podSelector: {}
  policyTypes: ["Ingress", "Egress"]
  ingress:
    - from:
        - podSelector: {}
  egress:
    - to:
        - podSelector: {}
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
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: team-a-developers
  namespace: team-a
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: edit
subjects:
  - apiGroup: rbac.authorization.k8s.io
    kind: Group
    name: oidc:team-a-developers
```

What each object does for the *other* tenants:

| Object | Without it, another tenant could lose |
|---|---|
| Label `enforce: restricted` | Everything on the node, through a privileged pod |
| `tenant-budget`, compute part | Room to schedule its pods |
| `tenant-budget`, object counts | A responsive API and a writable etcd |
| `services.loadbalancers: "0"`, `services.nodeports: "0"` | Addresses, money, and control over what is reachable from outside |
| `no-cross-namespace-affinity` | Access to nodes or zones |
| LimitRange | Nothing directly. It makes the quota usable, because pods without a memory limit would be refused. The ratio of 2 limits how far a node can be overcommitted in memory |
| `default-deny` | In *its own* namespace this object is what protects it from `team-a` |
| RoleBinding instead of ClusterRoleBinding | All its Secrets |
| Policy `tenant-pods` | Its running pods, through preemption, and its dedicated nodes |
| Policy `tenant-objects` | The egress limits that keep `team-a` away from shared services. `externalIPs` can redirect traffic of the whole cluster |

The setup deliberately blocks traffic from an ingress controller or gateway, from monitoring, and to databases outside the cluster. The platform team adds these rules per tenant.

### Adding dedicated nodes

To give `team-a` its own nodes, three things are needed: the taint `example.com/pool=team-a:NoSchedule` on the nodes, the label `example.com.node-restriction.kubernetes.io/pool=team-a` on the same nodes, and the label `example.com/node-pool: team-a` on the Namespace. The policy above then demands the node selector and allows the matching toleration. The team writes both into its pod templates. A MutatingAdmissionPolicy can add them instead. Keep the validating rule even then.

## What a tenant can still affect

With everything above in place, a member of `team-a` can still have these effects outside the namespace:

| Reach | How far it goes | Why it remains | Next step if this is too much |
|---|---|---|---|
| CPU speed of neighbours on a node | Contention down to each pod's requested share | No CPU limit is set. Unused CPU is given away | CPU limits, or dedicated nodes |
| Memory of a node | Up to twice its requests | Limits may exceed requests by the ratio | Ratio 1, or dedicated nodes |
| Disk throughput, network bandwidth, connection table | Unlimited by Kubernetes | There is no such resource | Dedicated nodes |
| Image storage on a node | Large images. The kubelet removes unused ones under pressure | Not part of any quota | Allowed registries, dedicated nodes |
| Free capacity of the cluster | Up to its quota | First come, first served | Quotas that fit the cluster together |
| API server | A fair share, not zero | APF divides, it does not forbid | Own pool with a FlowSchema per tenant |
| etcd | The counted objects at up to about 1 MiB each, plus kinds that you did not count, plus Events | Quotas count objects, not bytes | More `count/` entries, `EventRateLimit` |
| Controllers and scheduler | Delay for all | Shared queues | Lower object counts, own control plane |
| Cluster DNS | Query load, and lookups of any Service name | One DNS service for all | NodeLocal DNSCache, CoreDNS `policy` plugin |
| Service IPs and pod IPs | Up to 20 Services and 100 pods | Shared ranges | Larger ranges |
| Host names in Ingresses | Any name, also one that belongs to another team | The API does not check ownership | A policy on `spec.rules[].host`, or Gateway API listeners per team |
| Pre-created volumes without `claimRef` | Can bind and read them | Binding asks for a match, not for permission | Set `claimRef` |
| The kernel of shared nodes | Everything on the node, if a vulnerability exists | One kernel | Sandboxed runtime, dedicated nodes, own cluster |

And these it can **not** do with the setup: read objects of other namespaces, open connections to protected pods of other tenants, run privileged pods, use host networking, preempt others, reserve nodes, open ports to the outside, or raise its own limits.

## Virtual and hosted control planes

If tenants need their own cluster-scoped objects, give each of them an API server. There are two families, and they differ in the most important point: where the pods run.

```mermaid
flowchart TB
  subgraph V["Virtual cluster, shared nodes"]
    VA["Tenant API server, a pod in the host cluster"] --> SY["Syncer"]
    SY --> HA["Host API server"]
    HA --> HN["Host cluster nodes run the pods of all tenants"]
  end
  subgraph K["Hosted control plane"]
    KA["Tenant API server, a pod in the management cluster"] --> KN["Tenant's own nodes join this API server"]
  end
```

### vCluster

**vCluster** (v0.38.1) runs a tenant's API server, controller manager and data store in a pod of the host cluster. In its default mode, *shared nodes*, a component called the **syncer** copies Pods, Services, ConfigMaps, Secrets and claims from the tenant's API into one namespace of the host cluster. There the host's scheduler and kubelets run them. The tenant can be `cluster-admin` in its own API, install definitions and webhooks, and create namespaces.

What this means for isolation:

- The control plane problems are solved: own cluster-scoped objects, own API server load, own version.
- The data plane is as shared as before. The vCluster documentation says that shared nodes are not a security boundary for untrusted tenants, and that hardening does not change this.
- **All rules of this file still apply, in the host namespace.** A quota, a NetworkPolicy or a Pod Security label that the tenant sets inside its virtual cluster is under the tenant's control. The ones that protect the others must exist outside. vCluster can create them, but its hardening guide lists the Pod Security Standard as unset and network policy as off by default.
- Which kinds are synced is a security setting. The guide warns about syncing PersistentVolumes, because a tenant could then define one that points to a directory of a node.

In the mode *private nodes*, nodes join the tenant's cluster directly, and it has its own network plugin and storage drivers. According to the documentation, the open source edition offers only shared nodes. Private nodes need the free tier, with a connection to the vendor's platform for the licence. The default Kubernetes version of this release is v1.36.8, and each release supports two minor versions.

### Kamaji

**Kamaji** (26.12.4-edge) is a hosted control plane manager. A `TenantControlPlane` object in a management cluster produces the API server, controller manager and scheduler of a tenant cluster as pods. Nodes, real or virtual machines, join it with `kubeadm` as usual. Each node belongs to exactly one tenant cluster.

So the kernel is not shared between tenants, and the result is close to separate clusters, with cheaper control planes. Two things are still shared: the management cluster, whose failure affects all tenant control planes, and, unless you assign separate ones, the datastore. By default Kamaji can keep the data of all tenant clusters in one etcd. Its versioning page says that the vendor has published only edge releases as open source since July 2024. Stable releases need a subscription. The source of this release builds on kubeadm v1.37.0.

Others with the same idea are k0smotron and HyperShift.

### What both families cost

Each tenant control plane is a complete control plane: certificates, upgrades, backups and monitoring, times the number of tenants. Tenants who need to talk to each other now cross a cluster boundary. With shared nodes you also debug on two levels, because a pod has one name in the tenant's API and another one in the host's.

## Tools for the namespace model

A plain namespace has two practical gaps. A team often needs several, and a quota covers only one. And tenants cannot create namespaces, because that is a cluster-scoped right.

**Capsule** (v0.16.1) adds a cluster-scoped `Tenant` object that groups namespaces. Tenant owners create namespaces themselves, and an admission webhook assigns each to the tenant and applies its rules. Capsule distributes role bindings and other objects to all namespaces of a tenant, and offers a quota across several namespaces. A separate proxy answers `kubectl get namespaces` with only the tenant's own. The release notes require Kubernetes v1.36 or later, and support covers only the latest minor version. Everything in this section still shares one API server and one set of nodes. Capsule makes the namespace model manageable, not stronger. It is also part of the boundary: its "what's new" page for 0.16 lists advisories in which tenants could get around tenant rules. Patch it like the API server.

**Hierarchical Namespace Controller (HNC)** let namespaces have parents, passed policies down and allowed teams to create sub-namespaces.

> [!warning] HNC is no longer maintained
> The repository is archived, now under `kubernetes-retired/hierarchical-namespaces`. The last release is v1.1.0 of June 2023. Do not start with it. If you use it, plan a migration.

**The working group.** Much of the vocabulary here comes from the Kubernetes working group for multi-tenancy. It has ended, and its page is in the archive of the community repository. Its repository is archived too, together with the *Multi-Tenancy Benchmarks*, a list of checks such as "block use of NodePort services" and "block modification of resource quotas". Their page says that they were in development and not ready for usage. As a reading list for your own tests they are still good. The VirtualCluster prototype, to which the documentation still links for tenant DNS, is archived as well.

## Choosing a model

```mermaid
flowchart TD
  A{"Do tenants run code you do not trust, or have API access as outsiders?"} -- "yes" --> B{"Can you give each tenant its own nodes?"}
  B -- "yes" --> C["Hosted control plane with own nodes, or separate clusters"]
  B -- "no" --> D["Sandboxed runtime for every pod, plus a control plane per tenant if they use the API"]
  A -- "no" --> E{"Do tenants need their own CRDs, webhooks or Kubernetes version?"}
  E -- "yes" --> F["Virtual control plane, shared or dedicated nodes"]
  E -- "no" --> G{"Is a common failure or upgrade date unacceptable?"}
  G -- "yes" --> H["Separate clusters"]
  G -- "no" --> I["Namespaces with the setup in this file"]
```

The chart and the table below it are my rule of thumb. Test them by writing down, for your most and least trusted tenant, the answers to the three questions about mistakes, greed and hostility.

| Signal | Move to |
|---|---|
| A second tenant asks for another version of the same operator | Virtual control plane |
| Tenants keep asking for cluster-scoped rights | Virtual control plane |
| One tenant fills the API server or the controllers in spite of quotas and APF | Own control plane |
| Noisy neighbours on nodes, everything else is fine | Dedicated nodes in the same cluster |
| A contract or regulation demands separate administration, keys or location | Separate cluster |
| Tenants bring their own images and are strangers | Own nodes at least, better a separate cluster |
| Production and test share a cluster, and an upgrade must be tested first | Separate clusters by environment, not by team |

Moving later is easier if you prepare for it. The documentation recommends namespace names that are unique across all your clusters. Mixed forms are normal: many teams in namespaces, a few with their own nodes, and one with its own cluster. How to run many clusters is in [[05 - Multi-Cluster Kubernetes]].

## Worked examples

> [!info] Illustrative
> All examples are derived from the manifests above, the documentation and the v1.38.0 source code. Nothing was captured from a cluster.

### Example 1: a member of team-a tries things

| # | Attempt | What happens | Stopped by |
|---|---|---|---|
| 1 | `kubectl get secrets -n team-b` | 403. No authorizer allows it | RBAC |
| 2 | A Deployment with a privileged container | The Deployment is stored, with a warning only if the `warn` label is set. The ReplicaSet cannot create Pods | Pod Security |
| 3 | A Service of type `LoadBalancer` | 403, `exceeded quota: tenant-budget`, because a load balancer or a node port would be used | Quota |
| 4 | A NetworkPolicy with `egress: [{}]` | `ValidatingAdmissionPolicy 'tenant-objects.example.com' with binding 'tenant-objects.example.com' denied request: Network policies in tenant namespaces are managed by the platform team.` RBAC had allowed it | Policy |
| 5 | A Pod with `priorityClassName: system-cluster-critical` | Refused by the first rule of `tenant-pods` | Policy |
| 6 | A pending Pod gets the toleration `operator: Exists` without a key, by `kubectl edit` | Refused. The list differs from the old one, and `has(t.key)` is false | Policy, thanks to `UPDATE` |
| 7 | A Pod with anti-affinity and an empty `namespaceSelector` | 403, `exceeded quota: no-cross-namespace-affinity, requested: pods=1, used: pods=0, limited: pods=0` | Quota scope |
| 8 | `kubectl delete resourcequota tenant-budget` | 403. `edit` only reads quotas | RBAC |
| 9 | `curl` from a pod to a pod IP in `team-b` | Times out or is refused, depending on the plugin | Egress rule of `team-a`, and ingress rule of `team-b` |
| 10 | A DNS lookup of `db.team-b.svc.cluster.local` | An answer with the address | Nothing |
| 11 | An Ingress with a host name of `team-b` | Accepted. The ingress controller decides who wins | Nothing |

Rows 10 and 11 are not mistakes in the table. They are the remaining reach from the section above.

### Example 2: how many pods fit into the quota?

Every pod has one container and uses the defaults of the LimitRange.

| Quota entry | Per pod | Pods possible |
|---|---|---|
| `requests.cpu: "20"` | 100m | 20,000m / 100m = 200 |
| `requests.memory: 40Gi` | 256 MiB | 40,960 / 256 = 160 |
| `limits.memory: 60Gi` | 512 MiB | 61,440 / 512 = 120 |
| `requests.ephemeral-storage: 200Gi` | 1 GiB | 200 |
| `pods: "100"` | 1 | 100 |

The smallest number wins: 100. If the team raises its containers to a request of 1 GiB and a limit of 2 GiB, the limits allow 30 pods and the requests 40. Now 30 is the maximum. A rolling update needs its surge pods within this number.

### Example 3: a quota does not protect a node

Take the setup *without* `maxLimitRequestRatio`. A node has 30 GiB of allocatable memory, and these pods run on it:

- `team-b`: 10 pods with request = limit = 2 GiB, together 20 GiB.
- `team-a`: 12 pods with request 256 MiB and limit 2 GiB, together 3 GiB requested.

The scheduler sees 23 GiB requested and is content. The quota of `team-a` shows 24 GiB of 60 GiB in `limits.memory`, also fine. But the possible use is 20 + 24 = 44 GiB on a node with 30.

If `team-a` uses its limits, the kubelet detects memory pressure. It evicts pods that are above their request first, so pods of `team-a` go. That is fair. Still, `team-b` notices: the node gets a `NoSchedule` taint, so its own replacements must go elsewhere. And if memory runs out faster than the kubelet reacts, the kernel chooses a victim. `team-b`'s pods are the last candidates if they are `Guaranteed`, which needs equal requests and limits for CPU too.

With the ratio of 2, a limit of 2 GiB needs a request of at least 1 GiB. The 12 pods then request 12 GiB. Together with 20 GiB this exceeds 30 GiB, so the scheduler places only 10 of them here. The worst case falls from 44 to 40 GiB. Only a ratio of 1 removes the overcommitment.

### Example 4: shares in API Priority and Fairness

The server's concurrency is the sum of two flags. With the defaults of the API server this is 400 + 200 = 600 seats, per API server. The default pools have these shares: `system` 30, `node-high` 40, `leader-election` 10, `workload-high` 40, `workload-low` 100, `global-default` 20 and `catch-all` 5. The sum is 245. The nominal seats are `ceil(600 x shares / sum)`.

| Pool | Before, sum 245 | With `tenants` (30), sum 275 |
|---|---|---|
| `workload-low` | ceil(244.9) = 245 | ceil(218.2) = 219 |
| `global-default` | ceil(49.0) = 49 | ceil(43.6) = 44 |
| `tenants` | none | ceil(65.5) = 66 |

`tenants` may lend 50%, so it can shrink to 33 seats when idle. It may borrow 100% of its nominal value, so it can grow to 132 if others have seats to lend. Your platform controllers in `workload-low` no longer compete with tenants. The price is that every other pool shrank by about 11%.

If 20 tenants send as much as they can, each gets about 66 / 20 = 3.3 seats of the nominal amount. A tenant with fifty service accounts gets no more than one with a single account, because each has exactly one FlowSchema and so one flow.

### Example 5: how full can etcd get?

The quota allows 100 ConfigMaps and 100 Secrets. Each may hold up to 1 MiB. That is 200 MiB per tenant in the worst case, before old revisions are compacted. etcd's default size limit is 2 GiB, and its documentation suggests 8 GiB as the maximum for normal environments.

- At 2 GiB: 2,048 / 200 = 10 tenants could fill the database.
- At 8 GiB: 8,192 / 200 = 40 tenants.

When the limit is reached, etcd accepts only reads and deletes, and the whole cluster can no longer be changed. Nobody will reach this by accident with ConfigMaps. With custom resources without a `count/` entry it happens more easily. Alert on the database size ([[02 - etcd for Kubernetes - Data, Sizing and Operations]]).

## Good practice

- **Documented: give each workload its own namespace where you can,** even within one tenant. Each then has its own identity and policy.
- **Documented: restrict who can change the quota,** and start the network with a default-deny plus DNS.
- **Documented: do not use an empty `namespaceSelector`** to allow traffic between namespaces.
- **Documented: use dynamic provisioning,** and the reclaim policy `Delete` for shared classes.
- **Rule of thumb: create tenants from one template** in version control, never by hand. The dangerous tenant is the one whose namespace lacks one object. Test it by listing all tenant namespaces without a NetworkPolicy or a quota.
- **Rule of thumb: forbid workloads in namespaces without the tenant label,** except a fixed list. The policies here match by label, so a namespace without it has no rules. Only administrators can create namespaces, but administrators forget.
- **Rule of thumb: test as the tenant.** Use `kubectl auth can-i --list` with impersonation, and try the rows of example 1 in a test namespace after every change of the platform.
- **Rule of thumb: keep the sum of memory requests in all quotas below the cluster's capacity minus one node.** If you oversubscribe on purpose, tell the tenants. Test it by draining a node.
- **Rule of thumb: no shared accounts across tenants.** A pipeline or GitOps controller that deploys for all tenants with one powerful account connects them all. Let it act with one identity per tenant.
- **Rule of thumb: offer a way to ask for more.** Tenants without a legal path for a new network rule or a larger quota build an illegal one.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Traffic between tenants works in spite of a default-deny | The network plugin does not enforce policies, or a tenant added an allow rule | Test with a real connection. Restrict who writes policies |
| All DNS lookups fail in a new tenant namespace | Default-deny without a DNS rule, or a node-local DNS cache on the host network | Add the DNS rule, or a rule for the cache address |
| The tenant's Deployment has no pods, and `kubectl apply` reported success | Quota, LimitRange, Pod Security or a policy refuses the Pods | Read the events of the ReplicaSet |
| `status unknown for quota` directly after creating a tenant | The quota controller has not calculated yet | Retry. If it stays, check `kube-controller-manager` |
| Pods of one tenant disappear when another deploys | Preemption by a higher priority class | Restrict classes. Look for `Preempted` events |
| A tenant's pods run on another tenant's nodes | Taint without a rule for tolerations, a rule for `CREATE` only, or `nodeName` | Use all rules of `tenant-pods` |
| A tenant's pods run outside their own nodes | Toleration without a node selector | Demand the selector |
| A tenant namespace hangs in `Terminating` | An admission rule refuses the deletions of the namespace controller, or a finalizer waits | Exempt the controller. Read the namespace's conditions |
| A new operator breaks other tenants | Its definitions or webhooks are cluster-scoped | Install operators as a platform service, or use a virtual control plane |
| All tenants are slow, and nodes are idle | API server, etcd or webhook latency | See the metrics below |
| A tenant sees other tenants' logs | The log store has no tenants, or trusts a header from the client | Set the tenant in a trusted proxy |

## Debugging

### Is this namespace a complete tenant?

```bash
kubectl get namespaces -L example.com/tenant,pod-security.kubernetes.io/enforce
kubectl get resourcequota,limitrange,networkpolicy,rolebinding -n team-a
kubectl auth can-i --list -n team-a --as=jane --as-group=oidc:team-a-developers
```

The third command needs the right to impersonate. Add `--as-group=system:authenticated` to include the rights of every logged-in user. Then look in the other direction: which ClusterRoleBindings mention a tenant's group, or a service account of a tenant namespace? The answer should be none.

### Who is the noisy neighbour?

| Place | Question | Where to look |
|---|---|---|
| Node | Who uses more than it requested? | `kubectl top pods -A`, compared with the requests. Events with the reason `Evicted` |
| Capacity | Whose pods arrived when mine became `Pending`? | `kubectl describe quota -A`, events with the reason `Preempted` |
| API server, by pool | Which FlowSchema is queued or refused? | `apiserver_flowcontrol_current_inqueue_requests`, `apiserver_flowcontrol_rejected_requests_total` with the labels `flow_schema` and `priority_level` |
| API server, by user | Who sends the requests? | The audit log. The metrics have no user label. With one FlowSchema per tenant, the metrics name the tenant |
| etcd | Which kind of object grows? | The metric `apiserver_resource_objects` (alpha) by resource, then count by namespace |

[[02 - Metrics and Monitoring]] and [[03 - Events, Audit Logs and Tracing]] describe these sources.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| What APF classifies | "Multi-tenancy" says that it assigns a priority to certain pods | FlowSchemas match the user, group or service account and the request. A pod's priority plays no role. The page "API Priority and Fairness" describes it like this (`staging/src/k8s.io/api/flowcontrol/v1/types.go`) | A high PriorityClass does not make API calls faster |
| What a quota demands | "Multi-tenancy" says that with a quota each container needs requests and limits | Only the CPU and memory entries that the quota lists are demanded (`pkg/quota/v1/evaluator/core/pods.go`) | The quota above has no `limits.cpu`, so no CPU limit is needed |
| Bandwidth plugin | "Multi-tenancy" says that it creates an extended resource with requests and limits | Kubernetes contains no such resource. "Network Plugins" describes pod annotations, `kubernetes.io/ingress-bandwidth` and `kubernetes.io/egress-bandwidth` | You cannot put bandwidth into a quota |
| Private images on a node | "Admission Controllers" says that without `AlwaysPullImages` any pod can use an image that is present | The kubelet verifies credentials by default since v1.35, except for images it did not pull. The page "Images" says so (`KubeletEnsureSecretPulledImages`) | `AlwaysPullImages` is less necessary. Check images that were on the node before |
| Type of `PodNodeSelector` | "Admission Controllers": validating | It also merges the namespace's selector into the Pod (`plugin/pkg/admission/podnodeselector/admission.go`, `Admit`) | It changes Pods |

## Checklist

- [ ] I can say who my tenants are, whether they use the API, and whose code runs.
- [ ] Every tenant is created from one template, and the RoleBinding comes last.
- [ ] No tenant identity appears in a ClusterRoleBinding.
- [ ] Tenants cannot change Namespaces, ResourceQuotas or LimitRanges.
- [ ] Pod Security `restricted` is enforced, or exceptions are written down.
- [ ] Priority classes, tolerations, `nodeName` and `externalIPs` are restricted, on `CREATE` and, where it matters, `UPDATE`.
- [ ] Every tenant namespace has a default-deny, and I tested that the plugin enforces it.
- [ ] Quotas contain object counts, custom resources included, and zero for load balancers and node ports where they are not wanted.
- [ ] Dedicated nodes have a taint, a reserved label and an admission rule.
- [ ] Pre-created PersistentVolumes carry a `claimRef` with a namespace.
- [ ] Logs and metrics are separated by a trusted component.
- [ ] I have read the list of what a tenant can still affect, and accepted each row or closed it.
- [ ] I know which signal would make me move a tenant to its own control plane or cluster.

## Try it yourself

These exercises need a throwaway cluster that you can afford to break, with a network plugin that enforces NetworkPolicy.

1. **Be the tenant.** Goal: feel the boundary. Create two tenants from the setup in this file and work as a member of the first one. Try to disturb the second. Observe which attempts fail, at which stage, and where the error message appears.
2. **Remove one object.** Goal: learn what each control is for. Delete one object of the first tenant at a time and repeat your attempts. Observe which new attempt succeeds. Compare with the table of objects.
3. **Break a deletion.** Goal: understand controllers as clients of admission. Remove the exemption for `kube-system` from the network policy rule, delete a tenant namespace, and read its conditions. Then repair it.
4. **Make noise.** Goal: see fairness at work. Create a pool for tenants and send many list requests as one tenant. Observe the flow control metrics and the response times of another tenant.

## Sources

Kubernetes documentation, kubernetes.io:

- Multi-tenancy: `/docs/concepts/security/multi-tenancy/`
- Namespaces: `/docs/concepts/overview/working-with-objects/namespaces/`
- Resource Quotas: `/docs/concepts/policy/resource-quotas/`
- Limit Ranges: `/docs/concepts/policy/limit-range/`
- Process ID Limits And Reservations: `/docs/concepts/policy/pid-limiting/`
- API Priority and Fairness: `/docs/concepts/cluster-administration/flow-control/`
- Assigning Pods to Nodes, with node isolation and restriction: `/docs/concepts/scheduling-eviction/assign-pod-node/`
- Taints and Tolerations: `/docs/concepts/scheduling-eviction/taint-and-toleration/`
- Pod Priority and Preemption: `/docs/concepts/scheduling-eviction/pod-priority-preemption/`
- Network Policies: `/docs/concepts/services-networking/network-policies/`
- Network Plugins: `/docs/concepts/extend-kubernetes/compute-storage-net/network-plugins/`
- Persistent Volumes, with reserving a PersistentVolume: `/docs/concepts/storage/persistent-volumes/`
- Images, with pull credential verification: `/docs/concepts/containers/images/`
- ConfigMaps and Secrets (size limits): `/docs/concepts/configuration/configmap/`, `/docs/concepts/configuration/secret/`
- Admission Controllers: `/docs/reference/access-authn-authz/admission-controllers/`
- Validating Admission Policy and Mutating Admission Policy: `/docs/reference/access-authn-authz/validating-admission-policy/`, `/docs/reference/access-authn-authz/mutating-admission-policy/`
- Role Based Access Control Good Practices: `/docs/concepts/security/rbac-good-practices/`
- Security Checklist: `/docs/concepts/security/security-checklist/`

Kubernetes Enhancement Proposals:

- KEP-1040 Priority and Fairness for API Server Requests
- KEP-279 Bounding Self-Labeling Kubelets

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `api/openapi-spec/swagger.json` (which kinds are cluster-scoped), `plugin/pkg/auth/authorizer/rbac/bootstrappolicy/policy.go`
- `staging/src/k8s.io/apiserver/pkg/admission/plugin/resourcequota/`, `pkg/quota/v1/evaluator/core/pods.go` and `services.go`, `pkg/quota/v1/install/registry.go`
- `plugin/pkg/admission/priority/admission.go`, `plugin/pkg/admission/podnodeselector/admission.go`, `plugin/pkg/admission/eventratelimit/`
- `staging/src/k8s.io/apiserver/pkg/apis/flowcontrol/bootstrap/default.go`, `staging/src/k8s.io/apiserver/pkg/util/flowcontrol/apf_controller.go`, `staging/src/k8s.io/apiserver/pkg/server/config.go`
- `staging/src/k8s.io/apiserver/pkg/endpoints/handlers/delete.go` (admission for each object of a collection delete), `pkg/controller/namespace/deletion/namespaced_resources_deleter.go`, `cmd/kubeadm/app/phases/controlplane/manifests.go`
- `pkg/apis/core/validation/validation.go` (`ValidatePodUpdate`), `pkg/kubelet/lifecycle/predicate.go`
- `pkg/controller/volume/persistentvolume/pv_controller.go` (`syncUnboundClaim`, `checkVolumeSatisfyClaim`)
- `pkg/controller/deployment/config/v1alpha1/defaults.go`, and the same file for `replicaset` and `job`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)

Other projects:

- the GitHub repository `loft-sh/vcluster` at tag v0.38.1, `chart/values.yaml` and `README.md`, and its documentation in `loft-sh/vcluster-docs` for version 0.38.0 (commit of 2026-12-23): `overview/architecture.mdx`, `overview/isolation.mdx`, `overview/oss-vs-free.mdx`, `deploy/security/shared-nodes-hardening.mdx`
- the GitHub repository `clastix/kamaji` at tag 26.12.4-edge: `docs/content/concepts/`, `docs/content/reference/versioning.md`, `internal/upgrade/kubeadm_version.go`
- the GitHub repository `projectcapsule/capsule` at tag v0.16.1 with its release notes, and its documentation in `projectcapsule/website` (commit of 2026-12-15)
- the GitHub repository `kubernetes-retired/hierarchical-namespaces`, state and releases read 2026-12-28
- the GitHub repositories `kubernetes-retired/multi-tenancy` (`benchmarks/README.md`) and `kubernetes-retired/cluster-api-provider-nested`, state read 2026-12-28, and `kubernetes/community`, `archive/wg-multitenancy/README.md` (commit of 2026-12-23)
- the GitHub repositories `k0sproject/k0smotron` and `openshift/hypershift`, descriptions read 2026-12-28
- Prometheus documentation, Security model (the GitHub repository `prometheus/docs`, `docs/operating/security.md`), read 2026-12-28
- Grafana Loki documentation, Manage tenant isolation (the GitHub repository `grafana/loki`, `docs/sources/operations/multi-tenancy.md`), read 2026-12-28
- etcd v3.7 documentation, System limits and Maintenance (`etcd.io/docs/v3.7/`), read 2026-12-28

## Self-check questions

1. Every tenant namespace has a default-deny NetworkPolicy, and tenants have the role `edit`. Tenant A adds a policy that allows everything. Which protection is lost, and is tenant B now reachable?
2. A tenant has a quota of 40 GiB for memory requests and uses 10. Can it still harm the memory of its neighbours?
3. You protect dedicated nodes with a taint and a policy that checks tolerations on `CREATE`. Name two ways in which a pod can still get onto these nodes.
4. Why does the setup set the label for the node pool under `node-restriction.kubernetes.io/`?
5. A tenant runs one hundred service accounts and floods the API server. Does the default APF configuration treat the other tenants fairly?
6. A tenant gets a virtual cluster on shared nodes and creates a strict quota and network policy inside it. Whom do these protect?
7. Two teams need different versions of the same operator, with incompatible definitions. Which models solve this, and why does RBAC not help?
8. Your admission policy forbids everyone except `platform-admins` to delete NetworkPolicies in tenant namespaces. What breaks?

> [!success]- Answers
> 1. A's egress restriction and its own ingress protection are lost, because policies only add permissions. B stays protected by the default-deny in its own namespace, which A cannot change.
> 2. Yes. The quota limits sums of requests and limits in the namespace. On a single node, the tenant's pods can use memory above their requests up to their limits and bring the node under memory pressure.
> 3. A toleration added to an unscheduled Pod with an update, and `spec.nodeName`, which skips the scheduler. The kubelet then checks only `NoExecute` taints.
> 4. Because `NodeRestriction` forbids kubelets to set such labels. With an ordinary label, a compromised node could declare itself part of the pool and attract the tenant's pods.
> 5. Not per tenant. The FlowSchema `service-accounts` makes one flow per user, so this tenant has one hundred flows. One FlowSchema per tenant without a distinguisher gives each tenant one flow.
> 6. Only the tenant itself. It can change them at any time. What protects the others must be set on the host namespace, by the platform team.
> 7. A virtual or hosted control plane, or separate clusters. CustomResourceDefinitions are cluster-scoped and exist once per API server. RBAC decides who may use them, not how many exist.
> 8. Deleting a tenant namespace. The namespace controller deletes the contents and is refused, so the namespace stays in `Terminating`. Exempt the controller's identity.

**Next:** [[12 - Cluster Hardening and Benchmarks]]
