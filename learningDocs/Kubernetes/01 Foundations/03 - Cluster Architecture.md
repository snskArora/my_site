#kubernetes #fundamentals

# Cluster Architecture

> [!abstract] What you will learn
> - Which programs make up a cluster, what each one is responsible for, and what it never does.
> - Why almost every connection goes through the API server, and which few do not.
> - Who dials whom, on which port, and with which credential.
> - How the control plane itself is started, including the trick of running it as static pods.
> - How several copies of a component share work, or take turns using Leases.
> - What the Konnectivity service solves when the control plane cannot reach the nodes.
> - What keeps working, and what silently stops, when each component is down.

## Summary

A Kubernetes **cluster** is a set of machines run as one system. It has two parts. The **control plane** stores what you asked for and makes decisions. The **nodes** are the machines that run your containers. Containers run inside **pods**, the smallest unit Kubernetes places on a node.

The control plane is a handful of separate programs, and they do not call each other directly. The scheduler never sends a command to a node, and the controllers never send one to the scheduler. Each program connects to one hub, the **API server**, reads the objects it cares about, and writes its results back as changes to objects. An **object** is a stored API record, such as one pod or one node. The API server is the only component that normally talks to **etcd**, the database behind it.

Three consequences explain most of this file:

- **The API server is the hub.** Access control, validation and storage happen in one place. If it is down, nothing can change.
- **Components act on what they last knew.** A node that loses the control plane keeps running its pods. Existing traffic keeps flowing. The cluster stops *adapting*, but it does not stop *running*.
- **Most components keep no important state of their own.** You can restart or replace the scheduler or a controller, and it rebuilds its view from the API server. etcd is the exception: it holds the state.

| Component | Runs on | One-line job |
|---|---|---|
| `kube-apiserver` | Control plane | Serves the Kubernetes API; the hub for everything else |
| `etcd` | Control plane, or its own machines | Stores every object |
| `kube-scheduler` | Control plane | Picks a node for each pod that has none |
| `kube-controller-manager` | Control plane | Runs the built-in control loops |
| `cloud-controller-manager` | Control plane, or as an add-on | Connects the cluster to a cloud provider; optional |
| `kubelet` | Every node | Makes the node run the pods assigned to it |
| Container runtime | Every node | Pulls images and runs containers |
| `kube-proxy` | Every node, usually | Programs the node so that Service addresses reach pods; optional |
| CNI plugin | Every node | Gives each pod an address and connects it to the network |
| Cluster DNS | Ordinary pods | Turns Service names into addresses |

This file is the map. [[01 - How Kubernetes Works - From kubectl apply to a Running Container]] follows one request across it, and later files open up each component. Everything here describes Kubernetes v1.38.

## The control plane

"Control plane" names a role, not a machine. Its programs can run on any machine in the cluster, but setup tools usually put them together on dedicated ones and keep ordinary workloads off those. The tool kubeadm does this with a **taint**, a mark that repels pods which do not explicitly tolerate it: `node-role.kubernetes.io/control-plane:NoSchedule`. Such a machine normally runs a kubelet too, so it also appears as a node.

### kube-apiserver

The API server exposes the Kubernetes API over HTTPS. For each request it establishes who is calling, checks that they may do this, applies policy, validates the object, and reads or writes etcd. It also serves **watches**: long-lived requests over which it streams changes to objects as they happen. Watches are how every other component learns that there is something to do.

It keeps its durable state in etcd, not on its own disk. That is why you can run several copies, all active at once, behind a load balancer. The request path is covered in [[01 - The API Server Request Path]].

### etcd

etcd is a consistent key-value store: every member agrees on one order of writes. It holds the data for all API objects. The Kubernetes documentation describes access to etcd as equivalent to root permission in the cluster, because anyone who can write to it bypasses every check the API server makes. Ideally only the API server can reach it.

etcd survives failures by keeping copies on several **members** and accepting a write only when a majority, called a **quorum**, has it. See [[02 - etcd for Kubernetes - Data, Sizing and Operations]] for operation, and [[47 - State Replication, Consensus and Storage Protocols]] for the consensus theory.

### kube-scheduler

The scheduler watches for pods that have no node assigned. For each one it filters out nodes that cannot run it, scores the rest, and records its choice through the API server. That record, a **binding**, sets the pod's `spec.nodeName`. The scheduler does not start anything. The kubelet on the chosen node notices the assignment and acts. Details are in [[01 - The Scheduler - Queue, Cycle and Framework]].

### kube-controller-manager

A **controller** is a loop that compares the desired state in an object's `spec` with what exists, then acts to close the gap. The controller manager runs the built-in controllers. Each is logically a separate process, but they are compiled into one binary and run in one process to reduce complexity. Examples:

- The Deployment and ReplicaSet controllers create and remove objects so that the right number of pods exists.
- The node controller notices nodes that have stopped reporting.
- The EndpointSlice controller lists which pods stand behind each Service.
- The ServiceAccount controller creates the default identity in each new namespace.

[[04 - The Built-in Controllers and the Cloud Controller Manager]] tours them, and [[01 - Controllers, Informers and the Reconciliation Loop]] explains how they are built.

