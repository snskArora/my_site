#kubernetes

# Kubernetes

> [!abstract] What you will learn
> - How to explain what happens between `kubectl apply` and a container that receives traffic, and at which step a workload is stuck.
> - How to run applications so that rollouts, node drains and failures are ordinary events for them.
> - How pods, Services, DNS and the ways into a cluster work, down to the kernel rules that carry a packet.
> - How to keep data safe on a cluster, and how to place, scale and size workloads with arithmetic instead of guesses.
> - How to secure a cluster from the request to the kernel, and how to share it between teams.
> - How to build, upgrade, back up, restore and size a cluster, and what each of these does not cover.
> - How to find the broken layer when a workload, the network or the control plane fails.
> - How the components work in the source code, and how to add your own API types, controllers, operators, webhooks, drivers and plugins.

This is an informational, book-style set of notes on Kubernetes. It has 123 chapters in 13 parts. It begins with the first idea, a stored desired state and the control loops that work towards it, and goes down to the functions that carry it out. Each chapter explains a mechanism first and then the reason for its design, what happens when it fails, and how to find out.

## Who this is for and how to use it

The book is for engineers who are comfortable with Linux and the command line. It goes from zero to expert. [[Kubernetes/01 Foundations/_landing]] and [[Kubernetes/02 Workloads/_landing]] assume no knowledge of Kubernetes. The later parts build on the earlier ones, and link back to the exact chapter when they need something from it. Every chapter explains its terms on first use, so you can also enter in the middle.

There are three ways to use it:

- **Learn from the beginning.** Read the first two parts in order. After that, take the parts in the order that your work needs. You can leave [[Kubernetes/07 Internals/_landing]] for a second pass.
- **Follow a goal.** Choose one of the reading paths below.
- **Look something up.** Go from the tables below to the chapter. Its Summary gives the short answer, and its "Failure modes" and "Debugging" sections help when something is broken.

Each part has a landing page with a reading order, advice on what to skip on a first pass, and a list of checks that tells you when to move on.

Nothing here asks you to run anything. The examples are there to be read. The exercises need a throwaway cluster that you can afford to break.

## Versions and sources

Everything about Kubernetes itself is pinned to **v1.38.0, released on 2026-12-16**. When a chapter says that a value is the default, it means the default in that version. Your own cluster may run another version, so check defaults and feature stages again for it.

The sources, in order of trust:

1. **The official Kubernetes documentation**, in the state of 2026-12-27.
2. **The design proposals**, called KEPs (Kubernetes Enhancement Proposals), for the reasons behind a feature and its planned stages.
3. **The source code at tag v1.38.0**, for exact fields, defaults, timers, messages and order of steps.
4. **Each other project's own documentation, then its code.** This covers, for example, etcd, containerd, Calico, Helm and Karpenter, and the pages of the cloud providers. The versions are stated in each chapter, and the pages were read between 2026-12-28 and 2026-12-31.

> [!warning] Nothing in this book was run on a complete cluster
> In most chapters, outputs, timings and sizes are derived from the documentation and the source, or calculated from defaults. The chapters label them as illustrative or derived. A derived number tells you what to expect and why. It is not a measurement, so test it before you depend on it.
>
> Fifteen chapters of [[Kubernetes/10 Extending Kubernetes/_landing]] are the exception. Their code was compiled and tested, and their outputs and measurements are real. The tests used a real API server v1.38.0 with etcd, single parts of Kubernetes, or the released libraries of other projects, on one machine without a kubelet or a container runtime. Each chapter says what was run and what was not.

> [!warning] Most other projects did not list Kubernetes 1.38 yet
> v1.38.0 was less than two weeks old when these pages were read. Most ecosystem projects and managed platforms did not yet list 1.38 as supported. There are exceptions, and the chapters name them. For example, cert-manager v1.22.0 lists 1.38, and GKE offered it in its Rapid channel only. A version that a project does not list may still work, but nobody promises it. [[01 - Reference Architectures]] shows how to work out the version that all of your components support.

Not all parts age at the same speed. [[Kubernetes/11 Ecosystem/_landing]] and [[Kubernetes/12 Platforms/_landing]] age fastest, because they describe products with their own releases, limits and prices. Check the current page of the project or vendor before you decide anything on them. The same is true for the named products in other parts, such as network plugins, storage systems and policy engines.

## How each chapter is built

All chapters use the same sections in the same order, so you know where to look when you come back.

| Section | What it gives you |
|---|---|
| What you will learn | The questions that the chapter answers. Use it to decide whether this is the right page. |
| Summary | The short version. On a first pass, it is often enough. |
| Concept sections | The mechanism: which component acts, on which objects and fields, in which order and with which timers, and why it was designed that way. |
| Worked examples | One case traced step by step, with the arithmetic where there is any. The examples are illustrative, and each says how it was built. Only the incidents in [[03 - Failure Case Studies]] are real. |
| Good practice | Advice, with two labels. **Documented** means that an official source says it, and the chapter names the source. **Rule of thumb** means judgement that no official source states, with the reason and a way to test it. |
| Failure modes | A table of symptom, cause and fix. |
| Debugging | What to look at, in which order, and what each result means. In most chapters it ends with the table "Where the docs and the code differ". |
| Checklist | The points to confirm before you rely on the topic. |
| Try it yourself | A few short exercises with a goal and what to observe. They have no solutions and no steps. This section is optional and can be missing. |
| Sources | The pages, proposals and source paths behind the chapter, so that you can check a claim. |
| Self-check questions | Questions to answer from memory. The answers are collapsed below them. |

The coloured boxes, called callouts, have fixed meanings:

| Callout | Meaning |
|---|---|
| abstract | What the chapter teaches. |
| info | Context, or how an example or a table was made. |
| tip | A practical shortcut or a rule of thumb. |
| example | A worked scenario. |
| warning | A trap that gives wrong results, or a difference that affects safety, data or availability. |
| danger | A trap that can cause an outage, lose data or open a security hole. |
| question | Something that you should verify in your own version or environment before you rely on it. |
| success | The collapsed answers to the self-check questions. |

