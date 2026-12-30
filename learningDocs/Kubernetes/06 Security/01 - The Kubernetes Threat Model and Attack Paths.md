#kubernetes #security

# The Kubernetes Threat Model and Attack Paths

> [!abstract] What you will learn
> - What an attacker wants from a cluster, and which kinds of attacker to plan for.
> - Where the trust boundaries are, and which of them Kubernetes treats as strong or weak.
> - The well-known escalation paths, each with the boundary it crosses, the design reason it exists, the control that closes it, and how to detect it.
> - What a compromised node can and cannot do, checked against the code of the Node authorizer and the `NodeRestriction` plugin.
> - What the published third-party audits found, and how to use the MITRE ATT&CK containers matrix.
> - How Kubernetes vulnerabilities are reported, fixed and announced, and how to follow the announcements.
> - Which file of this part explains each control in depth.

## Summary

A threat model answers four questions: what is worth protecting, who might attack it, where trust changes hands, and what stops an attacker at each of those places. This file does that for a Kubernetes cluster. It is the map for the Security part. It names each control and links to the file that explains it.

Five ideas carry most of the weight:

1. **The API server is the main gate, but not the only one.** Authentication, authorization, admission and audit all live there. The kubelet API, etcd, the static pod directory and the container runtime socket are other ways in, and they do not pass through those checks.
2. **Creating a Pod is a powerful permission.** It implies the use of the Secrets, ConfigMaps, volumes and service accounts of the namespace. Without a pod security policy it also implies access to the nodes.
3. **A namespace is a boundary between tenants only if you make it one. Inside a namespace, boundaries are weak.**
4. **A compromised node should cost you that node and what runs on it, not the cluster.** The Node authorizer and `NodeRestriction` exist for this. A pod with powerful credentials on that node undoes their work.
5. **Attacks are chains.** Each step uses a credential or a permission gained in the step before. You do not have to stop every step. You have to break every chain somewhere, and notice when one is being built.

This file describes Kubernetes v1.38.0. It is written for defenders. It explains mechanisms and controls, and it leaves out the steps an attacker would take.

## What is at stake, and who attacks

### Assets

The 2022 audit by NCC Group listed the assets of a cluster. The first two columns follow that report; the last column is my summary of where the asset lives.

| Asset | Example | Where it is exposed |
|---|---|---|
| Application data | Customer records | Volumes, databases, traffic between pods |
| Application secrets | Database passwords, API keys, service account tokens | Secret objects, etcd and its backups, node memory, container environments |
| Internal infrastructure | Nodes, control plane | Kubelet, runtime, control plane machines |
| Organizational resources outside the cluster | Cloud account, code repositories | Cloud instance credentials, tokens held by delivery tools |
| Intellectual property | Source code, private images | Registry, image cache on nodes |
| Service availability | The application stays up | Everything above |

Compute capacity is an asset too. The MITRE matrix described below lists "Compute Hijacking", the use of someone else's machines for the attacker's own work.

### Actors

The 2019 threat model by Trail of Bits and Atredis defined three hostile actors, and they are still a good starting set:

| Actor | Starts from | Typical first goal |
|---|---|---|
| External attacker | The network, with no credentials | A flaw in an exposed application, or an exposed management endpoint |
| Internal attacker | Inside a container, after crossing one boundary | A credential that reaches further than the container |
| Malicious internal user, or stolen user credentials | A valid identity | More permissions than the identity should have |

I add a fourth, because the documentation gives it a whole lifecycle phase ("Distribute"): an attacker in the **supply chain**, who changes an image, a chart or a pipeline and lets you deploy the result yourself.

## Trust boundaries

A trust boundary is a place where data or control passes between parts that trust each other to a different degree. A control belongs at every such place.

```mermaid
flowchart TB
  NET["Internet and corporate network"]
  SUP["Registry and delivery pipeline"]
  CLOUD["Cloud account and metadata service"]
  subgraph CP["Control plane"]
    API["kube-apiserver"]
    CM["controllers and scheduler"]
    ETCD[("etcd")]
  end
  subgraph N["Node"]
    K["kubelet"]
    R["container runtime"]
    subgraph P["Pod"]
      C["container"]
    end
  end
  NET -- "1: user credentials" --> API
  NET -- "2: application traffic" --> C
  SUP -- "3: manifests" --> API
  SUP -- "4: images" --> R
  CM -- "5: controller identities" --> API
  API -- "6: client certificate" --> ETCD
  K -- "7: node identity" --> API
  API -- "8: kubelet API" --> K
  K --> R
  C -- "9: service account token" --> API
  C -- "10: kernel, host files, sockets" --> N
  C -- "11: link-local network" --> CLOUD
```

| # | Boundary | What normally enforces it | In depth |
|---|---|---|---|
| 1 | Outside to API server | TLS, authentication, authorization, admission | [[02 - Authentication]], [[03 - Authorization and RBAC]], [[05 - Admission Control, Webhooks and CEL Policies]] |
| 2 | Outside to application | The application itself, Ingress or Gateway, network policy | [[08 - Ingress]], [[09 - The Gateway API]], [[10 - Network Policies]] |
| 3, 4 | Supply chain to cluster | Pipeline permissions, digests, signatures, admission policy | [[09 - Image and Supply Chain Security]] |
| 5 | Controllers to API server | One identity per controller, RBAC | [[04 - The Built-in Controllers and the Cloud Controller Manager]] |
| 6 | API server to etcd | Mutual TLS, network isolation, encryption at rest | [[08 - Secrets Management and Encryption at Rest]], [[02 - etcd for Kubernetes - Data, Sizing and Operations]] |
| 7 | Node to API server | Node authorizer and `NodeRestriction` | This file and [[03 - Authorization and RBAC]] |
| 8 | API server and others to kubelet | Kubelet authentication and authorization | [[12 - Cluster Hardening and Benchmarks]] |
| 9 | Pod to API server | Bound service account tokens, RBAC | [[04 - Service Accounts and Workload Identity]] |
| 10 | Container to node | Linux isolation, Pod Security Standards | [[06 - Pod Security - Security Contexts and Pod Security Standards]], [[07 - Sandboxing and Runtime Security]] |
| 11 | Pod to cloud account | Egress policy, narrow instance credentials, workload identity | [[04 - Service Accounts and Workload Identity]] |

TLS (Transport Layer Security) encrypts a connection and proves identities with certificates. RBAC (role-based access control) grants permissions through roles and bindings.

### How strong is each boundary?

This ranking is mine. Each statement in the last column is documented.

| Boundary | Strength | Reason |
|---|---|---|
| Cluster to cluster | Strong, if they share no credentials or certificate authority | CVE-2020-8559 was rated higher when clusters shared both |
| Node to cluster | Medium | Node identities are limited by design, but pods on the node bring their own identities |
| Namespace to namespace | Medium, only after configuration | RBAC is scoped by namespace. By default there is no pod security enforcement and no network isolation |
| Container to node | Medium | All containers share the host's kernel. Privileged settings remove most of the isolation |
| Pod to pod in one namespace | Weak | RBAC Good Practices: "boundaries within a namespace should be considered weak" |
| Client to etcd | None, once a client is authenticated | API Server Bypass Risks: any certificate that etcd trusts for client access can give full access |