### cloud-controller-manager

This component holds the logic that is specific to a cloud provider. It typically runs three controllers:

- The **node controller** adds cloud details, such as region and addresses, to Node objects, and removes a Node whose machine was deleted in the cloud.
- The **route controller** sets up cloud routes so pods on different nodes can reach each other.
- The **service controller** creates cloud load balancers for Services that ask for one.

It is separate so that providers can release at their own pace. The provider code that once lived inside Kubernetes has been removed (KEP-2395, stable since v1.31). A KEP is a Kubernetes Enhancement Proposal, the project's design document for a change. A cluster on your own hardware normally has no cloud controller manager.

## The node

### kubelet

The kubelet is the agent on every node. It watches the API server for pods assigned to its node, and makes the local machine match. It asks the container runtime to start and stop containers, mounts volumes, runs health checks, and reports status back. It ignores containers that Kubernetes did not create.

The kubelet normally runs as a system service, not as a pod, because something has to be running before pods can exist. See [[01 - The Kubelet - Architecture and the Sync Loop]].

### Container runtime

The runtime, such as containerd or CRI-O, pulls images and runs containers. The kubelet talks to it over a local socket using the **Container Runtime Interface (CRI)**, a gRPC API that lets Kubernetes work with any compliant runtime. gRPC is a remote procedure call protocol. The kubelet's default endpoint is `unix:///run/containerd/containerd.sock`. See [[04 - Container Runtimes - CRI, containerd and runc]].

### CNI plugin

Kubernetes defines what the pod network must provide but does not implement it. A plugin does that, through the **Container Network Interface (CNI)**, a specification for programs that connect a container to a network. The container runtime loads and calls the plugin, not the kubelet: the kubelet flags for it were removed in v1.24. Many plugins also run an agent on each node that sets up routes or tunnels. Without a working plugin, nodes stay `NotReady` and ordinary pods cannot start. See [[01 - The Network Model and CNI]].

### kube-proxy

A **Service** gives a changing group of pods one stable address. kube-proxy watches Services and EndpointSlices, and writes packet-handling rules into the node's kernel so that traffic to the Service address goes to one of the pods. In its usual modes, packets are handled by those kernel rules and do not pass through the kube-proxy process. This matters when it crashes, as shown below.

kube-proxy is optional: some network plugins do the same job themselves. See [[05 - kube-proxy and the Service Data Plane]].

## Add-ons

An **add-on** is a cluster feature that runs as ordinary Kubernetes objects, usually in the `kube-system` namespace.

| Add-on | What it provides | Needed? |
|---|---|---|
| Cluster DNS (usually CoreDNS) | Names for Services | Every cluster should have it |
| CNI plugin agents | The pod network | A CNI plugin is required; the agent depends on the plugin |
| metrics-server | CPU and memory figures for `kubectl top` and for autoscaling pods | Only if you use those |
| Dashboard, monitoring, log collection | Visibility | Optional |

kubeadm v1.38 deploys CoreDNS v1.15.0, and names its Service `kube-dns` for compatibility with an older DNS server. See [[07 - Cluster DNS and Service Discovery]].

## Who talks to whom

Kubernetes documentation calls this a **hub-and-spoke** pattern. All API use from nodes, and from the pods on them, ends at the API server. No other control plane component is designed to expose a remote service.

```mermaid
flowchart LR
  user["kubectl, CI, users"] -->|"6443"| api["kube-apiserver"]
  sched["kube-scheduler"] -->|"6443"| api
  kcm["kube-controller-manager"] -->|"6443"| api
  ccm["cloud-controller-manager"] -->|"6443"| api
  api -->|"2379"| etcd[("etcd")]
  ccm --> cloud["Cloud provider API"]
  subgraph node["Each node"]
    kubelet["kubelet"] -->|"CRI socket"| rt["Container runtime"]
    rt -->|"runs"| cni["CNI plugin"]
    proxy["kube-proxy"] -->|"writes rules"| kern["Linux kernel"]
  end
  kubelet -->|"6443"| api
  proxy -->|"6443"| api
  api -.->|"10250: logs, exec, port-forward"| kubelet
```

Arrows point from the side that opens the connection. The dotted arrow is the important exception: the API server dials the kubelet.

### Why a hub

The design has costs: the API server is a shared dependency and must be sized and protected. It buys a lot in return (this list is our summary):

- **One place for security.** Every action passes the same authentication, authorization and policy, and can be recorded in one audit log.
- **Loose coupling.** Components agree on objects, not on each other's addresses or versions. You can replace the scheduler without telling the kubelet.
- **Recovery without replay.** A component that was down reads the current state and continues. Nobody has to resend missed commands.
- **Simple firewalls.** Nodes need to reach one endpoint.

### Connections and credentials

Two kinds of credential appear below. A **client certificate** is an X.509 certificate that proves the caller's identity during the TLS (Transport Layer Security) handshake. A **service account token** is a signed token that identifies a program running in the cluster. The names in the table are the ones kubeadm uses.