## Where the docs and the code differ

The official documentation and the source code do not always agree. In this book the documentation leads the main text, and every difference that was found is logged in a table called "Where the docs and the code differ" in the Debugging section of that chapter. The table says what the docs state, what v1.38.0 does, and what this means for you. There is one exception. In [[Kubernetes/07 Internals/_landing]], in [[01 - Bootstrapping a Cluster by Hand]] and in [[02 - Building a Cluster with kubeadm]], the text follows the code where a documentation page is plainly outdated, and the difference is still logged. If a chapter has no such table, no difference was found for it. That does not prove that none exists.

## The parts

### 01 Foundations

The vocabulary and the mental model: containers, components, the API, kubectl and the way changes are applied. Reading order and checks: [[Kubernetes/01 Foundations/_landing]].

| Chapter | What it covers |
|---|---|
| [[01 - How Kubernetes Works - From kubectl apply to a Running Container]] | Every step from `kubectl apply` to a container that receives traffic, with the component that acts and the object that changes. Sets the vocabulary for the whole book. |
| [[02 - Containers from First Principles]] | Why a container is a normal Linux process with restrictions, what an image really is, and what happens between pulling it and running it. |
| [[03 - Cluster Architecture]] | Which programs make up a cluster, who connects to whom, and what keeps working when each one is down. |
| [[04 - The Kubernetes API - Objects, Groups and Versions]] | Kinds, resources and versions, the parts of an object, protection against lost updates, the verbs and patch formats, and how features graduate. |
| [[05 - kubectl and kubeconfig]] | How kubectl decides which cluster it talks to, what it does on your machine and on the server, and how to avoid the wrong cluster. |
| [[06 - Declarative Management and Server-Side Apply]] | How client-side and server-side apply decide what to change and delete, who owns each field, and why pruning is dangerous. |
| [[07 - Namespaces, Labels, Annotations and Selectors]] | What a namespace separates and what it does not, and how labels, selectors, annotations and owner references connect objects. |

### 02 Workloads

What you run on a cluster, how it behaves over time, and how it is replaced without failed requests. Reading order and checks: [[Kubernetes/02 Workloads/_landing]].

| Chapter | What it covers |
|---|---|
| [[01 - Pods]] | Why Kubernetes runs pods and not single containers, the manifest field by field, and what can change on a running pod. |
| [[02 - Pod Lifecycle, Probes and Termination]] | Restarts and their waiting times, the three probes, hooks, and what happens second by second when a pod is deleted. |
| [[03 - Init Containers, Sidecars and Multi-Container Patterns]] | The four kinds of container in a pod, how each one starts and stops, and what a multi-container pod reserves. |
| [[04 - ReplicaSets and Deployments]] | How a Deployment replaces pods version by version, with the rollout arithmetic, rollback, and the common ways to get stuck. |
| [[05 - StatefulSets]] | Fixed names and volumes for each replica, the order of changes, and why a pod stays `Terminating` when its node dies. |
| [[06 - DaemonSets]] | One pod for each node: how it gets there, how updates work, and what host access costs in security. |
| [[07 - Jobs and CronJobs]] | Work that ends: counting completions, handling failures, schedules, missed runs, and why every Job must be safe to run twice. |
| [[08 - Resource Requests, Limits and Quality of Service]] | What requests and limits promise, the kernel settings they become, QoS classes, quotas, and how to choose values. |
| [[09 - ConfigMaps, Secrets and the Downward API]] | The ways configuration gets into a container, when a running pod sees a change, and how to roll a change out safely. |
| [[10 - Disruptions, Eviction and Graceful Shutdown]] | The ways of losing a pod compared, what a PodDisruptionBudget covers, and how to drain and roll out without failed requests. |
| [[11 - Designing Applications for Kubernetes]] | What an application must do itself: state, health endpoints, start and stop, retries, singletons and long-lived connections. |

### 03 Networking

How traffic flows: between pods, to Services and names, into the cluster from outside, and which of it is allowed. Reading order and checks: [[Kubernetes/03 Networking/_landing]].

| Chapter | What it covers |
|---|---|
| [[01 - The Network Model and CNI]] | What the network model promises, who builds the pod network step by step, and how to size pod address ranges. |
| [[02 - Pod Networking Data Paths - Bridge, Routed, Overlay and eBPF]] | The path of a packet on one node and between nodes for each kind of pod network, and how to calculate the MTU. |
| [[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]] | How the three plugins are built, what each needs from the network and the kernel, how they fail, and how to choose. |
| [[04 - Services and EndpointSlices]] | What each kind of Service means, how addresses are allocated, and how a selector becomes a list of endpoints. |
| [[05 - kube-proxy and the Service Data Plane]] | How a packet to a Service address reaches a pod: the real chains and rules, source addresses, and connection tracking. |
| [[06 - External Load Balancing - Cloud Controllers, MetalLB and BGP]] | Who acts on a Service of type `LoadBalancer`, in a cloud and on your own hardware, and how to remove a node without breaking traffic. |
| [[07 - Cluster DNS and Service Discovery]] | The names that exist, the `resolv.conf` a pod gets, what a short name costs in queries, and how DNS fails. |
| [[08 - Ingress]] | Host and path matching, IngressClass, TLS, how a controller works, and what the retirement of ingress-nginx means. |
| [[09 - The Gateway API]] | Gateways, routes and who owns them, how a rule is chosen, status conditions, and how to move from Ingress. |
| [[10 - Network Policies]] | How to evaluate a policy by hand, who enforces it, and what the API leaves undefined or cannot express. |
| [[11 - Service Mesh]] | What a mesh adds and costs, where the proxies can run, how Istio, Linkerd and Cilium differ, and when you need none. |