[[11 - Multi-Tenancy]] turns this into a choice between namespaces, virtual control planes and separate clusters.

### What bypasses the API server's controls

The checks in the API server protect only requests that go through the API server. The documentation page "API Server Bypass Risks" lists four ways around it. They matter twice, because audit logging is bypassed along with admission.

| Way in | What it gives | What it bypasses |
|---|---|---|
| Static pod manifests, read by the kubelet from a directory or a URL | Pods on that node, including `hostPath` mounts. A static pod cannot reference API objects such as Secrets | Admission. If admission rejects the mirror pod, the pod still runs |
| The kubelet API, usually TCP port 10250 | Pod information, logs, command execution in the node's containers | Admission, and audit logging in the API server |
| The etcd API, TCP port 2379 | Read or write of all cluster data | Authentication, authorization, admission and audit of the API server |
| The container runtime socket | Control of all containers on the node | Everything in the API |

A mirror pod is the read-only copy of a static pod that the kubelet creates in the API so that you can see it.

## The escalation paths

```mermaid
flowchart LR
  APP["Code running in a container"] --> TOK["Service account token"]
  APP --> META["Cloud metadata service"]
  APP --> NODE["Node access"]
  USER["User credential"] --> CREATE["Permission to create workloads"]
  TOK --> CREATE
  TOK --> SEC["Read Secrets"]
  CREATE --> SEC
  CREATE --> NODE
  NODE --> TOK2["Tokens and Secrets of all pods on the node"]
  TOK2 --> ADMIN["Control of the cluster"]
  SEC --> ADMIN
  META --> CLOUD["Cloud account"]
  CLOUD --> ADMIN
```

Every arrow is a boundary crossing, and every one has a documented control. The sections below take them one at a time in a fixed form: **boundary**, **why the design allows it**, **control**, **detection**. Detection usually means the audit log, which records requests to the API server. If `--audit-policy-file` is not set, nothing is recorded ([[03 - Events, Audit Logs and Tracing]]).

### Creating workloads

- **Boundary:** from a user or service account to everything else in the same namespace.
- **Why the design allows it:** a Pod refers to Secrets, ConfigMaps, claims and a ServiceAccount by name, and the API does not ask whether the *author* of the Pod may read them. Controllers create most Pods, so a check of the requester would see the ReplicaSet controller and not the person who wrote the Deployment. PodSecurityPolicy, removed in v1.25, tried to authorize by requester or by the pod's service account, and KEP-2579 names that dual model as one reason for its failure. The authorization page therefore documents the consequence openly: whoever can create or edit workloads can mount any Secret in the namespace and act as any ServiceAccount in it.
- **Control:** treat `create`, `update` and `patch` on Pods and on every workload kind as access to the whole namespace. Separate different levels of trust into different namespaces. Keep powerful service accounts out of namespaces where ordinary users deploy ([[03 - Authorization and RBAC]]).
- **Detection:** audit events for the creation of workloads by unexpected users, and for Pods whose `spec.serviceAccountName` is not the one that the application normally uses.

The same reasoning applies to custom resources. If an operator creates Pods from a custom resource, permission to write that resource is permission to create those Pods. The authorization page warns about this explicitly.

### From a pod to the node

- **Boundary:** container to host.
- **Why the design allows it:** a container is an ordinary Linux process with restrictions ([[02 - Containers from First Principles]]). Some workloads, such as network and storage plugins, must manage the host, so the Pod API offers fields that remove the restrictions one by one. These fields are features, not faults. The danger is that anyone who may create Pods may set them, unless admission says no.
- **Control:** Pod Security Admission, which compares Pods with the Pod Security Standards. It is compiled in and enabled by default, but a namespace without labels gets the level `privileged`, which restricts nothing. Label every namespace with `baseline` or `restricted` ([[06 - Pod Security - Security Contexts and Pod Security Standards]]). For untrusted code, add a sandboxed runtime or user namespaces ([[07 - Sandboxing and Runtime Security]]). Keep kernels and runtimes patched, because a kernel flaw crosses this boundary even from a restricted pod.
- **Detection:** the `audit` and `warn` modes of Pod Security Admission report Pods that violate a level. On the node, runtime detection tools watch for unexpected processes, mounts and privilege changes.

| Setting | What it removes | `baseline` | `restricted` |
|---|---|---|---|
| `privileged: true` | Most of the isolation: all capabilities, and seccomp, AppArmor and SELinux confinement are overridden | Forbidden | Forbidden |
| `hostPath` volume | The separate filesystem. It can expose kubelet credentials or the runtime socket | Forbidden | Forbidden |
| `hostPID`, `hostIPC`, `hostNetwork` | The separate process, IPC or network view | Forbidden | Forbidden |
| Added capabilities | Parts of the limit on root | Only a short list | Only `NET_BIND_SERVICE` |
| Running as root | One layer of defence if the process gets out | Allowed | Forbidden |

A capability is one slice of the power of the root user. IPC is inter-process communication. Seccomp filters system calls, and AppArmor and SELinux are kernel access control systems.

> [!warning] PersistentVolumes can carry a hostPath
> A user who can create PersistentVolume objects can create one of type `hostPath`. Pod Security Standards look at the Pod, and the Pod names only a claim. The 2019 audit reported this as its finding 1 (against PodSecurityPolicy), and RBAC Good Practices documents it as a current risk. Only administrators and provisioners should be able to create PersistentVolumes ([[02 - Persistent Volumes, Claims and Storage Classes]]).

### From a node to the cluster

- **Boundary:** node to API server, and through it to other nodes.
- **Why the design allows it:** a kubelet must read the Secrets of its pods, request tokens for them and report their status. Somebody with root on the node can use the kubelet's identity to do the same.
- **Control:** the Node authorizer together with the `NodeRestriction` admission plugin, explained in the next main section. Limit the number of nodes that run powerful pods, and keep those pods away from untrusted ones with taints or affinity. Use labels with the prefix `node-restriction.kubernetes.io/` for isolation.
- **Detection:** in the audit log, requests by `system:node:<name>` that a kubelet does not normally make, especially those that are denied. A `Forbidden` answer to a node identity is rare in a healthy cluster (rule of thumb: baseline it first).

### Reading Secrets

- **Boundary:** from any identity with read access to every system for which a Secret holds a credential.
- **Why the design allows it:** a Secret is an ordinary API object whose values are base64-encoded, and base64 is an encoding, not encryption. `get`, `list` and `watch` all return the full content. There is no "list the names only" permission. By default Secrets are also stored unencrypted in etcd.
- **Control:** grant `list` and `watch` on Secrets only to the most privileged system components, and `get` only where needed, by name if possible. Encrypt at rest, preferably with an external key service. Prefer short-lived credentials ([[08 - Secrets Management and Encryption at Rest]]).
- **Detection:** audit reads of Secrets at level `Metadata`, so that the log itself does not become a copy of the Secrets. The documentation suggests an alert when one user reads many Secrets at the same time.