| From | To | Default port | Credential presented |
|---|---|---|---|
| kubectl, users | API server | 6443 | Client certificate, token or external login |
| kube-scheduler | API server | 6443 | Client certificate, user `system:kube-scheduler` |
| kube-controller-manager | API server | 6443 | Client certificate, user `system:kube-controller-manager` |
| kubelet | API server | 6443 | Client certificate, user `system:node:<nodeName>`, group `system:nodes` |
| kube-proxy | API server | 6443 | Service account token with kubeadm; a client certificate in some other setups |
| CoreDNS and other pods | API server, through the `kubernetes` Service | 443 on the Service | Service account token |
| API server | etcd | 2379 | Client certificate signed by the etcd certificate authority |
| etcd member | etcd member | 2380 | Peer certificate, checked in both directions |
| API server | kubelet | 10250 | Client certificate, user `kube-apiserver-kubelet-client` |
| API server | Admission webhooks and aggregated API servers | Set by you | Depends on the configuration |
| kubelet | Container runtime | Local socket | File permissions on the socket |

[[03 - Cluster PKI and Certificates]] lists every certificate. [[02 - Authentication]] explains how identities are established.

Two details in this table often cause confusion:

- **Port 6443 or 443.** 6443 is the default. Many clusters publish 443 instead, either directly or on a load balancer in front.
- **Pods use a Service to reach the API server.** The `kubernetes` Service in the `default` namespace has a virtual address that kube-proxy redirects to the API server. So kube-proxy cannot depend on that address itself. kubeadm gives it the real control plane endpoint in a ConfigMap.

### Listening ports

| Port | Component | Reachable from | Purpose |
|---|---|---|---|
| 6443 | API server | Everyone who uses the API | Kubernetes API |
| 2379, 2380 | etcd | API servers and etcd members only | Client and peer traffic |
| 10250 | kubelet | Control plane, and metrics-server if used | kubelet API |
| 10248 | kubelet | Same host | Health check, on `127.0.0.1` by default |
| 10256 | kube-proxy | Load balancers | Health check |
| 10249 | kube-proxy | Same host by default | Metrics |
| 10257 | kube-controller-manager | Same host | Health and metrics |
| 10258 | cloud-controller-manager | Same host | Health and metrics |
| 10259 | kube-scheduler | Same host | Health and metrics |
| 30000-32767 | Every node, TCP and UDP | Clients of NodePort Services | NodePort range |

"Reachable from" is the intended use. The controller manager and scheduler flags default to listening on all addresses (`--bind-address` is `0.0.0.0`). kubeadm sets both to `127.0.0.1`. The pod network needs its own ports, which depend on the plugin.

### When the API server dials out

The API server opens connections toward the nodes for two purposes.

**To the kubelet**, to fetch logs, attach to or execute in containers, and forward ports. The kubelet endpoint uses HTTPS, but by default the API server does not verify the kubelet's serving certificate.

> [!warning] The path from API server to kubelet is not safe on an untrusted network by default
> **Documented:** without `--kubelet-certificate-authority`, the connection is open to a man-in-the-middle attack. Set that flag, or carry this traffic over a protected path such as Konnectivity.

**To nodes, pods and Services**, through the API server's proxy feature. These connections default to plain HTTP. Even with an `https:` prefix, the certificate is not validated. The documentation says they are not currently safe over untrusted or public networks.

The kubelet must also check who is calling *it*. The defaults depend on how it is configured. With no configuration file, the command-line defaults allow anonymous requests and authorize everything. With a kubelet configuration file, anonymous access defaults to off and authorization defaults to `Webhook`, which means the kubelet asks the API server whether the caller is allowed. See [[12 - Cluster Hardening and Benchmarks]].

## The Konnectivity service

The connections above assume the API server can reach every node. Often it cannot. A provider may run the control plane in a separate network, and that network may even use the same address ranges as yours. The nodes can dial out to the API server, but nothing can dial in.

The **Konnectivity service** turns the direction around:

1. A **Konnectivity server** runs in the control plane network.
2. **Konnectivity agents** run in the node network, and *they* open connections to the server and hold them open.
3. When the API server wants to reach a kubelet, it hands the connection to the Konnectivity server, which passes it through an agent's existing tunnel. The agent makes the last hop.

```mermaid
flowchart LR
  subgraph cp["Control plane network"]
    api["kube-apiserver"] -->|"local socket or TCP"| ks["Konnectivity server"]
  end
  subgraph nn["Node network"]
    ag["Konnectivity agent"] --> k["kubelet, port 10250"]
    ag --> s["Pods and Services"]
  end
  ag ==>|"agent dials out and keeps the tunnel open"| ks
```

It proxies at TCP level, so TLS between the API server and the kubelet still runs end to end. The feature has been beta since v1.18. It replaces SSH tunnels, an older mechanism for the same purpose. The server and agent come from a separate project, `kubernetes-sigs/apiserver-network-proxy`.

You enable it with a file passed to the API server's `--egress-selector-config-file` flag. The file says how to reach each class of destination: `cluster` (kubelets, pods, Services), `etcd`, or `controlplane`. This is adapted from the documentation's example:

```yaml
apiVersion: apiserver.k8s.io/v1beta1
kind: EgressSelectorConfiguration
egressSelections:
- name: cluster
  connection:
    proxyProtocol: GRPC
    transport:
      uds:
        udsName: /etc/kubernetes/konnectivity-server/konnectivity-server.socket
```

> [!tip] Match the release
> The documentation's example manifests use image tag `v0.0.37`. The project itself recommends, for Kubernetes v1.28 and later, the release whose minor version matches your Kubernetes minor version.

## How the control plane is started

There is a circular problem here. Pods are created through the API server, so how can the API server run as a pod? The documentation lists four arrangements:

| Arrangement | How it works | Note |
|---|---|---|
| Traditional | Programs run directly on machines, often as systemd services | Fully outside Kubernetes |
| Static pods | A kubelet starts them from local files | What kubeadm does |
| Self-hosted | The control plane runs as pods managed by Deployments or StatefulSets | Needs a running cluster to host it |
| Managed | A cloud provider runs it | You see only the API endpoint |

### Static pods

A **static pod** is managed directly by one kubelet, from a manifest file on that node, without the API server. A **manifest** is the YAML description of an object. The kubelet reads the directory named by `staticPodPath` in its configuration. kubeadm uses `/etc/kubernetes/manifests` and writes four files there: `etcd.yaml`, `kube-apiserver.yaml`, `kube-controller-manager.yaml` and `kube-scheduler.yaml`.

This breaks the circle. systemd starts the kubelet. The kubelet reads the files and starts the containers. Once the API server answers, the kubelet registers its node and joins the cluster it has just started.

A static pod manifest is an ordinary pod manifest:

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: static-web
  namespace: kube-system
spec:
  hostNetwork: true
  containers:
  - name: web
    image: registry.example.com/web:1.0