### 04 Storage

From a scratch directory that disappears with its pod to a replicated database that survives a dead machine. Reading order and checks: [[Kubernetes/04 Storage/_landing]].

| Chapter | What it covers |
|---|---|
| [[01 - Volumes and Ephemeral Storage]] | Where every byte that a container writes ends up, which event deletes it, and which check evicts a pod for disk use. |
| [[02 - Persistent Volumes, Claims and Storage Classes]] | How a claim is matched with a volume, what access modes really enforce, and what happens to the data on deletion. |
| [[03 - CSI and How Storage Drivers Work]] | Which program makes each call to a storage driver, and what happens to an attached volume when its node dies. |
| [[04 - Volume Snapshots, Clones and Data Sources]] | How snapshots, clones and restores work step by step, and why a snapshot is not yet a backup. |
| [[05 - Storage Backends Compared - Cloud Block, Ceph, Longhorn and Local]] | What a volume physically is on each backend, how each one fails, and which access modes it really accepts. |
| [[06 - Running Stateful Workloads]] | Whether a database belongs in the cluster, recovery times after a node failure, failover, backup and what to demand from an operator. |

### 05 Scheduling and Capacity

Where a pod runs, and whether there is enough room for it. Reading order and checks: [[Kubernetes/05 Scheduling and Capacity/_landing]].

| Chapter | What it covers |
|---|---|
| [[01 - The Scheduler - Queue, Cycle and Framework]] | The scheduler's loop: its queue, its extension points in order, what wakes a rejected pod, and how to configure it. |
| [[02 - Scheduler Plugins One by One]] | Every plugin in the v1.38.0 scheduler, what it checks or scores, and one pod scored across three nodes. |
| [[03 - Placement - Affinity, Taints and Topology Spread]] | The exact rule behind each placement control, how they combine, and how to calculate skew by hand. |
| [[04 - Priority and Preemption]] | How a PriorityClass takes effect, how victims and nodes are chosen, and how to keep priorities useful. |
| [[05 - Autoscaling Pods - HPA, VPA and KEDA]] | How to predict the replica count from the metrics, how each autoscaler works, and when two of them conflict. |
| [[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]] | What makes a node autoscaler add or remove a node, what holds a node back, and the calculation for both tools. |
| [[07 - Node Resource Managers - CPU, Memory and Topology]] | How a container gets its own CPUs and nearby memory, huge pages and swap, and what the scheduler does not know. |
| [[08 - Devices, GPUs and Dynamic Resource Allocation]] | Device plugins and Dynamic Resource Allocation, how a concrete device is chosen, and what GPU sharing does not isolate. |
| [[09 - Batch and AI Workloads - Kueue, JobSet and Friends]] | Queues, shared quota and all-or-nothing starts for jobs, and which in-tree group scheduling features exist in v1.38. |

### 06 Security

How a cluster is attacked and defended, from the request to the kernel, for defenders. Reading order and checks: [[Kubernetes/06 Security/_landing]].

| Chapter | What it covers |
|---|---|
| [[01 - The Kubernetes Threat Model and Attack Paths]] | What an attacker wants, where the trust boundaries are, and which control closes each known escalation path. |
| [[02 - Authentication]] | How a request gets an identity, the order of the authenticators, external login, and which credentials can be revoked. |
| [[03 - Authorization and RBAC]] | How a request is matched against rules, what the default roles contain, and which permissions are dangerous. |
| [[04 - Service Accounts and Workload Identity]] | How a pod gets its token and how long it is valid, and how systems outside the cluster can trust it. |
| [[05 - Admission Control, Webhooks and CEL Policies]] | What may change or refuse an object before it is stored, how to write policies in CEL, and how webhooks take clusters down. |
| [[06 - Pod Security - Security Contexts and Pod Security Standards]] | What each `securityContext` field changes, the Baseline and Restricted standards control by control, and what they do not check. |
| [[07 - Sandboxing and Runtime Security]] | Seccomp, AppArmor, SELinux, capabilities, user namespaces, sandboxed runtimes, and runtime detection. |
| [[08 - Secrets Management and Encryption at Rest]] | Everyone who can read a Secret and which control stops them, encryption and key rotation, and the external tools compared. |
| [[09 - Image and Supply Chain Security]] | Tags and digests, registry credentials, signatures, SBOMs and provenance, and where to enforce them. |
| [[10 - Policy Engines - Kyverno and Gatekeeper]] | What an engine adds to the built-in policies, how the two are built, and how each fails when its pods are down. |
| [[11 - Multi-Tenancy]] | Three tenancy models, which control isolates what, and when namespaces are no longer enough. |
| [[12 - Cluster Hardening and Benchmarks]] | What is open by default, what kubeadm changes, which hardening steps break something, and what a benchmark result proves. |
| [[13 - Break-Glass and Emergency Access]] | Which credential still works in which failure, how to prepare and protect an emergency way in, and how to recover from each lockout. |

### 07 Internals

The components from the inside, read from the v1.38.0 source, in four sub-parts. Reading order and checks: [[Kubernetes/07 Internals/_landing]].

#### API Server

From an incoming request to the bytes that leave for etcd. Landing page: [[Kubernetes/07 Internals/01 API Server/_landing]].

| Chapter | What it covers |
|---|---|
| [[01 - The API Server Request Path]] | Every filter and stage a request passes, in order, where conflicts are found, and which timer fires first. |
| [[02 - API Machinery - Schemes, Codecs, Conversion and Validation]] | How `apiVersion` and `kind` become a Go type and return to bytes, and what must change to add a field or a version. |
| [[03 - Storage, Resource Versions and the Watch Cache]] | The transactions behind each write, how the watch cache answers reads and watches, and when a client gets a 410. |
| [[04 - API Priority and Fairness]] | How requests are classified, queued and refused under load, and how to find and isolate the client that causes it. |