There are four places to read a Secret, and each needs its own control: the API (RBAC), etcd and its backups (encryption at rest), the node (node isolation), and a Pod that mounts it (control over who creates Pods).

### Stealing a service account token

- **Boundary:** from code in one container to the API server, with the permissions of the pod.
- **Why the design allows it:** a workload that talks to the API needs a credential it can read, so an attacker who runs code in the container can read it too. By default the token is mounted into every Pod, even if the application never uses it.
- **Control:** set `automountServiceAccountToken: false` where no API access is needed. Give each application its own ServiceAccount with minimal permissions. Use bound tokens, which carry an audience, an expiry and a reference to the Pod, instead of the older Secret-based tokens, which never expire ([[04 - Service Accounts and Workload Identity]]).
- **Detection:** the audit event contains the username, the source addresses and, in `user.extra`, the pod name and a credential ID. A token used from an address outside the cluster, or for API calls that the application never makes, is a strong signal.

A bound token stops working when its Pod is gone. That makes deleting the Pod the documented way to revoke it. It is also the reason why "tokens last an hour" is only half true; the second worked example shows the numbers.

### Escalating through RBAC and identity APIs

RBAC prevents users from granting permissions they do not have. A few permissions step around that rule by design, because administrators and controllers need them. RBAC Good Practices lists them:

| Permission | Why it is powerful |
|---|---|
| `escalate` on roles, `bind` on roles | Exempts the user from the check that prevents granting more than one has |
| `impersonate` on users, groups or service accounts | Acts as another identity |
| `create` on `serviceaccounts/token` | Issues tokens for existing service accounts |
| `create` on CertificateSigningRequests, plus `update` on their approval, for the signer `kubernetes.io/kube-apiserver-client` | Issues client certificates with names of the user's choice |
| `patch` on a namespace | Can change its Pod Security labels, or labels that network policies trust |
| Write access to webhook configurations | Reads, and for mutating webhooks changes, every object admitted |
| `create` on PersistentVolumes | Reaches host filesystems, as described above |
| `get` on `nodes/proxy` | Reaches the kubelet API, including command execution |

- **Boundary:** from a limited identity to a stronger one.
- **Control:** grant none of these to people or workloads as part of a general role. Avoid wildcards, because they include resource types that do not exist yet. Keep the group `system:masters` for emergencies only: its members bypass RBAC and authorization webhooks, and removing bindings does not take the access away. The plugin `CertificateSubjectRestriction`, on by default, rejects certificate requests for that group.
- **Detection:** audit every write to roles, bindings, webhook configurations and certificate approvals with its request body. These are rare and always worth reading.

Note also what cannot be undone: Kubernetes cannot revoke a single client certificate. A stolen one works until it expires, or until the certificate authority is replaced ([[02 - Authentication]], [[03 - Cluster PKI and Certificates]]).

### Getting around admission

- **Boundary:** from "may create objects" to "may create objects that policy forbids".
- **Why the design allows it:** admission is a chain of independent checks, and dynamic checks are themselves API objects. The documentation names two gaps: policies are not active until they have been loaded, and webhook configurations are not themselves subject to webhooks, which avoids circular dependencies.
- **Control:** SIG Security published a threat model for admission control. Its main points: fail closed for security policies, control who can change webhook configurations, review exempted namespaces, cover every variant of a resource (for example init containers as well as containers), and authenticate the callers of a webhook. A newer option closes both documented gaps: since v1.37, manifest-based admission control (`ManifestBasedAdmissionControlConfig`, beta, on by default) can load policies from files on the control plane, where no API user can change them ([[05 - Admission Control, Webhooks and CEL Policies]], [[10 - Policy Engines - Kyverno and Gatekeeper]]).
- **Detection:** audit changes to `admissionregistration.k8s.io` objects and to namespace labels. Compare what is running with policy by means of background scans, since admission checks only new writes. On nodes, watch the static pod directory, because static pods run whether or not admission accepts the mirror pod.

> [!info] Failing closed has a price
> A webhook with `failurePolicy: Fail` that is down blocks every request it matches. Security and availability pull in opposite directions here. Built-in checks such as Pod Security Admission and ValidatingAdmissionPolicy run inside the API server, so they do not depend on a separate service being up.

### An exposed kubelet

- **Boundary:** network to node.
- **Why the design allows it:** the API server needs the kubelet for logs, `exec` and port forwarding, so the kubelet serves an HTTPS API. Its command line defaults are open: anonymous requests are accepted, the authorization mode is `AlwaysAllow`, and the flag `--read-only-port` defaults to 10255. The configuration file has safe defaults: no anonymous access, authorization mode `Webhook`, and no read-only port.
- **Control:** use a configuration file and verify those three settings. Restrict port 10250 at the network level. Do not grant `nodes/proxy`. Since v1.36 fine-grained kubelet authorization (`KubeletFineGrainedAuthz`) is stable, so a monitoring agent can get `nodes/metrics`, `nodes/stats` or `nodes/pods` instead ([[12 - Cluster Hardening and Benchmarks]]).
- **Detection:** direct calls do not appear in the API server's audit log. Use network flow logs for connections to port 10250 from anything other than the API server and your monitoring. Requests through the API server do appear, as `nodes` with subresource `proxy`.

> [!warning] Read access to nodes/proxy is not read-only
> Some kubelet endpoints that run commands use WebSocket connections, which begin with an HTTP `GET`. The kubelet authorizes them with the verb `get`. The documentation therefore states that `get` on `nodes/proxy` allows command execution in any container on the node. The 2022 audit had already reported that `nodes/proxy` gives more power than administrators expect.

### An exposed etcd

- **Boundary:** network, or any holder of an etcd client certificate, to the complete cluster state.
- **Why the design allows it:** Kubernetes uses etcd as a private database behind the API server, so all policy lives in the API server. etcd has an authorization feature, but the documentation says there is no widely accepted implementation of it for this use. Write access is described as equivalent to root on the whole cluster, and read access as a quick route to the same end.
- **Control:** a certificate authority used only for etcd, mutual TLS, a firewall that admits only the API servers and the backup tool, and encrypted backups. Certificates for health checks need the same care, because they usually give full access as well. Encryption at rest protects the stored data and the backups. It does not protect against somebody who controls the API server host, if the key is stored there.
- **Detection:** nothing in the API server records direct access. Monitor connections to ports 2379 and 2380, and access to certificate files and backup storage.

### Requests to cloud metadata services