```

`hostNetwork: true` makes the pod use the node's own network. Control plane pods need this because they must run before any pod network exists.

So that you can see static pods, the kubelet creates a **mirror pod** in the API for each one. Its name is the pod name plus the node name, such as `kube-apiserver-cp-1`. The mirror is read-only in effect. If you delete it, the static pod keeps running and the kubelet creates the mirror again. To change a static pod, change its file.

> [!warning] Do not keep backups in the static pod directory
> **Documented:** the kubelet reads every file there whose name does not start with a dot, whatever the extension. A copy named `kube-apiserver.yaml.backup` defines a second pod with the same name, the result is undefined, and the old settings can silently win. Keep backups elsewhere.

Static pods cannot refer to other API objects, such as Secrets or ConfigMaps. That is why control plane certificates are mounted from host files. For an agent on every node, use a DaemonSet instead ([[06 - DaemonSets]]), because static pods cannot be rolled out or rolled back centrally.

### Managed control planes

With a managed service, the provider runs the control plane and hides most of it. The architecture is the same, but your access is not. As a general guide, which you should check against your provider:

- You normally cannot read etcd, set API server flags, or see control plane pods.
- You still own the nodes to some degree, plus add-ons, workloads and access rules.
- The control plane sits in another network, so the node-to-control-plane path is something you must keep open.

See [[01 - EKS - What Differs]] and [[03 - GKE and AKS - What Differs]].

## Several copies: sharing work or taking turns

For high availability you run more than one copy of each control plane component. They cooperate in three different ways.

| Component | With several copies | Why |
|---|---|---|
| API server | All active, behind a load balancer | State is in etcd, so any copy can answer |
| etcd | All members hold the data; a majority must agree | Consistency |
| Scheduler, controller manager, cloud controller manager | One active leader, the rest on standby | Two active copies would do the same work twice and conflict |

### Leases and leader election

The components that take turns coordinate through a **Lease**, a small object in the `coordination.k8s.io` API group. It records who holds it, when it was last renewed, and how long it is valid.

All copies try to take the same Lease, for example `kube-scheduler` in `kube-system`. The API server accepts only one of several competing updates, because each update must be based on the current version of the object. The winner becomes leader and keeps renewing. If renewals stop, the Lease expires and a standby takes it.

The defaults for the scheduler and controller manager are:

| Flag | Default | Meaning |
|---|---|---|
| `--leader-elect` | `true` | Take part in the election |
| `--leader-elect-lease-duration` | 15s | How long a standby waits after the last renewal it saw |
| `--leader-elect-renew-deadline` | 10s | How long a leader keeps trying to renew before it gives up |
| `--leader-elect-retry-period` | 2s | Time between attempts |

The renew deadline is shorter than the lease duration on purpose. A leader that is cut off gives up after 10 seconds of failed attempts, which is about 12 seconds after its last successful renewal, before anyone else may start at 15. [[02 - Leader Election and Leases]] derives these numbers. By default "gives up" means that the process exits, and its supervisor starts it again as a standby.

Three feature gates change this behaviour. A feature gate is a named switch for a feature that is not yet final. All three are off by default in v1.38:

| Feature gate | Stage | Effect |
|---|---|---|
| `CoordinatedLeaderElection` | Beta (since v1.33) | The control plane picks the leader by version, preferring the oldest, which helps during upgrades. Also needs the `coordination.k8s.io/v1beta1` API enabled |
| `ControllerManagerReleaseLeaderElectionLockOnExit` | Alpha (since v1.36) | The controller manager releases its Lease during a handover instead of letting it expire |
| `LeaderElectionRecovery` | Alpha (new in v1.38) | The controller manager stays up when it cannot renew, blocks its own writes, and resumes if it renews again |

### Leases for other purposes

- **Node heartbeats.** Each node has a Lease with its own name in the `kube-node-lease` namespace. The kubelet renews it to show that the node is alive. A Lease is tiny, so this costs far less than rewriting the whole Node object. See [[05 - Node Lifecycle, Heartbeats and Failure Handling]].
- **API server identity.** Each API server publishes a Lease named `apiserver-<hash>` in `kube-system`, so you can count the running copies. Feature gate `APIServerIdentity`, beta and on by default.

## What keeps working when a component is down

This is the most useful table to remember in an incident. Rows marked D follow the Kubernetes documentation. Rows marked R are our reasoning from the documented roles, so test them on your own setup.

| Down | Still works | Stops working | |
|---|---|---|---|
| One API server of several | Everything, once the load balancer drops it | Connections to that copy break and must be reopened | R |
| All API servers | Running pods and existing Service traffic, unless they need the API | All changes: create, update, scale, schedule. `kubectl` fails | D |
| etcd, a minority of members | Everything | Nothing, but there is less margin left | D |
| etcd, quorum lost | Running pods may continue | No change to cluster state; no new pods can be scheduled. Treat the API as down | D |
| Scheduler | Running pods; pods that already have a node | New pods stay `Pending` | R |
| Controller manager | Running pods; direct edits to objects; scheduling of pods that already exist | Scaling, rollouts, replacing lost pods, updating endpoints, detecting dead nodes | R |
| Cloud controller manager | Existing pods, load balancers and routes | New load balancers and routes. New nodes stay unschedulable | D for nodes, R for the rest |
| kubelet on one node | Containers already running there | Starting, restarting and probing on that node. The node becomes `NotReady`, and its pods are later replaced elsewhere | D |
| Container runtime on one node | Containers usually keep running, depending on the runtime | Starting containers, `exec` probes. The node reports `NotReady` | D |
| kube-proxy on one node | Existing Service rules in the kernel | Updates. Rules go stale as pods change, so some connections go to pods that are gone | R |
| CNI agent on one node | Usually existing pod traffic | Usually new pods on that node; route updates | R, varies by plugin |
| Cluster DNS | Connections by IP address, and open connections | Name lookups, so most applications soon fail | R |
| metrics-server | Workloads | `kubectl top`, and autoscaling based on CPU or memory | R |
| Konnectivity (if used) | Nodes calling the API server, and workloads | `kubectl logs`, `exec`, `port-forward`, and calls from the API server to webhooks in the cluster | R |

Four points deserve more explanation.

**A control plane outage is quiet at first.** Users of your application may see nothing. The danger is a *second* failure: with the control plane down, a dead node or crashed node agent is not noticed or repaired. The time you have depends on how often things break and how much traffic varies.

**A crashed container is still restarted.** The kubelet does that locally, from the pod it already knows, as long as the kubelet process itself is not restarted during the outage ([[01 - The Kubelet - Architecture and the Sync Loop]]). It needs the API server to learn about new pods, not to look after existing ones. The restart can still fail if it needs something new, such as an image that is not on the node. A *reboot* during the outage is different. The kubelet keeps no copy of its API pods to start from, so only static pods come back until the API server returns. (This is derived from the kubelet source, where pods come from the API or from static sources.)

**Losing the scheduler and losing the controller manager look different.** Without the scheduler, new pods exist but stay `Pending`. Without the controller manager, the new pods never appear at all.

**An etcd outage can restart the API server.** The API server's `/livez` check includes etcd, and kubeadm uses `/livez` as the liveness probe. So in a long etcd outage the kubelet restarts the API server repeatedly. Look at etcd before blaming a crash-looping API server.

## Worked examples

> [!info] Illustrative
> Built from the v1.38 documentation and source, with invented names and round numbers. Nothing here was captured from a running cluster.

### Reading a log: the path that reverses direction

You run `kubectl logs web-1`. The pod is on node `node-a`.

```mermaid
sequenceDiagram
  participant U as kubectl
  participant A as kube-apiserver
  participant K as kubelet on node-a
  U->>A: GET /api/v1/namespaces/default/pods/web-1/log (port 6443)
  A->>A: Authenticate and authorize the user for pods/log
  A->>A: Read the pod: nodeName is node-a, so look up the address of node-a
  A->>K: GET /containerLogs/default/web-1/web (port 10250)
  K->>A: Is kube-apiserver-kubelet-client allowed on nodes/proxy?
  A-->>K: Allowed
  K-->>A: Log lines from the file on node-a
  A-->>U: Log lines