#### etcd

The database that stores every object. Landing page: [[Kubernetes/07 Internals/02 etcd/_landing]].

| Chapter | What it covers |
|---|---|
| [[01 - etcd Internals - Raft, MVCC and bbolt]] | How etcd elects a leader, replicates a log and stores versions, and what happens when a leader, a disk or the network fails. |
| [[02 - etcd for Kubernetes - Data, Sizing and Operations]] | Which keys fill the database, how many members and how fast a disk it needs, and how to recover from a full quota. |

#### Controllers

The control loops: how they are built, take turns, and clean up. Landing page: [[Kubernetes/07 Internals/03 Controllers/_landing]].

| Chapter | What it covers |
|---|---|
| [[01 - Controllers, Informers and the Reconciliation Loop]] | How a change becomes a call to a controller: reflector, cache, queue and workers, and how controllers live with stale data. |
| [[02 - Leader Election and Leases]] | The election algorithm step by step, failover times, and why it does not guarantee a single active leader. |
| [[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]] | What a delete request really does, how the garbage collector works, why namespaces hang, and how to handle a stuck object. |
| [[04 - The Built-in Controllers and the Cloud Controller Manager]] | Every controller that v1.38.0 registers, what the important ones watch and write, and what stops without them. |
| [[05 - Reading the Source - The Deployment Controller Line by Line]] | One controller read function by function, and a method for finding the code behind any behaviour. |

#### Nodes

What happens on a node, and what happens to a node. Landing page: [[Kubernetes/07 Internals/04 Nodes/_landing]].

| Chapter | What it covers |
|---|---|
| [[01 - The Kubelet - Architecture and the Sync Loop]] | What the kubelet listens to, how each pod gets a worker, who writes status, and what is forgotten on a restart. |
| [[02 - Kubelet Pod Startup and Shutdown - From Spec to Processes]] | Every step from a pod spec to running processes and back, with the runtime calls and the timers. |
| [[03 - Kubelet Resource Enforcement - Cgroups, Eviction and Garbage Collection]] | Which number goes into which kernel file, how pods are ranked for eviction, and when images and logs are removed. |
| [[04 - Container Runtimes - CRI, containerd and runc]] | The programs between the kubelet and your process, what each call does, and what survives when one of them restarts. |
| [[05 - Node Lifecycle, Heartbeats and Failure Handling]] | How the control plane notices a silent node, when its pods are deleted, and five failures worked out second by second. |

### 08 Running Clusters

Building a cluster and keeping it alive: availability, upgrades, recovery, growth and cost. Reading order and checks: [[Kubernetes/08 Running Clusters/_landing]].

| Chapter | What it covers |
|---|---|
| [[01 - Bootstrapping a Cluster by Hand]] | Every file, key, process and object that must exist before the first pod runs, and how to tell that each step worked. |
| [[02 - Building a Cluster with kubeadm]] | Every phase of `kubeadm init` and `kubeadm join`, the files and objects they leave, and what kubeadm does not do. |
| [[03 - Cluster PKI and Certificates]] | Every certificate in a kubeadm cluster, who renews it, and what fails when it expires. |
| [[04 - Node Operating System, Kernel and Runtime Setup]] | The kernel version and settings a node needs, who changes them, swap and clocks, and how much to reserve for the system. |
| [[05 - High Availability Control Planes]] | Which parts need a majority, what clients see when each part fails, and why two zones do not help. |
| [[06 - Upgrades, Version Skew and API Deprecations]] | Which versions may run together, the upgrade order, what can be rolled back, and what to check for the move to v1.38. |
| [[07 - Backup, Restore and Disaster Recovery]] | What state a cluster has, how to take and restore an etcd snapshot, and what happens when the API goes back in time. |
| [[08 - Scale Limits and Performance]] | The documented thresholds, what limits each dimension, and how to size a cluster on paper. |
| [[09 - Cost and Efficiency]] | What you really pay for, how cost is divided among namespaces, rightsizing, and spot machines. |
| [[10 - Cluster Lifecycle Tools and Distributions]] | What Cluster API, kOps, Kubespray and the distributions add to kubeadm or change, and what certification proves. |

### 09 Observability and Troubleshooting

What a cluster records about itself, and three procedures for finding a fault. Reading order and checks: [[Kubernetes/09 Observability and Troubleshooting/_landing]].

| Chapter | What it covers |
|---|---|
| [[01 - Logging]] | The path of one log line to `kubectl logs`, where it can be lost, and how collectors read the files. |
| [[02 - Metrics and Monitoring]] | Which metric pipeline answers which question, what `kubectl top` really shows, and which metrics are worth an alert. |
| [[03 - Events, Audit Logs and Tracing]] | What each of the three records, how to configure auditing, and how to find out who changed what and why a pod died. |
| [[04 - Troubleshooting Workloads]] | Which object to read first, and a procedure for each common symptom, from `Pending` to a CronJob that never runs. |
| [[05 - Troubleshooting Cluster Networking]] | How to find the one hop where a packet stops, on six paths, and what the form of a failure already proves. |
| [[06 - Troubleshooting Clusters and Nodes]] | How to find the broken layer, also when the API does not answer, and which popular repairs make an outage worse. |

### 10 Extending Kubernetes

Your own API types and controllers, webhooks and API servers, plugins for the scheduler, the nodes, the network, storage, the cloud and the command line, and the project itself, in five sub-parts. Reading order and checks: [[Kubernetes/10 Extending Kubernetes/_landing]].

#### Custom Resources and Controllers

From a new API type to an operator with three releases. Landing page: [[Kubernetes/10 Extending Kubernetes/01 Custom Resources and Controllers/_landing]].