- **Boundary:** pod to cloud account, or pod to node identity.
- **Why the design allows it:** clouds give each machine a local metadata service, commonly at the link-local address `169.254.169.254`. It trusts callers because they are on the machine. A pod is on the machine too, and the documentation states that these services are reachable from pods by default and can contain cloud credentials for the node or data used to provision the kubelet. The attacker does not need to run code in the pod. A flaw that makes an application fetch a URL chosen by the attacker is enough. This is called server-side request forgery (SSRF).
- **Control:** give instance credentials few permissions, block the address with an egress network policy or a provider setting, do not deliver secrets through provisioning data, and give pods their own cloud identity ([[04 - Service Accounts and Workload Identity]]). Remember that the API leaves the effect of network policy on `hostNetwork` pods undefined, and most plugins ignore such pods ([[10 - Network Policies]]). For what each cloud offers, see [[01 - EKS - What Differs]] and [[03 - GKE and AKS - What Differs]].
- **Detection:** the cloud provider's own audit log, for node credentials used from unusual places or for unusual calls. Network flow logs, for pods that contact the address.

Request forgery can also aim at the control plane, because the API server and the controller manager make requests on behalf of users. CVE-2020-8555 is the published example: certain volume types and StorageClasses could make `kube-controller-manager` send requests from the control plane's network. Defend by patching, by limiting who may create StorageClasses, Nodes and webhook configurations, and by restricting the outbound traffic of the control plane.

### Images and the delivery pipeline

- **Boundary:** registry, build system and Git repository to every node.
- **Why the design allows it:** Kubernetes runs the image that the manifest names. It does not check who built it. A tag can be moved to another image at any time. A delivery tool needs write access to the cluster, so its credentials are worth as much as those permissions.
- **Control:** refer to images by digest, or verify signatures at admission. Limit who can push to the registry. Scan images. Give the pipeline a namespace-scoped identity instead of cluster administration ([[09 - Image and Supply Chain Security]], [[03 - GitOps and Progressive Delivery]]).
- **Detection:** images from unknown registries or without a digest in Pod specs, a digest that changes under the same tag, and API writes by the pipeline's identity outside a deployment.

Add-ons deserve the same suspicion. The 2026 Shielder report recommends stricter control of third-party implementations, because drivers and providers are often installed with high privileges and reviewed less than Kubernetes itself. "Securing a Cluster" advises reviewing the permissions that every extension asks for.

## What a compromised node can and cannot do

This boundary deserves detail, because the outcome depends on configuration. KEP-1314 states the goal of node isolation: prevent a compromised node from compromising the whole cluster. Two components work together, and neither is enough alone.

- The **Node authorizer** decides *whether* a request is allowed. It keeps a graph of relations: node, pods bound to it, and the objects those pods refer to. A node may read an object only if a path exists from the object to the node.
- **`NodeRestriction`** is an admission plugin. It sees the *content* of a write, which an authorizer does not. The authorizer therefore allows, for example, `create` on Pods in general, and the plugin narrows it.

Both identify a kubelet by the username `system:node:<nodeName>` *and* the group `system:nodes`. A kubelet with any other identity is not restricted by them.

The following table is derived from `plugin/pkg/auth/authorizer/node/node_authorizer.go` and `plugin/pkg/admission/noderestriction/admission.go` at v1.38.0.

| Object | What a node identity may do | Enforced by |
|---|---|---|
| Secrets, ConfigMaps | Read single objects, by name, that a pod on this node refers to. Never all Secrets, not even in one namespace | Authorizer |
| PersistentVolumeClaims, PersistentVolumes, ResourceClaims, VolumeAttachments, ServiceAccounts | `get` of related objects only | Authorizer |
| Pods, reading | Pods bound to this node. A list or watch must use the field selector `spec.nodeName=<this node>` | Authorizer |
| Pods, creating | Only mirror pods, bound to this node, owned by its own Node object, with no reference to a ServiceAccount, Secret, ConfigMap or other API object | Plugin |
| Pods, deleting, evicting, writing status | Only pods bound to this node. A status write cannot change labels or resource claim statuses | Plugin |
| Node, reading | Its own Node object only | Authorizer |
| Node, writing | Its own object only. It cannot change its taints or owner references, or set restricted labels | Plugin |
| ServiceAccount tokens | Only for a ServiceAccount used by a pod on this node, and only bound to that pod, by name and UID | Both |
| Token audience | Only audiences that the pod's volumes or CSI drivers ask for, plus those granted through RBAC (`ServiceAccountNodeAudienceRestriction`, beta, on by default since v1.33) | Plugin |
| Pod certificates | Only for a pod on this node, its own ServiceAccount, and a signer that the pod asks for or RBAC grants | Plugin |
| Leases, CSINodes | Only the one with its own name | Both |
| Node certificates | For the two kubelet signers, only requests with its own name | Plugin |

CSI (Container Storage Interface) is the standard for storage drivers. A UID is the unique identifier of one object instance.

### Labels: why the prefix matters

A node reports some labels about itself. If workloads for sensitive data are attracted by a label that the node may set, a compromised node can attract them. KEP-279 describes this as the capture of dedicated workloads. The plugin therefore blocks labels under `kubernetes.io/` and `k8s.io/`, except a fixed list of standard labels and the prefixes `kubelet.kubernetes.io/` and `node.kubernetes.io/`.

Labels under your own domain are *not* blocked, so that existing registration flows keep working. A label such as `example.com/dedicated` is no protection against a compromised node. The label must be in the reserved space, for example `example.com.node-restriction.kubernetes.io/dedicated`. Taints are protected without a prefix, because a node may not change its own taints. A taint keeps other pods *off* a node, and a reserved label makes sure that sensitive pods go *only* to the right nodes. You usually need both ([[03 - Placement - Affinity, Taints and Topology Spread]]).

### What remains possible

The controls limit the kubelet's identity. They do not limit what is physically present on the machine. Somebody with root on a node still has:

- every Secret, ConfigMap and volume used by a pod on that node;
- the service account token of every pod on that node, with all its permissions;
- the traffic, memory and files of those pods;
- the ability to report false status for the node and its pods.

The second item decides the size of the incident. If one DaemonSet pod on each node may read all Secrets in the cluster, every node holds a token that may read all Secrets in the cluster, and the Node authorizer cannot help. **The real blast radius of a node is the union of the permissions of the pods it runs.**

> [!warning] Check that both parts are on
> `NodeRestriction` is not among the plugins that `kube-apiserver` enables by default. kubeadm enables it. The Node authorizer must also be in the authorization configuration. The old ClusterRole `system:node` includes read access to all Secrets, and it should not be bound to the group `system:nodes`. It exists only for clusters upgraded from versions before v1.8.

## Published reviews and catalogues

### Third-party audits

SIG Security (the special interest group for security in the Kubernetes project) coordinates external audits. The reports are public and are the best free reading on how professionals see the system. Every audit is a snapshot of one version.