```

1. kubectl knows only the API server. It never contacts the node.
2. The API server checks the *user*, then finds the node from `spec.nodeName`.
3. The API server dials the kubelet and presents *its own* client certificate. The kubelet never sees the user's identity.
4. With `Webhook` authorization, the kubelet asks the API server whether that identity may do this. The answer can be cached.
5. The kubelet reads the log and streams it back.

This explains a common symptom. If a firewall blocks port 10250 from the control plane to the node, `kubectl get pods` works, because that data is in etcd. `kubectl logs` and `kubectl exec` fail, because only the kubelet can answer.

### How long is a control plane without a scheduler?

Three schedulers run with default settings. The leader's machine loses power just after a renewal. Call that renewal time 0.

- A standby checks the Lease at a random interval between 2 and 4.4 seconds: the retry period of 2 s, plus up to 1.2 times that as jitter.
- It starts its 15-second wait when it *sees* the last renewal, which is between 0 and 4.4 s.
- So the Lease counts as expired for that standby between 15 s and 19.4 s.
- Its next attempt comes up to 4.4 s after that.

The gap is therefore between about 15 and 24 seconds, ignoring request latency. With two standbys, the faster one wins, so it is usually less than the maximum. New pods wait as `Pending` in that time, and running pods are unaffected.

If the leader loses only its *network*, it stops at about 12 s (a 2 s wait after the last renewal, then the 10 s renew deadline), about 3 s before a standby can take over. Standbys measure time from their own observation, not from timestamps in the Lease, so clocks that disagree do not break this.

### How many etcd members can fail?

A majority of *n* members is *n* divided by 2, rounded down, plus 1.

| Members | Majority | Failures survived |
|---|---|---|
| 1 | 1 | 0 |
| 2 | 2 | 0 |
| 3 | 2 | 1 |
| 4 | 3 | 1 |
| 5 | 3 | 2 |

Going from 3 to 4 members adds a machine that can fail but no extra tolerance. Two members are worse than one, because losing either stops writes. This is why etcd clusters have an odd size. A cluster with two control plane machines, each with an etcd member, is *not* highly available. See [[05 - High Availability Control Planes]].

### A node dies while everything else is healthy

1. The kubelet on `node-a` renews its Lease every 10 s, a quarter of the 40 s lease duration. It stops at time 0.
2. The node controller checks nodes every 5 s and allows a 50 s grace period. At 40 to 60 s (the last renewal can be up to 10 s older than the failure, and the controller can notice it up to 5 s late) it sets the node's `Ready` condition to `Unknown`, and adds a taint for unreachable nodes.
3. The node's pods are marked not ready, so the EndpointSlice controller stops offering them to Services.
4. Pods tolerate the taint for 300 s by default. At 340 to 360 s they are marked for deletion. [[05 - Node Lifecycle, Heartbeats and Failure Handling]] derives both ranges.
5. The ReplicaSet controller creates replacements, the scheduler places them, and other kubelets start them.

[[01 - How Kubernetes Works - From kubectl apply to a Running Container]] traces the same event object by object.

Now repeat this with the controller manager down. Step 2 never happens. The Lease expires, but nobody is looking. The Node object still says `Ready`, its pods still look healthy, and Services keep sending traffic to a dead machine. A cluster that looks perfect in `kubectl get nodes` can simply be a cluster that has stopped observing.

## Good practice

- **Documented:** let only the API servers and etcd members reach ports 2379 and 2380, and require client certificates.
- **Documented:** run etcd with an odd number of members. A five-member cluster is recommended in production. [[05 - High Availability Control Planes]] discusses when three members are enough.
- **Documented:** set `--kubelet-certificate-authority`, or tunnel the API-server-to-kubelet path, when that network is not trusted.
- **Documented:** keep backups of static pod manifests outside the static pod directory.
- **Rule of thumb:** give clients and nodes a stable name or load balancer address for the API server, even with one control plane machine. Certificates and kubeconfig files embed that address, so changing it later is painful. Test by moving the name to another machine in a scratch cluster.
- **Rule of thumb:** keep ordinary workloads off control plane nodes in production. A pod that exhausts memory or disk there can take etcd down with it.
- **Rule of thumb:** alert on the *absence* of a leader and on Lease age, not only on process health. A scheduler can be running and still not be leading. Test by stopping all copies in a scratch cluster and checking that the alert fires.
- **Rule of thumb:** make sure applications do not need the Kubernetes API to serve traffic. Then a control plane outage stays invisible to users. Test by blocking API access for a test workload.

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| `kubectl` cannot connect, but the application still serves users | API server down, or its load balancer or network path is broken | Check the API server container on the node with `crictl`; then check etcd and certificates |
| API server restarts every few minutes | etcd is unhealthy, so `/livez` fails | Fix etcd first: quorum, disk space, disk latency |
| New pods stay `Pending` with no events | No scheduler is leading | Check the `kube-scheduler` Lease and the scheduler logs |
| A Deployment is created but no pods appear | Controller manager down or not leading | Check the `kube-controller-manager` Lease and logs |
| `kubectl get` works, `kubectl logs` and `exec` fail | The API server cannot reach the kubelet on 10250 | Open the port, or repair the Konnectivity agents |
| All nodes show `NotReady` just after installation | No CNI plugin installed | Install one |
| New cloud nodes never receive pods | Taint `node.cloudprovider.kubernetes.io/uninitialized` was never removed | Repair the cloud controller manager |
| A Service works from some nodes only | kube-proxy is not updating rules on the others | Restart kube-proxy there and read its logs |
| An edit to a control plane pod has no effect | The mirror pod was edited, not the file | Change the manifest file on that node |
| A control plane setting returns to an old value | A backup file is in the static pod directory | Move the backup elsewhere |

## Debugging

Work from the hub outward. If the API server is unhealthy, nothing you read through it is reliable.

**1. Is the API server ready?** The verbose form lists each check, including etcd:

```bash
kubectl get --raw='/readyz?verbose'
```

`/livez` tells you whether the process should be restarted, and `/readyz` whether it should receive traffic. `/healthz` has been deprecated for the API server since v1.16.

**2. Is there a leader, and is it renewing?** Compare `renewTime` with the current time:

```bash
kubectl -n kube-system get lease kube-scheduler kube-controller-manager -o yaml
kubectl -n kube-system get lease -l apiserver.kubernetes.io/identity=kube-apiserver
```

**3. Are the nodes reporting?**

```bash
kubectl get nodes
kubectl -n kube-node-lease get lease
```

**4. If the API server does not answer, go to the machine.** `kubectl` cannot help now. On a control plane node built with static pods, start with the kubelet, because it starts everything else. Then ask the runtime:

```bash
journalctl -u kubelet
crictl ps -a
crictl logs <container-id>
curl -k https://127.0.0.1:10259/healthz
curl -k https://127.0.0.1:10257/healthz
```

The last two ask the scheduler and the controller manager directly. Their health paths need no credentials by default.

A full method is in [[06 - Troubleshooting Clusters and Nodes]].

### Where the docs and the code differ

The main text follows the documentation. These differences were found while checking it against v1.38.0.

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| SSH tunnels | "Kubernetes supports SSH tunnels", deprecated (Communication between Nodes and the Control Plane) | The API server has no SSH tunnel flags or dialer. KEP-1281 says they were removed in v1.22 | They are not an option. Use Konnectivity or a private network |
| etcd listening address with kubeadm | "listen on `localhost:2379`" (kubeadm Implementation details) | Listens on localhost *and* the node's advertise address, with client certificates required (`cmd/kubeadm/app/phases/etcd/local.go`) | Port 2379 is reachable from the network. See the warning below |
| How the scheduler and controller manager reach the API server with kubeadm | Address `127.0.0.1` (kubeadm Implementation details) | Their kubeconfig files use the node's own advertise address (`cmd/kubeadm/app/phases/kubeconfig/kubeconfig.go`) | Changing a control plane node's IP address breaks these files |
| API server port | "typically 443" (Communication between Nodes and the Control Plane); 6443 (Ports and Protocols) | Default is 6443 (`pkg/kubeapiserver/options/serving.go`) | Check your endpoint. Do not assume either |
| Lease renewal interval | For example, every `leaseDurationSeconds` ÷ 2 (Coordinated Leader Election) | The leader renews every retry period, 2 s by default, not 7.5 s (`client-go/tools/leaderelection`) | Expect a `renewTime` only a few seconds old. An age of 7 s already means missed renewals |

> [!warning] Firewall etcd even with kubeadm
> Do not rely on the "localhost" description. Restrict ports 2379 and 2380 to control plane machines, and protect the etcd client keys on them.

## Checklist

- [ ] I can name each component and say whether it is on the control plane or on every node.
- [ ] I know which address and port my nodes use for the API server.
- [ ] Ports 2379 and 2380 are closed to everything except API servers and etcd members.
- [ ] The control plane can reach every kubelet on 10250, directly or through Konnectivity.
- [ ] I know how my control plane is started: systemd, static pods or a provider.
- [ ] etcd has an odd number of members, and I know how many may fail.
- [ ] I can find the current scheduler and controller manager leader.
- [ ] I can reach a control plane machine when the API is down, if I run it myself.
- [ ] I know which of my applications need the Kubernetes API to serve traffic.

## Try it yourself

These need a throwaway cluster that you can afford to break, with access to its control plane machine.

1. **Stop the scheduler, then the controller manager.** With each one stopped in turn, create a Deployment, then scale an existing one. Observe which objects appear, which do not, and at which step progress stops. Explain the difference.
2. **Take the API server away.** While it is down, check whether an application still answers, and kill one of its container processes on the node. Observe what recovers without the control plane and what does not.
3. **Watch a leader change.** In a cluster with more than one control plane machine, watch the `kube-scheduler` Lease and stop the current leader abruptly. Measure the gap and compare it with the arithmetic above.
4. **Map the connections.** On a node and on a control plane machine, list the open TCP connections of each component. Draw who dialled whom, and match every line to the table in this file. Explain any that do not match.

## Sources

Kubernetes documentation (kubernetes.io, source as of 2026-12-27):

- Cluster Architecture, `/docs/concepts/architecture/`; Kubernetes Components, `/docs/concepts/overview/components/`
- Communication between Nodes and the Control Plane, `/docs/concepts/architecture/control-plane-node-communication/`
- Ports and Protocols, `/docs/reference/networking/ports-and-protocols/`
- Leases, `/docs/concepts/architecture/leases/`; Coordinated Leader Election, `/docs/concepts/cluster-administration/coordinated-leader-election/`
- Nodes, `/docs/concepts/architecture/nodes/`; Taints and Tolerations, `/docs/concepts/scheduling-eviction/taint-and-toleration/`
- Cloud Controller Manager, `/docs/concepts/architecture/cloud-controller/`; Cloud Controller Manager Administration, `/docs/tasks/administer-cluster/running-cloud-controller/`
- Static Pods, `/docs/concepts/workloads/pods/static-pods/`; Create static Pods, `/docs/tasks/configure-pod-container/static-pod/`
- Set up Konnectivity service, `/docs/tasks/extend-kubernetes/setup-konnectivity/`
- PKI certificates and requirements, `/docs/setup/best-practices/certificates/`; kubeadm Implementation details, `/docs/reference/setup-tools/kubeadm/implementation-details/`
- Kubelet authentication/authorization, `/docs/reference/access-authn-authz/kubelet-authn-authz/`
- Operating etcd clusters for Kubernetes, `/docs/tasks/administer-cluster/configure-upgrade-etcd/`
- Network Plugins, `/docs/concepts/extend-kubernetes/compute-storage-net/network-plugins/`; Container Runtime Interface, `/docs/concepts/containers/cri/`; Virtual IPs and Service Proxies, `/docs/reference/networking/virtual-ips/`
- What Happens After A Node Restart, `/docs/reference/node/what-happens-on-restart/`; Troubleshooting Clusters, `/docs/tasks/debug/debug-cluster/`; Kubernetes API health endpoints, `/docs/reference/using-api/health-checks/`
- Command-line references for kube-apiserver, kube-scheduler, kube-controller-manager, kube-proxy and kubelet, `/docs/reference/command-line-tools-reference/`

Enhancement proposals: KEP-1281 API Server Network Proxy; KEP-2395 Removing In-Tree Cloud Providers; KEP-589 Efficient Node Heartbeat; KEP-4355 (coordinated leader election); KEP-6361 Leader Election Recovery.

Source code: the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/cluster/ports/ports.go`, `pkg/kubeapiserver/options/serving.go`
- `staging/src/k8s.io/client-go/tools/leaderelection/leaderelection.go`, `staging/src/k8s.io/component-base/config/v1alpha1/defaults.go`
- `staging/src/k8s.io/apiserver/pkg/server/options/etcd.go`, `staging/src/k8s.io/apiserver/pkg/server/config.go`
- `pkg/kubelet/kubelet.go`, `pkg/kubelet/config/apiserver.go`, `pkg/kubelet/apis/config/v1beta1/defaults.go`, `cmd/kubelet/app/options/options.go`
- `pkg/controller/nodelifecycle/`, `pkg/registry/core/pod/strategy.go`
- `cmd/kubeadm/app/phases/` and `cmd/kubeadm/app/constants/constants.go`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`

Other projects: the GitHub repository `kubernetes-sigs/apiserver-network-proxy` at tag v0.37.1, `README.md`; etcd FAQ for v3.7, `etcd.io/docs/v3.7/faq/`, read 2026-12-28.

## Self-check questions

1. Why can you run three active API servers but only one active scheduler?
2. `kubectl get pods` works but `kubectl logs` fails for every pod on one node. Which connection do you suspect, and who opens it?
3. All API servers are down. A container crashes on a healthy node. What happens? What if the whole node reboots instead?
4. You create a Deployment, and no pods appear at all. Is the scheduler or the controller manager the better suspect? Why?
5. How does the API server run as a pod when pods are created through the API server?
6. Why is the renew deadline (10 s) shorter than the lease duration (15 s)?
7. In which direction are Konnectivity tunnels opened, and why does that matter?
8. `kubectl get nodes` shows every node `Ready`, but one machine lost power ten minutes ago. What does that suggest?

> [!success]- Answers
> 1. API servers keep durable state in etcd, so any copy can answer any request. Two active schedulers would both try to place the same pods, so the copies elect one leader through a Lease.
> 2. The connection from the API server to that node's kubelet on port 10250. The API server opens it. Pod listings come from etcd and do not need the kubelet.
> 3. The kubelet restarts the crashed container, because it already knows the pod. After a reboot the kubelet has no copy of its API pods, so only static pods start until the API server returns.
> 4. The controller manager. Without the scheduler, pods would exist and stay `Pending`. Without the controller manager, nothing creates the ReplicaSet or the pods.
> 5. It runs as a static pod. The kubelet starts it from a file on the node, without the API server, and later creates a mirror pod so that it is visible.
> 6. So that a leader which cannot renew stops before a standby is allowed to start. This leaves a gap with no leader instead of an overlap with two.
> 7. Agents in the node network dial out to the server in the control plane network. The API server can then reach nodes even when nothing can connect inward to the node network.
> 8. Nobody is updating node status. The node controller, part of the controller manager, is probably down or not leading, so the last reported state is still shown.

**Next:** [[04 - The Kubernetes API - Objects, Groups and Versions]]