| Chapter | What it covers |
|---|---|
| [[01 - Custom Resources and CRDs]] | How to define, validate and version your own API type, and how to remove an old version without losing data. |
| [[02 - Programming Against the API - client-go and Friends]] | Which client to choose, which limits and retries it applies silently, and how to change objects and follow changes safely. |
| [[03 - Code Generation and Typed Clients]] | What each generator reads and writes, which marker mistakes are silent, and how to publish Go types for others. |
| [[04 - Writing Controllers with controller-runtime]] | What a manager does, how an event becomes a `Reconcile` call, the design rules, testing, and how common bugs look. |
| [[05 - Advanced Controller Design]] | Many child objects, caches that are behind, outside systems, shared objects, sharding, and several clusters. |
| [[06 - Testing and Debugging Controllers]] | Which test finds which bug, how to break every step of a reconcile, and how to read the metrics and profiles of a sick controller. |
| [[07 - Controller Performance and Scale]] | What limits a controller, how to measure each limit, and how to turn the results into requests and limits. |
| [[08 - Operators - Patterns, Pitfalls and Lifecycle]] | When an operator is the right answer, how to design and upgrade one, and how to judge one that somebody else wrote. |
| [[09 - Building an Operator Step by Step]] | One operator from the first sketch to its third release and a safe uninstall, with the typical mistake at each stage. |

#### API Server Extensions

Code that the API server calls while a client waits. Landing page: [[Kubernetes/10 Extending Kubernetes/02 API Server Extensions/_landing]].

| Chapter | What it covers |
|---|---|
| [[01 - API Aggregation and Other Extension Points]] | Every place where your code can be plugged in, how the aggregation layer works, and which extension point fits which need. |
| [[02 - Writing Admission Webhooks]] | A complete webhook, what a slow or dead one does to writes, and how to rotate its certificates without losing a request. |
| [[03 - Conversion Webhooks and Moving a Type Through Versions]] | Conversion without loss, the whole way from `v1alpha1` to `v1`, and what remains in stored objects afterwards. |
| [[04 - Building an Extension API Server]] | Your own API server in four stages, and what clients lose when a list or a watch breaks the rules. |

#### Scheduler and Nodes

From the choice of a node to the start of a container. Landing page: [[Kubernetes/10 Extending Kubernetes/03 Scheduler and Nodes/_landing]].

| Chapter | What it covers |
|---|---|
| [[01 - Writing a Scheduler Plugin]] | A placement rule as a plugin in seven stages, how waiting pods wake up, and what it costs per node and pod. |
| [[02 - Writing Device Plugins and DRA Drivers]] | Both ways to offer hardware to pods, how they survive restarts, and how to move a node from one to the other. |
| [[03 - Node and Runtime Hooks - NRI, OCI Hooks and Credential Providers]] | Every place where node behaviour can be changed, who calls it, and what happens when it is slow or missing. |

#### Network, Storage, Cloud and CLI

The jobs that Kubernetes leaves to programs from outside. Landing page: [[Kubernetes/10 Extending Kubernetes/04 Network, Storage, Cloud and CLI/_landing]].

| Chapter | What it covers |
|---|---|
| [[01 - Writing a CNI Plugin]] | A network plugin that leaves nothing behind when it fails, address pools and leaks, and safe installation on nodes. |
| [[02 - Writing a CSI Driver]] | A storage driver that survives being killed at any step, which error codes mean what, and what the standard test suite misses. |
| [[03 - Writing a Cloud Controller Manager]] | Connecting your own infrastructure, how a wrong answer deletes healthy nodes, and load balancers without duplicates. |
| [[04 - Writing kubectl Plugins and Login Plugins]] | Plugins that behave like kubectl, how they are found and distributed, and a login plugin that handles tokens safely. |

#### The Project

How Kubernetes itself changes. Landing page: [[Kubernetes/10 Extending Kubernetes/05 The Project/_landing]].

| Chapter | What it covers |
|---|---|
| [[01 - The Kubernetes Project - SIGs, KEPs and Releases]] | How an idea becomes a stable feature, how to read a changelog for upgrade risk, and how security fixes are released. |

### 11 Ecosystem

Packaging, delivery, add-ons, several clusters, and workloads that are not ordinary Linux containers. This part ages fast. Reading order and checks: [[Kubernetes/11 Ecosystem/_landing]].

| Chapter | What it covers |
|---|---|
| [[01 - Kustomize]] | Bases, overlays and components, the exact order of a build, and how to find the layer that produced a wrong field. |
| [[02 - Helm]] | Charts, releases and revisions, which value wins, what an upgrade does step by step, and what Helm does not manage. |
| [[03 - GitOps and Progressive Delivery]] | What GitOps adds to a pipeline, how drift detection works, and how canary and blue-green releases are built. |
| [[04 - Cluster Add-ons - cert-manager, external-dns and Friends]] | What each common add-on writes into the cluster, what stops when it is down, and how to run add-ons as a set. |
| [[05 - Multi-Cluster Kubernetes]] | Good and bad reasons for a second cluster, the Multi-Cluster Services API, fleet tools, and what never replicates. |
| [[06 - Virtual Machines, Serverless and WebAssembly on Kubernetes]] | How KubeVirt, Knative and WebAssembly runtimes each end in a pod, and which features stop working. |
| [[07 - Windows Nodes and Mixed-OS Clusters]] | What works on Windows nodes and what does not, HostProcess containers, and scheduling by operating system and build. |

### 12 Platforms

How managed and packaged Kubernetes differ from the rest of this book. This part ages fast. Reading order and checks: [[Kubernetes/12 Platforms/_landing]].

| Chapter | What it covers |
|---|---|
| [[01 - EKS - What Differs]] | What AWS runs and hides, how an AWS identity becomes a Kubernetes user, node options, pod addresses, and version support. |
| [[02 - MicroK8s - What Differs]] | One snap that runs all components in one process, its defaults, the dqlite datastore, high availability and upgrades. |
| [[03 - GKE and AKS - What Differs]] | Versions, modes, networking and identity on both platforms, what each changes in your manifests, and a table with EKS. |