| Published | Auditor and version | Scope | Findings |
|---|---|---|---|
| 2019 | Trail of Bits and Atredis Partners, v1.13.4 | Control plane and node components. It also produced a threat model and a white paper | 37: 5 high, 17 medium, 8 low, 7 informational |
| 2023 (tests in mid-2022) | NCC Group, v1.24 | Control plane and node components, Secrets Store CSI Driver | 19: 6 medium, 9 low, 4 informational |
| November 2026 (first version October 2025) | Shielder, through the Open Source Technology Improvement Fund, several commits | "Non-core" parts: among others Pod Security Admission, Cluster API, Windows components, Konnectivity, Image Builder, kOps | 19: 4 high, 5 medium, 7 low, 3 informational |

What a defender should take from them:

- **2019:** several findings were about defaults, for example seccomp being off by default and credentials added to containers by default. Seccomp is still off unless the pod or the kubelet asks for it, and the token is still mounted by default. Defaults favour compatibility, so hardening is your job. The report also observed that Kubernetes has no mechanism for certificate revocation.
- **2022:** the authors criticised the design more than the code. RBAC and NetworkPolicy can only add permissions, never deny. Access control is spread over separate mechanisms with no common view. The audit log did not show how a user had been authenticated. (Since then, events carry a credential ID for service account tokens and client certificates.)
- **2026:** the overall posture is "adequately mature" but uneven between components. The authors published while some findings were still open, by agreement with the Kubernetes Security Response Committee, and they recommend reading the mitigations for the components you use. One finding concerns the Pod Security Standards: they accept any AppArmor profile of type `Localhost`, so the protection is only as good as the profiles loaded on the node. Review those profiles, or restrict the field with your own policy.

> [!info] Where to find the 2026 report
> On 2026-12-28 the `security-audit-2025` folder of the SIG Security repository contained the auditor's *proposal*, not the report. The report is in Shielder's own repository of public reports.

### The MITRE ATT&CK containers matrix

MITRE ATT&CK is a public catalogue of techniques seen in real attacks. Techniques are grouped by tactic, meaning the attacker's goal at that moment. The containers matrix is the subset for containers and orchestrators. I read it on 2026-12-28 (last modified 2026-07-31; the site stated ATT&CK version 20.2). It has ten tactics. Older articles show a tactic called "Defense Evasion"; this version has "Stealth" and "Defense Impairment" instead.

Use it to check coverage: for each technique, can you name the control and the log that would show it? The mapping to controls below is mine.

| Tactic | Techniques to consider for Kubernetes | Path in this file |
|---|---|---|
| Initial Access | Exploit Public-Facing Application (T1190), External Remote Services (T1133), Valid Accounts (T1078) | Exposed application, API server or kubelet; stolen credentials |
| Execution | Container Administration Command (T1609), Deploy Container (T1610), Malicious Image (T1204.003) | `exec`, kubelet API, workload creation, supply chain |
| Persistence | Additional Container Cluster Roles (T1098.006), Container Orchestration Job (T1053.007), Implant Internal Image (T1525) | RBAC changes, CronJobs, registry |
| Privilege Escalation | Escape to Host (T1611), Exploitation for Privilege Escalation (T1068) | Pod to node |
| Stealth | Masquerading (T1036), Indicator Removal (T1070), Build Image on Host (T1612) | Names that look like system components, deleted logs |
| Defense Impairment | Disable or Modify Tools (T1685) | Changes to admission configuration and agents |
| Credential Access | Steal Application Access Token (T1528), Container API (T1552.007), Credentials In Files (T1552.001) | Tokens, Secrets |
| Discovery | Container and Resource Discovery (T1613), Permission Groups Discovery (T1069) | Unusual `list` requests and access reviews |
| Lateral Movement | Application Access Token (T1550.001) | Use of a stolen token |
| Impact | Resource Hijacking (T1496), Data Destruction (T1485), Endpoint Denial of Service (T1499) | Missing quotas, missing backups |

The containers matrix does not include the technique for cloud metadata services. ATT&CK has one, Cloud Instance Metadata API (T1552.005), but this matrix does not show it. If you run in a cloud, read the cloud matrices too.

## How Kubernetes handles vulnerabilities

### The process

The **Security Response Committee** (SRC) is a small group of volunteers, at most ten, that receives private reports and coordinates fixes. Its published process works like this:

1. **Report.** Through the bug bounty programme on HackerOne or by email to `security@kubernetes.io`. A committee member acknowledges the report within three working days.
2. **Fix team.** The lead brings in the engineers who own the code. Fixes for serious problems are developed in private.
3. **Rating.** The committee rates severity with CVSS (Common Vulnerability Scoring System, a score from 0 to 10) and its own guidelines, and assigns a CVE identifier (Common Vulnerabilities and Exposures, the public numbering system). The project can assign these itself.
4. **Early notice.** Distributors on a private list are told at least seven days before the planned disclosure, so that their updates are ready.
5. **Release and announcement.** Critical and high severity fixes typically get an extra release. Medium and low ones go into the next regular patch release. The announcement goes to the mailing lists, to Slack, to the public forum and to a GitHub issue.

A public disclosure date is negotiated with the reporter. For a problem with a simple mitigation, the documentation expects about seven days between report and disclosure.

### What to subscribe to

| Source | Use it for |
|---|---|
| Mailing list `kubernetes-security-announce` | The announcement itself. A person on call should receive it |
| The official CVE feed (JSON and RSS, beta since v1.27) | Automation. It is generated from GitHub issues with the label `official-cve-feed` |
| Your provider's security bulletins, for example those of GKE and AWS | Managed clusters. They say whether *your* control plane has been patched, and what you must do to nodes |
| The announcements of your CNI plugin, CSI drivers, ingress controller and runtime | Everything not maintained by the Kubernetes project. The official feed does not cover it |

The feed also contains subprojects, such as ingress-nginx and image-builder, so not every entry affects every cluster. Read three things in each entry: the affected component, the precondition ("Am I vulnerable?"), and the fixed versions.

Fixes are released only for supported versions, the three most recent minor versions. A cluster that is out of support stays vulnerable to everything found later ([[06 - Upgrades, Version Skew and API Deprecations]]).

### What past CVEs teach

All of these are in the official feed (copy updated 2026-12-28) and are fixed, except where noted. They are chosen because each one shows a boundary from this file.

| CVE | Boundary | What went wrong | Lesson |
|---|---|---|---|
| CVE-2026-126533 (high) | User to controller | A crafted owner reference could disclose the garbage collector's token. Affected up to v1.35.11, v1.36.7 and v1.37.3 | Controllers are powerful deputies. A flaw in one turns object creation into cluster access |
| CVE-2026-2270 (medium) | Namespace to namespace | Write access to StatefulSets and ControllerRevisions in one namespace could create a pod in another | The same pattern: a controller acts with more rights than the user |
| CVE-2025-5187 (medium) | Node to cluster | A node could have its own Node object deleted through an owner reference, then register again with different taints and labels | This is why the plugin now blocks changes to owner references |
| CVE-2024-10220 (high) | Pod to node | The `gitRepo` volume type could run commands on the host | Disable old features that you do not need |
| CVE-2021-25741 (high) | Pod to node | `subPath` mounts could reach host files without using `hostPath` | Forbidding `hostPath` is not a complete defence. Patch, and do not run as root |
| CVE-2020-8559 (medium) | Node to other nodes | A compromised node could redirect API server requests | Do not share credentials or certificate authorities between clusters |
| CVE-2020-8554 (medium, no patch) | Tenant to tenant | A user who can set `externalIPs` on a Service can intercept traffic | Some issues are design limits. Use the admission plugin `DenyServiceExternalIPs`, or policy |

"Confused deputy" is the name for the pattern in the first two rows: a trusted program is tricked into using its own permissions for somebody else.

## Worked examples

> [!info] These examples are illustrative
> They are derived from the documentation and the v1.38.0 source code. Clusters, names and counts are invented. Nothing was run or captured.

### Example 1: the blast radius of one node

A cluster has 20 nodes and 200 Secrets. Node `n7` runs these pods:

| Pod | Secrets it refers to | Permissions of its ServiceAccount |
|---|---|---|
| `shop/web` | 1 | None. No token mounted |
| `shop/orders` | 2 | `get` on one ConfigMap |
| `kube-system/log-agent` (DaemonSet) | 1 | Case A: `list` on Pods. Case B: also `list` on Secrets, cluster-wide |

Somebody gains root on `n7`. How many Secrets can they read?

- **Through the kubelet's identity:** 1 + 2 + 1 = 4 of 200, which is 2%. The Node authorizer finds no path from the other 196 to `n7`.
- **Case A:** the tokens on the node add no Secrets. The result stays at 4.
- **Case B:** the log agent's token can list all Secrets. The result is 200 of 200. Because the agent runs on all 20 nodes, the same is true for *every* node.

One RBAC rule moved the result from 2% to 100%, and `NodeRestriction` worked correctly the whole time. After an incident in case A you rotate 4 Secrets and rebuild a node. In case B you rotate everything.

### Example 2: how long does a stolen token work?

A token is copied out of the pod `shop/orders`. The token is the default one, added by the ServiceAccount admission plugin.

1. The kubelet requests a token for 3607 seconds, a little over an hour.
2. The API server flag `--service-account-extend-token-expiration` is `true` by default. For exactly this kind of token (bound to a pod, 3607 seconds, API server audience) the server issues a token that expires after 365 days. The purpose is to protect old clients that never re-read the file. The documentation of the flag says "up to 1 year".
3. The kubelet still replaces the file after about 48 minutes (80% of the requested lifetime), but the *old copy* is not cancelled.

So expiry alone does not save you. The binding to the pod does:

| Time | Event | Is the stolen token valid? |
|---|---|---|
| 0 s | The pod is deleted with a grace period of 30 s. `deletionTimestamp` is set to 30 s from now | Yes |
| About 5 s | The application exits, the kubelet confirms, and the Pod object is removed | No. The bound object no longer exists. The API server may still accept it for up to 10 s, because it caches a successful token check for that long ([[02 - Authentication]]) |
| 90 s (30 + 60), if the object still exists, for example because of a finalizer | 60 seconds after `deletionTimestamp` | No |

**Conclusion:** the response to a stolen pod token is to delete the pod, after you have saved the evidence. There is one gap. A service outside the cluster may check a token issued for its own audience offline, without asking the API server. Such a service accepts the token until it expires, even if the pod is gone.

When all clients re-read their token file, you can set the flag to `false`. The audit annotation `authentication.k8s.io/stale-token` marks requests by clients that still use a token beyond its original lifetime.

### Example 3: breaking a chain

A classic chain: a flaw in a public web application leads to the control of the cluster. The table lists the link, one control that breaks it, and one signal that shows it. Reading down the "control" column gives you a design, and reading down the "signal" column gives you an alerting plan.

| Link | A control that breaks it | A signal |
|---|---|---|
| 1. Code runs in the `web` container | Patching, a minimal image, a read-only root filesystem | Unexpected process in the container |
| 2. The pod's token is used | `automountServiceAccountToken: false` | API requests by `web`, which normally makes none |
| 3. The token is allowed to create Pods | Least-privilege RBAC | Workload created by a service account that never does so |
| 4. The new Pod asks for host access | Pod Security level `restricted` on the namespace | Request denied by Pod Security, in the audit log |
| 5. The node's identity is used against the API | Node authorizer and `NodeRestriction` | `Forbidden` for a `system:node:` user |
| 6. A powerful token is found on the node | Powerful pods on separate, tainted nodes | The token is used from an unusual address or for unusual verbs |

Controls 2, 3 and 4 cost very little, and each one alone stops this chain. With all of them in place, one mistake is not a disaster. This is called defence in depth.

## Good practice

- **Write down your own model.** Documented: "Cloud Native Security" recommends a threat model that identifies trust boundaries. Start with the boundary table above, delete what does not apply, and add your add-ons.
- **Enforce a Pod Security level in every namespace.** Documented (Security Checklist). Start with `baseline` enforced and `restricted` as a warning:

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: shop
  labels:
    pod-security.kubernetes.io/enforce: baseline
    pod-security.kubernetes.io/warn: restricted
    pod-security.kubernetes.io/audit: restricted
```

- **Give each level of trust its own namespace, and the highest levels their own nodes.** Documented (RBAC Good Practices, Security Checklist).
- **Enable `NodeRestriction` and the Node authorizer.** Documented ("Securing a Cluster").
- **Do not expose the API server, the kubelet or etcd to the internet.** Documented (Security Checklist). Managed clusters often have a public API endpoint by default.
- **Deny by default on the network, including the path to the metadata service.** Documented (Security Checklist).
- **Turn on audit logging and send it elsewhere.** Documented ("Securing a Cluster"): archive the audit file on a secure server. A log on a machine that the attacker controls proves nothing. The policy below is my starting point for the paths in this file. The first matching rule wins, so the rule that keeps Secret values out of the log comes first.

```yaml
# not-validated: configuration file for kube-apiserver, not an API object
apiVersion: audit.k8s.io/v1
kind: Policy
omitStages: ["RequestReceived"]
rules:
  - level: Metadata
    resources:
      - group: ""
        resources: ["secrets", "configmaps", "serviceaccounts/token"]
      - group: authentication.k8s.io
        resources: ["tokenreviews"]
  - level: Metadata
    resources:
      - group: ""
        resources: ["pods/exec", "pods/attach", "pods/portforward", "nodes/proxy"]
  - level: Request
    verbs: ["create", "update", "patch", "delete"]
    resources:
      - group: rbac.authorization.k8s.io
      - group: admissionregistration.k8s.io
      - group: certificates.k8s.io
      - group: ""
        resources: ["pods", "namespaces", "nodes", "persistentvolumes"]
  - level: Metadata