### 13 Putting It Together

What to build, whether it is ready, and how such systems have failed. Reading order and checks: [[Kubernetes/13 Putting It Together/_landing]].

| Chapter | What it covers |
|---|---|
| [[01 - Reference Architectures]] | Three cluster designs worked through with their reasons and limits, and the decisions that are expensive to change later. |
| [[02 - Production Readiness Review]] | The questions to ask about a cluster and about a workload before they go live, with the evidence to ask for. |
| [[03 - Failure Case Studies]] | Twelve real incidents told from what the affected people published, and the patterns that repeat across them. |

## Reading paths

Each path is a list in reading order. A chapter can appear in several paths. If a term is unclear, go back to [[01 - How Kubernetes Works - From kubectl apply to a Running Container]], which defines the vocabulary.

### From zero

For a reader who has never used Kubernetes. When you have finished this list, read the rest of the first two parts, and then choose another path.

1. [[01 - How Kubernetes Works - From kubectl apply to a Running Container]]: the whole story once, with the vocabulary.
2. [[02 - Containers from First Principles]]: what is really being started.
3. [[03 - Cluster Architecture]]: the map of the programs.
4. [[04 - The Kubernetes API - Objects, Groups and Versions]]: the interface that everything uses.
5. [[05 - kubectl and kubeconfig]]: your tool, and how not to point it at the wrong cluster.
6. [[07 - Namespaces, Labels, Annotations and Selectors]]: how objects find each other.
7. [[01 - Pods]]: the smallest thing that Kubernetes runs.
8. [[02 - Pod Lifecycle, Probes and Termination]]: how a pod lives and ends.
9. [[04 - ReplicaSets and Deployments]]: the usual way to run an application.
10. [[08 - Resource Requests, Limits and Quality of Service]]: how much CPU and memory it gets.
11. [[09 - ConfigMaps, Secrets and the Downward API]]: how it gets its settings.
12. [[04 - Services and EndpointSlices]]: how others reach it.
13. [[07 - Cluster DNS and Service Discovery]]: how they find it by name inside the cluster, and why a lookup can fail.
14. [[02 - Persistent Volumes, Claims and Storage Classes]]: how it keeps data.
15. [[04 - Troubleshooting Workloads]]: what to do when it does not work.

### Application developer deploying a service

For somebody who has a cluster and wants to run a service on it well.

1. [[01 - How Kubernetes Works - From kubectl apply to a Running Container]]: what happens to your manifest.
2. [[04 - ReplicaSets and Deployments]]: rollouts, and what happens when one fails.
3. [[02 - Pod Lifecycle, Probes and Termination]]: probes and shutdown, which decide whether a rollout loses requests.
4. [[08 - Resource Requests, Limits and Quality of Service]]: requests and limits that fit your service.
5. [[09 - ConfigMaps, Secrets and the Downward API]]: configuration, and how to change it safely.
6. [[04 - Services and EndpointSlices]]: a stable address in front of your pods.
7. [[09 - The Gateway API]]: the way in from outside. If your cluster uses the older API, read [[08 - Ingress]] instead.
8. [[10 - Disruptions, Eviction and Graceful Shutdown]]: how to stay available while pods are taken away.
9. [[05 - Autoscaling Pods - HPA, VPA and KEDA]]: more replicas under load.
10. [[06 - Pod Security - Security Contexts and Pod Security Standards]]: the restrictions your pod should run with.
11. [[02 - Helm]] or [[01 - Kustomize]]: one application in several environments.
12. [[11 - Designing Applications for Kubernetes]]: what the code itself must do.
13. [[04 - Troubleshooting Workloads]]: finding the fault when it does not run.

### Cluster operator standing up and running a cluster

For somebody who builds clusters and is responsible for them afterwards.

1. [[01 - Reference Architectures]]: decide what the cluster must survive before you create it.
2. [[03 - Cluster Architecture]]: the components and their connections.
3. [[04 - Node Operating System, Kernel and Runtime Setup]]: prepare the machines.
4. [[02 - Building a Cluster with kubeadm]]: create the cluster.
5. [[01 - The Network Model and CNI]]: address ranges, which cannot be changed easily later.
6. [[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]]: choose the network plugin.
7. [[03 - Cluster PKI and Certificates]]: know which certificate expires when.
8. [[05 - High Availability Control Planes]]: survive the loss of a machine.
9. [[02 - etcd for Kubernetes - Data, Sizing and Operations]]: care for the database.
10. [[12 - Cluster Hardening and Benchmarks]]: close what is open by default.
11. [[02 - Metrics and Monitoring]]: see trouble before the users do.
12. [[07 - Backup, Restore and Disaster Recovery]]: be able to start again.
13. [[13 - Break-Glass and Emergency Access]]: be able to get in when the login is broken.
14. [[06 - Upgrades, Version Skew and API Deprecations]]: stay on a supported version.
15. [[02 - Production Readiness Review]]: check all of it before the first production workload.

### Security review of a cluster

For somebody who has to judge how well a cluster is protected.

1. [[01 - The Kubernetes Threat Model and Attack Paths]]: the map of boundaries and escalation paths.
2. [[12 - Cluster Hardening and Benchmarks]]: the settings of the components, and how to read them from a running cluster.
3. [[02 - Authentication]]: who can log in, and with which credentials.
4. [[03 - Authorization and RBAC]]: who can do what, and which permissions are more powerful than they look.
5. [[04 - Service Accounts and Workload Identity]]: what a pod can do with its own identity.
6. [[05 - Admission Control, Webhooks and CEL Policies]]: what is checked before an object is stored.
7. [[06 - Pod Security - Security Contexts and Pod Security Standards]]: how the pods are restricted.
8. [[10 - Network Policies]]: who can talk to whom.
9. [[08 - Secrets Management and Encryption at Rest]]: who can read the Secrets.
10. [[09 - Image and Supply Chain Security]]: where the images come from.
11. [[11 - Multi-Tenancy]]: what tenants still share, if there are several.
12. [[13 - Break-Glass and Emergency Access]]: who holds the emergency credential, and whether its use is noticed.
13. [[03 - Events, Audit Logs and Tracing]]: whether you could reconstruct an incident afterwards.
14. [[02 - Production Readiness Review]]: how to record a finding and accept a risk.