```

- **Rank service accounts by power and review the top of the list.** Rule of thumb: the ones that can read all Secrets, create Pods in any namespace, or change RBAC are administrators in practice. To test it, list all subjects with these permissions and ask who would notice if one were misused.
- **Rehearse the response.** Rule of thumb: decide in advance who may isolate a node, delete a pod, or rotate a certificate authority. To test it, run the exercise once with a harmless pod and measure the time.

## Failure modes

These are failures of the *defence*, which are quieter than failures of an application.

| Symptom | Cause | Fix |
|---|---|---|
| Privileged Pods start in a namespace that should be restricted | No Pod Security labels, only `warn` or `audit` set, or an exemption | Set `enforce`. Review the exemptions in the plugin's configuration |
| A user without access to Secrets has a Secret's value | The user can create Pods in that namespace | Separate namespaces. Restrict workload creation |
| Dedicated nodes hold sensitive pods, but a node with a wrong label received them too | The label is not under `node-restriction.kubernetes.io/`, or `NodeRestriction` is off | Use the reserved prefix, enable the plugin, add a taint |
| A kubelet reads objects that have nothing to do with its pods | Its identity is not in `system:nodes`, or `system:node` or another broad role is bound to it | Correct the kubelet's credentials and remove the binding |
| Commands ran in a container, and the audit log shows nothing | The kubelet API was called directly, or audit logging is off | Close port 10250 to other clients. Set an audit policy |
| A policy engine was installed, but old violations keep running | Admission checks only new writes | Use background scans, then replace the workloads |
| A removed administrator still has access | A client certificate that has not expired, or a token or binding that was forgotten | Use short lifetimes and an external identity provider. Replace the certificate authority if necessary |
| Pods reach the cloud metadata service in spite of a network policy | `hostNetwork` pods, or a CNI plugin that does not implement policies | Use the provider's setting for the metadata service. Forbid `hostNetwork` through Pod Security |
| A CVE was announced weeks ago and nobody acted | No owner for the announcement list | Subscribe a team, not a person. Automate a check against the feed |

## Debugging

### Questions to ask of a cluster

These commands only read. Run them with an identity that is allowed to, against a cluster you are responsible for.

```bash
# Namespaces and their Pod Security level
kubectl get namespaces -L pod-security.kubernetes.io/enforce

# What may a given service account do in its namespace?
kubectl auth can-i --list --as=system:serviceaccount:shop:orders -n shop

# Is the old broad role for nodes bound to anything?
kubectl get clusterrolebinding -o wide | grep 'ClusterRole/system:node '

# Which webhooks fail open?
kubectl get validatingwebhookconfigurations -o custom-columns='NAME:.metadata.name,POLICY:.webhooks[*].failurePolicy'
```

The API server's flags, the kubelet's configuration and etcd's exposure cannot be read reliably through the API. Look at the control plane manifests and the kubelet configuration file, or use the methods in [[12 - Cluster Hardening and Benchmarks]].

### From a suspicion to an answer

```mermaid
flowchart TD
  A{"What did you notice?"} -- "Odd API request" --> B["Audit log: user, verb, source address, credential ID"]
  A -- "Odd process or file on a node" --> C["Runtime detection, node logs"]
  A -- "Odd cloud activity" --> D["Cloud audit log: which instance or identity?"]
  B --> E{"Whose identity?"}
  E -- "service account" --> F["Which pod held the token? What may it do?"]
  E -- "system:node" --> G["Treat the node as compromised"]
  E -- "user" --> H["Disable at the identity provider, check certificates"]
  C --> G
  D --> G
  F --> I["Save evidence, delete the pod, rotate what it could read"]
  G --> J["Isolate the node, list its pods, rotate their Secrets, replace the node"]
```

To judge the damage, ask the question from example 1: which pods ran there, which Secrets did they refer to, and what may their service accounts do? Do not repair a compromised node. Replace it ([[05 - Node Lifecycle, Heartbeats and Failure Handling]]).

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Kubelet defaults | "API Server Bypass Risks" and "Kubelet authentication/authorization" say that anonymous access is on and that the mode is `AlwaysAllow` by default. The reference for the configuration file says anonymous access is off and the mode is `Webhook`. | Both are true. The open defaults apply to a kubelet configured only by flags; `pkg/kubelet/apis/config/v1beta1/defaults.go` sets the safe ones when a configuration file is used. | Do not trust a statement about "the default". Read the settings of your kubelets. |
| Labels a node may set | "Admission Controllers" lists the allowed standard labels. | The code also allows `beta.kubernetes.io/os` and `beta.kubernetes.io/arch` (`staging/src/k8s.io/kubelet/pkg/apis/well_known_labels.go`), as KEP-279 describes. | Do not use these two labels for isolation either. |

> [!warning] A kubelet without a configuration file is open
> If a kubelet is started with flags only, and none of them sets authentication or authorization, anybody who can reach port 10250 can use its API.

## Checklist

- [ ] I can draw the trust boundaries of my cluster and name the control at each one.
- [ ] I know every identity that can create workloads, and I treat each as having access to its whole namespace.
- [ ] Every namespace enforces `baseline` or `restricted`, and each exception has an owner.
- [ ] The Node authorizer and `NodeRestriction` are on, and `system:node` is not bound to a group.
- [ ] Isolation labels use the `node-restriction.kubernetes.io/` prefix, and the nodes have taints.
- [ ] No pod on an ordinary node holds a token with cluster-wide power.
- [ ] Kubelets reject anonymous requests, use `Webhook` authorization, and have no read-only port.
- [ ] Only API servers and the backup tool can reach etcd. Backups are encrypted.
- [ ] Pods cannot reach the cloud metadata service unless they need it.
- [ ] Audit logs leave the cluster, and somebody has looked at them this month.
- [ ] A team receives `kubernetes-security-announce`, and the cluster runs a supported version.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Draw the blast radius.** Goal: apply example 1 to a real node. Choose one node, list its pods, the Secrets they refer to and the permissions of their service accounts. Observe which single pod contributes most, and what would change if it moved.
2. **Watch a boundary hold.** Goal: see Pod Security Admission refuse something. Label a namespace `restricted` and apply an ordinary Deployment that has no security settings. Observe where the error appears, and which object carries it.
3. **Read your own footprints.** Goal: learn what the audit log shows. Enable an audit policy, then perform a few harmless actions, such as reading a test Secret and opening a session in a test pod. Observe which fields identify you, and what is *not* recorded.
4. **Follow one CVE.** Goal: practise reading advisories. Pick any entry from the official feed and write down the boundary it crosses, the precondition, the fixed versions, and whether your cluster was affected.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Security: `/docs/concepts/security/`
- Cloud Native Security and Kubernetes: `/docs/concepts/security/cloud-native-security/`
- Security Checklist: `/docs/concepts/security/security-checklist/`
- Application Security Checklist: `/docs/concepts/security/application-security-checklist/`
- Kubernetes API Server Bypass Risks: `/docs/concepts/security/api-server-bypass-risks/`
- Role Based Access Control Good Practices: `/docs/concepts/security/rbac-good-practices/`
- Good practices for Kubernetes Secrets: `/docs/concepts/security/secrets-good-practices/`
- Pod Security Standards and Pod Security Admission: `/docs/concepts/security/pod-security-standards/`, `/docs/concepts/security/pod-security-admission/`
- Linux kernel security constraints for Pods and containers: `/docs/concepts/security/linux-kernel-security-constraints/`
- Service Accounts: `/docs/concepts/security/service-accounts/`
- Hardening Guide - Authentication Mechanisms: `/docs/concepts/security/hardening-guide/authentication-mechanisms/`
- Securing a Cluster: `/docs/tasks/administer-cluster/securing-a-cluster/`
- Encrypting Confidential Data at Rest: `/docs/tasks/administer-cluster/encrypt-data/`
- Enforce Pod Security Standards by Configuring the Built-in Admission Controller: `/docs/tasks/configure-pod-container/enforce-standards-admission-controller/`
- Authorization (escalation paths): `/docs/reference/access-authn-authz/authorization/`
- Using RBAC Authorization: `/docs/reference/access-authn-authz/rbac/`
- Using Node Authorization: `/docs/reference/access-authn-authz/node/`
- Admission Controllers: `/docs/reference/access-authn-authz/admission-controllers/`
- Manifest-Based Admission Control: `/docs/reference/access-authn-authz/manifest-admission-control/`
- Kubelet authentication/authorization: `/docs/reference/access-authn-authz/kubelet-authn-authz/`
- Kubelet Configuration (v1beta1): `/docs/reference/config-api/kubelet-config.v1beta1/`
- kube-apiserver and kubelet references: `/docs/reference/command-line-tools-reference/`
- Managing Service Accounts: `/docs/reference/access-authn-authz/service-accounts-admin/`
- Assigning Pods to Nodes (node isolation): `/docs/concepts/scheduling-eviction/assign-pod-node/`
- Network Policies: `/docs/concepts/services-networking/network-policies/`
- Volume types (`hostPath`): `/docs/reference/storage/volume-types/`
- Auditing: `/docs/tasks/debug/debug-cluster/audit/`
- Kubernetes Security and Disclosure Information: `/docs/reference/issues-security/security/`
- Official CVE Feed: `/docs/reference/issues-security/official-cve-feed/` (copy updated 2026-12-28)
- Version Skew Policy: `/releases/version-skew-policy/`

Kubernetes Enhancement Proposals (the GitHub repository `kubernetes/enhancements`):

- KEP-279 Bounding Self-Labeling Kubelets
- KEP-1314 NodeRestriction, further limits on pods
- KEP-1205 Bound Service Account Tokens
- KEP-2579 Pod Security Admission (replacement for PodSecurityPolicy)

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `plugin/pkg/auth/authorizer/node/node_authorizer.go`, `plugin/pkg/auth/authorizer/node/graph.go`, `pkg/auth/nodeidentifier/default.go`
- `plugin/pkg/admission/noderestriction/admission.go`, `staging/src/k8s.io/kubelet/pkg/apis/well_known_labels.go`
- `plugin/pkg/auth/authorizer/rbac/bootstrappolicy/policy.go` (default roles)
- `pkg/kubeapiserver/options/plugins.go` (plugins on by default), `cmd/kubeadm/app/phases/controlplane/manifests.go`
- `pkg/serviceaccount/claims.go`, `pkg/registry/core/serviceaccount/storage/token.go` (token expiry and binding)
- `staging/src/k8s.io/apiserver/pkg/authentication/user/user.go`, `staging/src/k8s.io/apiserver/pkg/authentication/request/x509/x509.go` (credential ID)
- `pkg/kubelet/apis/config/v1beta1/defaults.go`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)

Security reviews and catalogues, all read 2026-12-28:

- The GitHub repository `kubernetes/sig-security` at commit c27c152: `sig-security-external-audit/security-audit-2019/findings/` ("Kubernetes Security Assessment", 2019-05-31, and "Kubernetes Threat Model"), `sig-security-external-audit/security-audit-2021-2022/findings/` ("Kubernetes 1.24 Security Audit", version 1.2, 2023-04-05), `sig-security-docs/papers/admission-control/` ("Kubernetes Admission Control Threat Model")
- Shielder, "Kubernetes Non-Core Security Assessment", version 1.2, 2026-11-10: the GitHub repository `ShielderSec/public-reports`, folder `2026`, and the article at `shielder.com/blog/2026/11/kubernetes-non-core-security-audit/`
- The GitHub repository `kubernetes/committee-security-response` at commit 537335d: `security-release-process.md`, `severity-ratings.md`, `README.md`
- MITRE ATT&CK, Containers Matrix: `attack.mitre.org/matrices/enterprise/containers/` (last modified 2026-07-31), and the technique pages named above
- GKE security bulletins (`cloud.google.com/kubernetes-engine/security-bulletins`) and AWS Security Bulletins (`aws.amazon.com/security/security-bulletins/`)

## Self-check questions

1. A user may create Deployments in the namespace `shop` but may not read Secrets. Can the user learn the value of a Secret in `shop`? Why does Kubernetes not prevent this?
2. Name the four ways to act on a cluster without passing the API server's admission checks.
3. The Node authorizer already limits a kubelet. Why is `NodeRestriction` needed as well?
4. You isolate card-payment workloads with the node label `example.com/pci=true`. What is wrong, and how do you fix it?
5. A node is compromised. Which question tells you most about the size of the incident?
6. A default service account token was copied from a pod. Why is "it expires in an hour" a wrong answer, and what do you do?
7. Why is `get` on `nodes/proxy` dangerous, and what should a monitoring agent receive instead?
8. A high-severity CVE is announced. Which three facts do you look for first?

> [!success]- Answers
> 1. Yes. The user can deploy a Pod that uses the Secret. The API does not check whether the author of a Pod may read what the Pod refers to, and most Pods are created by controllers, not by the user. Separate namespaces are the answer.
> 2. Static pod manifests, the kubelet API, the etcd API, and the container runtime socket.
> 3. An authorizer sees the verb, the resource and the name, but not the content of a write. Only an admission plugin can check that a Pod created by a node is a mirror pod for itself, or that a node does not change its taints.
> 4. A node may set labels under your own domain on itself, so a compromised node could attract these workloads. Use a label under the reserved prefix, such as `example.com.node-restriction.kubernetes.io/pci`, with `NodeRestriction` on, and add a taint.
> 5. Which pods ran on it, and what may their service accounts do? The kubelet's own identity is limited to objects of its pods, but the tokens of those pods carry all their permissions.
> 6. With default settings the API server issues these tokens with an expiry of up to a year, and rotation does not cancel an old copy. The token is bound to the pod. Save the evidence, delete the pod, and rotate everything the token could read.
> 7. It opens the whole kubelet API, and some endpoints that execute commands are reached with a `GET` request. Grant `nodes/metrics`, `nodes/stats` or `nodes/pods` instead.
> 8. The affected component and versions, the precondition for being vulnerable, and the fixed versions or the mitigation.

**Next:** [[02 - Authentication]]