### Troubleshooting on call

Read these before your first shift, and return to the matching section when you have the symptom in front of you.

1. [[04 - Troubleshooting Workloads]]: start here when a pod is missing, not running or not ready.
2. [[05 - Troubleshooting Cluster Networking]]: go here when the pods are healthy but cannot be reached.
3. [[06 - Troubleshooting Clusters and Nodes]]: go here when nodes or the control plane are the problem.
4. [[03 - Events, Audit Logs and Tracing]]: find out who changed what, and why a pod died.
5. [[02 - Metrics and Monitoring]]: know what a number means, and what a missing one means.
6. [[10 - Disruptions, Eviction and Graceful Shutdown]]: tell the different ways of losing a pod apart.
7. [[05 - Node Lifecycle, Heartbeats and Failure Handling]]: what happens when a node dies, and what waits for you.
8. [[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]]: objects that do not go away.
9. [[03 - Cluster PKI and Certificates]]: from a symptom to an expired certificate.
10. [[03 - Failure Case Studies]]: how real incidents went, and which first repairs made them worse.

### Understanding the internals from the source

For somebody who wants to know why Kubernetes behaves as it does. Keep the repository open at tag v1.38.0.

1. [[04 - The Kubernetes API - Objects, Groups and Versions]]: the API as a client sees it, which the rest assumes.
2. [[01 - The API Server Request Path]]: the way of a request.
3. [[02 - API Machinery - Schemes, Codecs, Conversion and Validation]]: the types and conversions on that way.
4. [[03 - Storage, Resource Versions and the Watch Cache]]: the last step of a write, and all reads.
5. [[01 - etcd Internals - Raft, MVCC and bbolt]]: what happens below the API server.
6. [[01 - Controllers, Informers and the Reconciliation Loop]]: how programs react to what is stored.
7. [[05 - Reading the Source - The Deployment Controller Line by Line]]: one real controller, and a method for reading others.
8. [[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]]: deletion and ownership.
9. [[02 - Leader Election and Leases]]: how copies of a component take turns.
10. [[01 - The Scheduler - Queue, Cycle and Framework]]: the scheduler as a further example of queue and cache.
11. [[01 - The Kubelet - Architecture and the Sync Loop]]: the agent on each node.
12. [[02 - Kubelet Pod Startup and Shutdown - From Spec to Processes]]: from a spec to processes.
13. [[04 - Container Runtimes - CRI, containerd and runc]]: the programs below the kubelet.
14. [[05 - kube-proxy and the Service Data Plane]]: from a Service to kernel rules.
15. [[04 - API Priority and Fairness]]: how the API server protects itself.

### Platform engineer building on the API

For somebody who adds custom resources, controllers or operators.

1. [[04 - The Kubernetes API - Objects, Groups and Versions]]: versions, status and conflicts.
2. [[06 - Declarative Management and Server-Side Apply]]: field ownership, which every controller has to respect.
3. [[01 - API Aggregation and Other Extension Points]]: the map and the decision guide, to check that you need a controller at all.
4. [[01 - Custom Resources and CRDs]]: define the type.
5. [[01 - Controllers, Informers and the Reconciliation Loop]]: understand the loop before you write one.
6. [[02 - Programming Against the API - client-go and Friends]]: how a program works with objects.
7. [[04 - Writing Controllers with controller-runtime]]: write the controller.
8. [[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]]: finalizers and owner references done right.
9. [[06 - Testing and Debugging Controllers]]: find the bugs that a happy path hides.
10. [[05 - Advanced Controller Design]]: stale caches, outside systems and crashes.
11. [[03 - Authorization and RBAC]]: give the controller small permissions.
12. [[05 - Admission Control, Webhooks and CEL Policies]]: validate objects, if possible without a server of your own. If not, continue with [[02 - Writing Admission Webhooks]].
13. [[08 - Operators - Patterns, Pitfalls and Lifecycle]]: decisions above the code, and life after the first release.
14. [[09 - Building an Operator Step by Step]]: all of it in one program.
15. [[03 - Conversion Webhooks and Moving a Type Through Versions]]: the day your type has to change.
16. [[07 - Controller Performance and Scale]]: when the number of objects grows.

### Connecting your own infrastructure

For somebody who runs Kubernetes on machines, networks or hardware that no existing product supports.

1. [[03 - Cluster Architecture]]: which component talks to whom.
2. [[01 - API Aggregation and Other Extension Points]]: the map of all extension points.
3. [[04 - The Built-in Controllers and the Cloud Controller Manager]]: what a cluster expects from its infrastructure.
4. [[03 - Writing a Cloud Controller Manager]]: machines, zones and load balancers.
5. [[01 - The Network Model and CNI]] and [[01 - Writing a CNI Plugin]]: the pod network.
6. [[03 - CSI and How Storage Drivers Work]] and [[02 - Writing a CSI Driver]]: storage.
7. [[08 - Devices, GPUs and Dynamic Resource Allocation]] and [[02 - Writing Device Plugins and DRA Drivers]]: special hardware.
8. [[03 - Node and Runtime Hooks - NRI, OCI Hooks and Credential Providers]]: small changes on the node.
9. [[01 - Writing a Scheduler Plugin]]: placement rules that follow from your hardware.

### Running stateful workloads

For somebody who wants to run a database or a queue on a cluster.

1. [[05 - StatefulSets]]: identity, order, and what this kind does not do.
2. [[02 - Persistent Volumes, Claims and Storage Classes]]: claims, volumes, and what happens to the data.
3. [[05 - Storage Backends Compared - Cloud Block, Ceph, Longhorn and Local]]: what is behind the volume, and how it fails.
4. [[03 - CSI and How Storage Drivers Work]]: why a volume is stuck after its node died.
5. [[05 - Node Lifecycle, Heartbeats and Failure Handling]]: the timeline of a dead node.
6. [[03 - Placement - Affinity, Taints and Topology Spread]]: keep replicas on different machines and in different zones.
7. [[10 - Disruptions, Eviction and Graceful Shutdown]]: budgets and drains.
8. [[06 - Running Stateful Workloads]]: put it together, with failover and performance.
9. [[04 - Volume Snapshots, Clones and Data Sources]]: copies of volumes, and what they are worth.
10. [[08 - Operators - Patterns, Pitfalls and Lifecycle]]: judge the operator that you want to trust.
11. [[07 - Backup, Restore and Disaster Recovery]]: recovery of the cluster around the database.

### Preparing for an upgrade to v1.38

For somebody whose cluster runs v1.37 or older.

1. [[06 - Upgrades, Version Skew and API Deprecations]]: the order, the version rules, and the list of what to check for v1.38.
2. [[01 - The Kubernetes Project - SIGs, KEPs and Releases]]: read the changelog for the changes that affect you.
3. [[01 - Reference Architectures]]: find the version that all of your components support. It may not be 1.38 yet.
4. [[07 - Backup, Restore and Disaster Recovery]]: have a tested way back before you begin.
5. [[02 - etcd for Kubernetes - Data, Sizing and Operations]]: the etcd version that belongs to the release.
6. [[04 - Container Runtimes - CRI, containerd and runc]]: the container runtime version on the nodes.
7. [[03 - CNI Plugins in Depth - Calico, Cilium and Flannel]]: the versions that your network plugin supports.
8. [[04 - Cluster Add-ons - cert-manager, external-dns and Friends]]: the order and support tables of the add-ons.
9. [[01 - Custom Resources and CRDs]]: your own API types, and old versions of them that are still stored.
10. [[10 - Disruptions, Eviction and Graceful Shutdown]]: drain nodes without failed requests.
11. [[06 - Troubleshooting Clusters and Nodes]]: if something breaks on the way.

If a provider runs your control plane, begin with its chapter in [[Kubernetes/12 Platforms/_landing]], because the provider decides which versions you can choose.

### MicroK8s or EKS user

Read the chapter for your platform first. It tells you which statements in the rest of the book do not hold for you.

On MicroK8s:

1. [[02 - MicroK8s - What Differs]]: how it differs, and which defaults to change before you trust the cluster.
2. [[03 - Authorization and RBAC]]: permissions, because authorization is off by default there.
3. [[05 - High Availability Control Planes]]: what several control plane nodes protect against. The datastore is another one, but the idea of a majority is the same.
4. [[07 - Backup, Restore and Disaster Recovery]]: what a backup of a cluster must contain. An etcd snapshot is not possible with the default datastore, so take the procedure from the first chapter of this list.
5. [[05 - Storage Backends Compared - Cloud Block, Ceph, Longhorn and Local]]: what stands behind the storage you use.
6. [[06 - Troubleshooting Clusters and Nodes]]: the method for a broken cluster. Use the first chapter of this list for where the logs and settings are.

On EKS:

1. [[01 - EKS - What Differs]]: what AWS runs, what is yours, and which settings you can change.
2. [[04 - Service Accounts and Workload Identity]]: how pods get an identity that other systems trust.
3. [[03 - Authorization and RBAC]]: the Kubernetes half of the two authorization systems.
4. [[01 - The Network Model and CNI]]: address planning, which decides how many pods fit.
5. [[10 - Network Policies]]: network policies, whose enforcement you must switch on.
6. [[06 - Autoscaling Nodes - Cluster Autoscaler and Karpenter]]: how nodes are added and removed.
7. [[06 - Upgrades, Version Skew and API Deprecations]]: version support, add-ons and node upgrades.
8. [[09 - Cost and Efficiency]]: what the cluster costs and why.

## Related series

- [[Networking/_landing]]: computer networking from the link layer to the application layer. The chapters here link to it for packet-level background, such as address translation, tunnels, DNS and TLS, instead of repeating it.
- [[00 - How to Read This Book]]: the entry of the book on Argo CD and GitOps. It continues where [[03 - GitOps and Progressive Delivery]] stops.

## You have finished when…

- [ ] You can follow a Deployment from `kubectl apply` to traffic, and name the component, the API call and the object that changes at each step.
- [ ] You can roll out a new version and drain a node without failed requests, and explain which setting closes which gap.
- [ ] You can choose requests and limits, and explain a throttled, a killed and an evicted container from the kernel's and the kubelet's side.
- [ ] You can trace a packet from a client to a pod, and say where its address is rewritten, where it can be dropped and who decides that.
- [ ] You can say what happens to a pod, its volume and its data when its node loses power, with approximate times, and which step waits for a person.
- [ ] You can read a `FailedScheduling` event, and predict what the pod and node autoscalers will do next.
- [ ] You can name the ways from a compromised pod to the whole cluster, and the control that closes each one.
- [ ] You can explain how a write is stored, how a controller learns about it, and why stale data does no lasting harm.
- [ ] You can build a cluster, upgrade it in the right order, and restore it from a backup that you have tested.
- [ ] You can find the lowest broken layer of a cluster when `kubectl` gets no answer.
- [ ] You can design a custom resource and a controller that are safe to run twice and safe to upgrade.
- [ ] You can defend a cluster design: what it survives, what it does not, what it costs, and which of its decisions are for life.

If one of these is unclear, the tables above name the chapter to go back to.

**Next:** [[Kubernetes/01 Foundations/_landing]]
