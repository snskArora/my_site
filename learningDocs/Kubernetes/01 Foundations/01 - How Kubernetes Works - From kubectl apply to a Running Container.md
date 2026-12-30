#kubernetes #fundamentals

# How Kubernetes Works - From kubectl apply to a Running Container

> [!abstract] What you will learn
> - Which problem Kubernetes solves, and which problems it leaves to you.
> - The one idea behind the whole system: you store a desired state, and independent control loops keep moving the observed state towards it.
> - What each component does, in one line each, before the details in later files.
> - Every step between `kubectl apply` and a container that receives traffic: which component acts, which API call it makes, and which object changes.
> - How the same machinery explains updates, self-healing and node failure without any extra concept.
> - How to find the step at which a workload is stuck.
> - The vocabulary that all other files in this series use, and a map of the series.

## Summary

Kubernetes is a system for running containers on a group of machines. A container is a process, or a small group of processes, that Linux isolates from the rest of the machine and starts from a packaged filesystem called an image ([[02 - Containers from First Principles]]). The machines are called nodes, and the whole group, together with the software that manages it, is a cluster.

You do not tell Kubernetes which commands to run on which machine. You write down the result you want, for example "three copies of this image, reachable under one address", and send it to a central API (application programming interface, here a set of HTTPS endpoints). The API server checks the request and stores it in a database called etcd. From then on, separate programs watch the stored objects. Each one compares what is wanted with what exists, and does one small thing to close the gap.

The path of a Deployment looks like this:

1. `kubectl` sends the Deployment to the API server, which authenticates, authorizes, admits and validates it, and then stores it.
2. The Deployment controller sees the Deployment and creates a ReplicaSet.
3. The ReplicaSet controller sees the ReplicaSet and creates Pods.
4. The scheduler sees Pods without a node and assigns one to each.
5. The kubelet on that node sees a Pod assigned to it, and asks the container runtime to create the pod's sandbox, network and containers.
6. The kubelet runs the probes and reports the Pod as ready.
7. The EndpointSlice controller sees a ready Pod that matches a Service and publishes its address. The proxy on every node starts sending traffic to it.

No component in this list calls the next one. Each one reads from and writes to the API server. That is the most important fact in this file: **the API server is the meeting point, and the stored objects are the messages.**

This file describes Kubernetes v1.38.0.

## What problem Kubernetes solves

Running one container on one machine needs no Kubernetes. The work begins when there are many containers and many machines, and somebody has to answer these questions all day:

- Which machine has room for this container?
- A process crashed, or a machine died. Who starts a replacement, and where?
- The replacement has a new address. How do its clients find it?
- A new version is ready. How do we replace the old copies without stopping the service?
- Load doubled. Who adds copies, and who removes them later?

Kubernetes answers them with software. The official overview lists what it provides: service discovery and load balancing, storage orchestration, automated rollouts and rollbacks, automatic bin packing (placing work on nodes according to its CPU and memory needs), self-healing, secret and configuration management, batch execution, horizontal scaling, dual-stack IPv4 and IPv6 addressing, and extensibility.

### What it does not do

The same page is just as clear about the limits. Kubernetes:

| It does not | So you still need |
|---|---|
| Build your application or deploy source code | A build pipeline that produces images |
| Provide databases, message buses or caches as built-in services | To run them in the cluster yourself, or to use external ones ([[06 - Running Stateful Workloads]]) |
| Dictate a logging, monitoring or alerting solution | To choose and operate one ([[01 - Logging]], [[02 - Metrics and Monitoring]]) |
| Mandate a configuration language | A way to manage manifests, such as [[01 - Kustomize]] or [[02 - Helm]] |
| Provide machine configuration or machine management | Tooling for the nodes themselves ([[10 - Cluster Lifecycle Tools and Distributions]]) |

Two more limits are worth stating, in my words. Kubernetes cannot make an application highly available if the application cannot run as more than one copy, or cannot survive a restart ([[11 - Designing Applications for Kubernetes]]). And it is a distributed system in its own right, with upgrades, certificates and failure modes. For a few containers on one machine it can cost more than it gives back.

## The core idea: desired state, observed state and the control loop

### Two halves of an object

Almost every object in Kubernetes has two parts:

- **`spec`**: the desired state. You, or a controller acting for you, write it.
- **`status`**: the observed state. The system writes it.

A Deployment with `spec.replicas: 3` and `status.availableReplicas: 2` is not a contradiction. It is a record of unfinished work. The documentation calls an object a "record of intent": once it exists, the system works constantly to make it true.

This is why a successful `kubectl apply` means little by itself. It says that your intent was accepted and stored. It does not say that anything is running.

### The control loop

A controller is a loop that never ends. The documentation compares it with a thermostat: you set a temperature (desired state), the thermostat reads the room (current state), and it switches the heating on or off to bring the two together.

```mermaid
flowchart LR
  A["Read desired state (spec)"] --> B["Read observed state"]
  B --> C{"Different?"}
  C -- "yes" --> D["Take one step to close the gap"]
  D --> E["Report the result (status)"]
  C -- "no" --> E
  E --> F["Wait for a change, or a timer"]
  F --> A
```

The act of comparing and correcting is called **reconciliation**.

### Why it is designed this way

**It survives missed messages.** A script that says "start one more copy" fails if the message is lost, and starts too many if it is sent twice. A controller asks a different question: how many exist now, and how many should exist? The answer is right no matter how many messages were lost, repeated or merged. This style is called *level-triggered*, because the controller reacts to the current level of the state. The opposite, *edge-triggered*, reacts to each change and depends on seeing every one.

**It survives crashes.** A controller keeps its lasting state in the API, not in memory. If it restarts, it reads the objects again and continues.

**It is made of small parts.** The documentation states the reason plainly: controllers can fail, so many simple ones are better than one large set of interlinked loops. The Deployment controller knows nothing about nodes. The scheduler knows nothing about rollouts.

**Nobody owns the workflow.** The documentation says that Kubernetes is "not a mere orchestration system", because orchestration means running a fixed sequence, first A, then B, then C. Here, the order appears by itself, because each step creates the object that the next loop is waiting for.

The price is that everything is asynchronous. There is always a delay between a change and its effect, and an error appears later, in another object, rather than as the answer to your command. Most of the debugging section below follows from this.

### Watches: how loops learn about changes

A controller does not ask "anything new?" every second. It first *lists* the objects it cares about, and then opens a *watch*, a long-lived HTTP response in which the API server streams every later change. Each object carries a `metadata.resourceVersion`, which represents its version in storage. A client uses that value to say where the stream should begin, so that no change is missed between the list and the watch. Controllers normally keep the result in a local cache and read from the cache. This is covered in [[01 - Controllers, Informers and the Reconciliation Loop]].

## The cast

A cluster has two sides. The **control plane** makes decisions and stores state. The **nodes** run your containers. [[03 - Cluster Architecture]] covers ports, credentials and failure behaviour. This table is enough for the trace that follows.

| Component | Where it runs | Job in one line |
|---|---|---|
| `kube-apiserver` (the API server) | Control plane | Serves the API. Checks and stores every object. |
| `etcd` | Control plane | The key-value database that holds the cluster's objects. |
| `kube-scheduler` (the scheduler) | Control plane | Chooses a node for each Pod that has none. |
| `kube-controller-manager` | Control plane | One process that runs most built-in controllers, including the Deployment, ReplicaSet, EndpointSlice and node controllers. |
| `cloud-controller-manager` | Control plane, cloud clusters only | Controllers that talk to a cloud provider, for example to create load balancers. |
| kubelet | Every node | The node agent. Makes the Pods assigned to its node run, and reports on them. |
| Container runtime | Every node | Pulls images and runs containers, for example containerd or CRI-O. |
| CNI plugin | Every node | Gives each pod its network interface and address. CNI is the Container Network Interface, a specification for such plugins. |
| `kube-proxy` | Every node, unless the network plugin replaces it | Programs the node so that traffic to a Service address reaches a pod. |
| Cluster DNS | Add-on, runs as pods | Answers name lookups for Services. DNS is the Domain Name System. |

```mermaid
flowchart TB
  U["kubectl"] --> API
  subgraph CP["Control plane"]
    API["kube-apiserver"] --> ETCD[("etcd")]
    CM["kube-controller-manager"] --> API
    S["kube-scheduler"] --> API
  end
  subgraph N["Each node"]
    K["kubelet"] --> R["container runtime"]
    R --> C["CNI plugin"]
    R --> P["pod containers"]
    KP["kube-proxy"]
  end
  K --> API
  KP --> API
```

The arrows show who opens the connection. The controllers, the scheduler, the kubelet and `kube-proxy` all connect to the API server. Among the Kubernetes components, only the API server talks to the main etcd store. There is one common connection in the other direction, not drawn here: the API server calls the kubelet for logs, `exec` and port forwarding.

## The example

The trace uses one Deployment and one Service. A **Pod** is the smallest thing Kubernetes runs: one or more containers that share a network address and can share volumes. A **Deployment** keeps a number of identical Pods running and manages updates. A **Service** gives a changing set of Pods one stable address.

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
      containers:
        - name: web
          image: registry.example.com/web:1.4.2
          ports:
            - name: http
              containerPort: 8080
          resources:
            requests:
              cpu: 100m
              memory: 128Mi
          readinessProbe:
            httpGet:
              path: /ready
              port: http
            periodSeconds: 5
---
apiVersion: v1
kind: Service
metadata:
  name: web
  namespace: shop
spec:
  selector:
    app: web
  ports:
    - port: 80
      targetPort: http
```

How to read it:

- `apiVersion` and `kind` name the type. `metadata.name` and `metadata.namespace` name the object. A **namespace** is a named section of the cluster, and `shop` must already exist.
- `spec.template` is a stamp for Pods. Everything under it will be copied into each Pod.
- `app: web` is a **label**, a key and value attached to an object. The Deployment's `selector` and the Service's `selector` both find Pods by it. Nothing else connects the Service to the Deployment.
- `resources.requests` is what the scheduler reserves for the container: 100m is 0.1 of a CPU, and 128Mi is 128 mebibytes of memory.
- `readinessProbe` is a check that decides whether the container may receive traffic.

## The trace, step by step

```mermaid
sequenceDiagram
  participant U as kubectl
  participant A as API server
  participant E as etcd
  participant C as Controllers
  participant S as Scheduler
  participant K as kubelet
  participant R as Runtime and CNI
  U->>A: "POST Deployment"
  A->>E: "store Deployment"
  A-->>U: "201 Created"
  A-->>C: "watch: new Deployment"
  C->>A: "POST ReplicaSet"
  A-->>C: "watch: new ReplicaSet"
  C->>A: "POST Pod (3 times)"
  A-->>S: "watch: Pod without a node"
  S->>A: "POST binding (sets spec.nodeName)"
  A-->>K: "watch: Pod for this node"
  K->>R: "RunPodSandbox, PullImage, CreateContainer, StartContainer"
  K->>A: "PATCH Pod status: Ready"
  A-->>C: "watch: Pod is Ready"
  C->>A: "write EndpointSlice"
```

Every write in the diagram goes through the API server and into etcd. Only the first store is drawn.

### Step 1: kubectl prepares the request

`kubectl` is an ordinary HTTPS client. It does the following on your machine:

1. **Finds the cluster.** It reads a *kubeconfig* file, by default `$HOME/.kube/config`. The file lists clusters (address and certificate authority), users (credentials) and contexts. A context is a named combination of cluster, user and default namespace. The current context decides where your command goes ([[05 - kubectl and kubeconfig]]).
2. **Reads the manifest** and converts the YAML to JSON.
3. **Maps the kind to a URL.** `apps/v1`, `Deployment` becomes the resource `deployments` under `/apis/apps/v1/`. kubectl learns this mapping from the API server's discovery endpoints ([[04 - The Kubernetes API - Objects, Groups and Versions]]).
4. **Compares.** Plain `kubectl apply` is *client-side apply*. It first sends a GET for the object. If the object does not exist, kubectl sends a POST to create it. If it exists, kubectl computes a patch and sends only the difference. In both cases it records your manifest in the annotation `kubectl.kubernetes.io/last-applied-configuration`, so that the next apply can detect fields that you removed.

With `kubectl apply --server-side`, kubectl instead sends the whole manifest in one PATCH request, and the API server does the merging. In v1.38 you still have to ask for this with the flag. The differences matter in practice, and [[06 - Declarative Management and Server-Side Apply]] explains them.

For the example, the request that creates the Deployment is:

```text
POST /apis/apps/v1/namespaces/shop/deployments?fieldManager=kubectl-client-side-apply&fieldValidation=Strict
```

`fieldManager` names the writer. `fieldValidation=Strict` asks the server to reject unknown or duplicate fields, so a misspelled field is an error and not a silent no-op. It corresponds to kubectl's default, `--validate=true`.

### Step 2: a TLS connection

TLS (Transport Layer Security) encrypts the connection and proves identities with certificates. kubectl checks the server's certificate against the certificate authority from the kubeconfig. If the user entry holds a client certificate, kubectl presents it in the same handshake. Otherwise it sends a token in an HTTP header. The mechanism is described in [[31 - TLS 1.3, Certificates and DTLS]], and cluster certificates in [[03 - Cluster PKI and Certificates]].

By default the API server listens on port 6443. Production clusters often expose it on 443.

### Step 3: the API server checks the request

The request passes several gates in a fixed order. A failure at any gate ends it, and nothing is stored.

| Gate | Question | On failure | Details |
|---|---|---|---|
| Authentication | Who are you? | 401 | [[02 - Authentication]] |
| Authorization | May you do this? | 403 | [[03 - Authorization and RBAC]] |
| Decoding and defaulting | Is this a well-formed Deployment? Fill in missing defaults. | 400 | [[01 - The API Server Request Path]] |
| Mutating admission | Should the object be changed first? | Rejected by the plugin or webhook | [[05 - Admission Control, Webhooks and CEL Policies]] |
| Validation | Are the values legal, and do they fit together? | 422 | [[01 - The API Server Request Path]] |
| Validating admission | Does it follow the cluster's policy and quota? | Rejected by the plugin or webhook | [[05 - Admission Control, Webhooks and CEL Policies]] |

**Authentication** tries each configured method until one succeeds. The result is a user name and usually some groups. Kubernetes has no User object: identity comes from the certificate or token.

**Authorization** asks whether that user may perform the verb `create` on the resource `deployments` in the API group `apps`, in the namespace `shop`. The usual system is RBAC (role-based access control), in which roles list permissions and bindings grant roles to users. If several authorization modules are configured, the request passes when one of them allows it.

> [!warning] No authorization mode means everything is allowed
> If the API server is started with neither `--authorization-mode` nor `--authorization-config`, the mode defaults to `AlwaysAllow` (kube-apiserver reference). Cluster installers normally set this for you. Check it on any cluster that you did not build yourself.

**Defaulting** fills in what you left out. For the example, that includes:

| Field | Default |
|---|---|
| `spec.strategy.type` | `RollingUpdate` |
| `spec.strategy.rollingUpdate.maxSurge` and `maxUnavailable` | `25%` each |
| `spec.revisionHistoryLimit` | `10` |
| `spec.progressDeadlineSeconds` | `600` |
| `spec.template.spec.restartPolicy` | `Always` |
| `spec.template.spec.terminationGracePeriodSeconds` | `30` |
| `spec.template.spec.schedulerName` | `default-scheduler` |
| container `imagePullPolicy` | `IfNotPresent`, because the tag is not `latest` |
| probe `timeoutSeconds`, `successThreshold`, `failureThreshold` | `1`, `1`, `3` |

This is why `kubectl get deployment web -o yaml` shows far more than you wrote.

**Admission** is code that runs after authorization and before storage, for writes only. Reads are never subject to it. Mutating admission may change the object. Validating admission may only accept or reject it. Some admission plugins are compiled into the API server. Others are webhooks, which are HTTPS services that you or a vendor run, or policies written as API objects.

**Validation** checks rules such as "the selector must match the template's labels".

### Step 4: the object is stored

The API server sets the fields that belong to the system: `metadata.uid` (unique for all time, even if the name is used again), `metadata.creationTimestamp` and `metadata.generation: 1`. It also clears any `status` that you sent. Then it writes the object to etcd, under a key that begins with `/registry`. The write succeeds only if the key does not exist yet, so two clients cannot both create `web`.

etcd normally runs as several members, and a write counts only when a majority of them has it ([[02 - etcd for Kubernetes - Data, Sizing and Operations]]). The stored revision becomes the object's `resourceVersion`. kubectl receives `201 Created` and prints:

```text
deployment.apps/web created
```

**At this moment, nothing is running.** One record exists. The Service is sent and stored in the same way, and the API server also allocates a virtual address for it, `spec.clusterIP`.

### Step 5: the Deployment controller creates a ReplicaSet

The Deployment controller watches Deployments. It finds no ReplicaSet for the current template, so it creates one. A **ReplicaSet** has a single job: keep N Pods that match a selector.

- It hashes the Pod template. The ReplicaSet is named `web-<hash>`, and the hash is also added to the labels and the selector as `pod-template-hash`.
- It sets `metadata.ownerReferences` to point to the Deployment, so that the system knows who owns what ([[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]]).
- It sets `spec.replicas: 3`, because no older ReplicaSet competes for the capacity.
- It records an event on the Deployment with the reason `ScalingReplicaSet`.

Why the extra layer? One ReplicaSet stands for one version of the template. An update creates a second ReplicaSet and moves replicas from the old one to the new one. A rollback moves them back. The name depends only on the content, so a repeated attempt finds the existing ReplicaSet and does not create a duplicate ([[04 - ReplicaSets and Deployments]]).

### Step 6: the ReplicaSet controller creates Pods

The ReplicaSet controller counts the matching Pods, finds 0 where 3 are wanted, and sends three POST requests. It does so in growing batches, starting with 1 and doubling after each success. If every creation would fail, for example because of a quota, only a few requests are wasted.

These are API requests like yours. They pass authentication (as the controller's own identity), authorization, admission and validation. Pod admission adds important fields here:

- the `default` ServiceAccount (the identity of a pod), if you did not name one, and a volume with a short-lived token for it ([[04 - Service Accounts and Workload Identity]]);
- tolerations of 300 seconds for a node that is not ready or unreachable. These become important in the third worked example.

Each Pod is now stored with `status.phase: Pending` and an empty `spec.nodeName`.

> [!info] Why a rejected Pod is easy to miss
> If admission rejects the Pods, your `kubectl apply` has already succeeded. The error appears as a `FailedCreate` event on the **ReplicaSet**. No Pod exists that you could inspect.

### Step 7: the scheduler chooses a node

The scheduler watches for Pods that have no node. For each one it works in two stages:

1. **Filtering** removes the nodes that cannot run the Pod: not enough unreserved CPU or memory for the requests, taints that the Pod does not tolerate, a volume in another zone, and so on. The nodes that remain are called *feasible*.
2. **Scoring** ranks the feasible nodes and takes the highest score. The documentation says that ties are broken at random; [[01 - The Scheduler - Queue, Cycle and Framework]] records what v1.38.0 does.

The scheduler compares *requests* with the node's allocatable capacity. It does not look at current usage. A node that is almost idle can be "full" ([[08 - Resource Requests, Limits and Quality of Service]]).

The decision is written as a **binding**: a POST to the Pod's `binding` subresource (a separate endpoint that belongs to an object). The API server then sets `spec.nodeName` and the condition `PodScheduled: True`. It refuses if the Pod already has a node. The scheduler does not contact the node.

If no node is feasible, the Pod stays `Pending`, with a `FailedScheduling` event that explains why. The scheduler tries again when something relevant changes. See [[01 - The Scheduler - Queue, Cycle and Framework]] and [[03 - Placement - Affinity, Taints and Topology Spread]].

A Pod is scheduled once in its life. It never moves to another node. If it has to run elsewhere, a *new* Pod with a new UID replaces it.

### Step 8: the kubelet accepts the Pod

The kubelet on the chosen node watches only Pods whose `spec.nodeName` is its own node. When one appears, it checks for itself that it can run the Pod, because the scheduler may have worked with slightly old information. It then prepares the node:

- it creates the pod's directories and its control group (cgroup), the kernel feature that limits CPU and memory;
- it waits until all volumes are attached and mounted;
- it reads the credentials for pulling images.

[[01 - The Kubelet - Architecture and the Sync Loop]] and [[02 - Kubelet Pod Startup and Shutdown - From Spec to Processes]] cover this in depth.

### Step 9: the runtime creates the sandbox, and CNI the network

The kubelet does not start containers itself. It calls the container runtime through the **CRI** (Container Runtime Interface), an API on a local socket.

The first call is `RunPodSandbox`. A *sandbox* is the shared environment of the pod. On Linux this is mainly a network namespace, a private copy of the network stack that all containers of the pod will share. The runtime then calls the configured CNI plugin with the operation `ADD`. The plugin creates the network interface, and the pod gets its IP address. The network exists before any of your containers do, which is why it survives when one of them restarts.

When sandbox, network and volumes are ready, the kubelet sets the Pod condition `PodReadyToStartContainers: True` (stable since v1.37). This condition is useful in debugging: `False` points to volumes, sandbox or network, while `True` means that the problem comes later, in the image or in the application.

See [[01 - The Network Model and CNI]] for the network, [[04 - Container Runtimes - CRI, containerd and runc]] for the runtime, and [[44 - Container and Cloud Networking]] for the packet level.

### Step 10: the containers start

Init containers, if there are any, run first ([[03 - Init Containers, Sidecars and Multi-Container Patterns]]). Then, for each normal container, the kubelet does the following:

| Action | CRI call | Event reason |
|---|---|---|
| Pull the image, unless it is present and the pull policy allows using it | `PullImage` | `Pulling`, `Pulled` |
| Create the container from the image and the Pod's settings | `CreateContainer` | `Created` |
| Start the process | `StartContainer` | `Started` |

The Pod's phase becomes `Running` once all containers have been created and at least one is running, starting or restarting. **Running does not mean working.** It says that processes exist.

### Step 11: probes decide readiness

The kubelet calls `/ready` on port 8080 every 5 seconds. Until the first success, the container is not ready. After it, the kubelet reports `ContainersReady: True` and `Ready: True` in the Pod's status. A container without a readiness probe counts as ready as soon as it has started, which is often too early.

A readiness failure only takes the Pod out of traffic. A *liveness* failure restarts the container. If you confuse the two, a slow dependency can turn into a restart storm ([[02 - Pod Lifecycle, Probes and Termination]]).

### Step 12: the Service gets endpoints

The EndpointSlice controller watches Services and Pods. An **EndpointSlice** is a list of addresses behind a Service. The controller finds Pods whose labels match `app: web`, and writes each address with a `ready` condition that follows the Pod's `Ready` condition.

`kube-proxy` on every node watches Services and EndpointSlices, and programs the kernel so that a connection to the Service address is redirected to one of the ready pods. Cluster DNS answers `web.shop.svc.cluster.local` with the Service address, assuming the common cluster domain `cluster.local`. See [[04 - Services and EndpointSlices]], [[05 - kube-proxy and the Service Data Plane]] and [[07 - Cluster DNS and Service Discovery]].

### Step 13: the status travels back up

Each layer reports to the layer above it, again through the API:

1. The kubelet writes the Pod's `status`.
2. The ReplicaSet controller counts Pods and writes `readyReplicas` and `availableReplicas`.
3. The Deployment controller adds these up and sets its conditions: `Available: True` when enough replicas are available, and `Progressing: True` with the reason `NewReplicaSetAvailable` when the rollout is complete.

`kubectl rollout status deployment/web` waits for exactly this. It is the command that answers "did it work?".

### The whole trace in one table

| # | Component | Reads | Writes |
|---|---|---|---|
| 1-4 | kubectl and the API server | Your manifest | Deployment and Service |
| 5 | Deployment controller | Deployment | ReplicaSet, `spec.replicas: 3` |
| 6 | ReplicaSet controller | ReplicaSet, Pods | 3 Pods without a node |
| 7 | Scheduler | Pods without a node, Nodes | Binding, which sets `spec.nodeName` |
| 8-10 | kubelet with runtime and CNI | Pods with its node name | Containers on the node, Pod `status` |
| 11 | kubelet | Probe results | Pod condition `Ready` |
| 12 | EndpointSlice controller | Services, Pods | EndpointSlice |
| 12 | `kube-proxy` | Services, EndpointSlices | Kernel rules on each node |
| 13 | ReplicaSet and Deployment controllers | Pods, ReplicaSets | `status` of the ReplicaSet and the Deployment |

## Shared terms

These words have one meaning throughout the series.

| Term | Meaning |
|---|---|
| Cluster | A control plane plus the nodes that it manages. |
| Control plane | The components that serve the API, store state and make decisions. |
| Node | A machine, virtual or physical, that runs pods. Also the object that represents it. |
| Object | One stored API record, for example the Deployment `web` in `shop`. |
| Kind | The name of an object's type, for example `Deployment`. |
| Resource (API) | An endpoint type in the API, in lower case and plural in URLs, for example `deployments`. |
| Resource (compute) | CPU, memory and similar capacity. Each file says which sense it means when that is unclear. |
| Manifest | The YAML or JSON that a user writes to describe objects. |
| `spec` and `status` | Desired state and observed state. |
| Controller | A reconcile loop that watches objects and moves the observed state towards the desired state. |
| Reconcile | To compare desired and observed state and act on the difference. |
| Operator | A controller that manages a particular application, usually through custom resources. |
| Pod | One or more containers that are scheduled together and share a network. The smallest unit that Kubernetes runs. |
| Workload | An application that runs on Kubernetes, usually managed through a Deployment, StatefulSet, DaemonSet or Job. |
| Label and selector | A key and value on an object, and a query that finds objects by them. |
| Annotation | A key and value on an object that is not used for selection. |
| Namespace | A scope for names, permissions and quotas inside a cluster. A Linux namespace is something different, and the files say "Linux namespace" or name the type. |
| Binding | The act of assigning a Pod to a node. |
| Admission | Checks and changes made to a write after authorization and before storage. |
| Condition | A named statement in `status`, such as `Ready`, with a value of `True`, `False` or `Unknown`. |
| Event | A short-lived record of something that happened to an object. |
| Feature stage | Alpha (off by default), beta, or stable (also called GA, general availability). See [[06 - Upgrades, Version Skew and API Deprecations]]. |

## Worked examples

> [!info] These examples are illustrative
> They are derived from the documentation and the v1.38.0 source code. Nothing here was captured from a cluster. Names, hashes and orderings are examples.

### Example 1: which requests does one apply cause?

This is a count of the object-creating requests for the manifest above, starting from an empty namespace and with no failures.

| Request | Sent by | Count |
|---|---|---|
| Create Deployment | kubectl | 1 |
| Create Service | kubectl | 1 |
| Create ReplicaSet | Deployment controller | 1 |
| Create Pod | ReplicaSet controller | 3 |
| Create binding | Scheduler | 3 |
| Create EndpointSlice | EndpointSlice controller | 1 for a single-stack Service |

You sent 2 of these 10 requests. Status updates, events, token requests and all reads come on top. The three Pods are created in batches of 1 and then 2: the first batch has size 1, the next could have size 2, and 2 is all that is left.

### Example 2: changing the image

You change the tag to `1.5.0` and apply again. The Pod template is different, so its hash is different, and the Deployment controller creates a second ReplicaSet. It respects two limits:

- `maxSurge` 25% of 3 is 0.75, rounded **up** to 1. At most 3 + 1 = 4 Pods.
- `maxUnavailable` 25% of 3 is 0.75, rounded **down** to 0. At least 3 - 0 = 3 available Pods.

| Moment | Old ReplicaSet | New ReplicaSet | Total |
|---|---|---|---|
| Before | 3 | 0 | 3 |
| New one created with room for the surge | 3 | 1 | 4 |
| First new Pod is available | 2 | 1 | 3 |
| Next new Pod created | 2 | 2 | 4 |
| Second new Pod is available | 1 | 2 | 3 |
| Third new Pod created | 1 | 3 | 4 |
| Third new Pod is available | 0 | 3 | 3 |

The totals count the replicas that the ReplicaSets ask for. Pods that are still shutting down come on top. Now suppose that version 1.5.0 never becomes ready. The table stops at the second line: one broken new Pod, three healthy old ones, and the service keeps working. This protection exists only because the readiness probe tells the truth.

### Example 3: a node dies

The node of one Pod loses power. The kubelet can no longer report. The times below use the defaults.

| Time | What happens |
|---|---|
| 0 s | The node stops sending heartbeats. |
| 40 to 60 s | `--node-monitor-grace-period` (50 s) has passed since the last heartbeat that the node controller saw, which can be up to 10 s older than the failure. The node controller, which checks every 5 s, sets the node's `Ready` condition to `Unknown` and marks its Pods as not ready. The Pod's endpoint is no longer ready, so new connections go to the other two Pods. The node gets the `node.kubernetes.io/unreachable` taint. |
| 300 s later, so 340 to 360 s | The 300-second toleration from step 6 ends. The Pod is marked for deletion. |
| Shortly after | The ReplicaSet controller no longer counts that Pod as active. It finds 2 where 3 are wanted, and creates a new Pod. Steps 7 to 12 run again. The old Pod stays in the API as terminating, because its kubelet cannot confirm that the containers have stopped. |

So the replacement starts after about 6 minutes, not after seconds. That is a deliberate trade-off: a short network problem should not cause a mass restart. If you need faster recovery, run enough replicas to absorb the loss. [[05 - Node Lifecycle, Heartbeats and Failure Handling]] works through the details.

Compare this with a crashed process. The kubelet on the same node restarts it, with no scheduler and no new Pod involved.

### Example 4: deleting a Pod by hand

You run `kubectl delete pod` on one of the three Pods. The ReplicaSet controller sees one Pod too few and creates another. You removed observed state, but the desired state still says 3. To remove Pods for good, change the desired state: scale the Deployment down, or delete it.

## Good practice

- **Keep the desired state in files, under version control.** Documented: the configuration good practices recommend this, because it allows quick rollback and re-creation of a cluster. It also lets you review intent before it takes effect.
- **Do not create bare Pods for services.** Documented: a Pod that is not managed by a controller is not replaced when its node fails. Use a Deployment or another workload kind.
- **Do not fight a controller.** Rule of thumb: change the object at the top of the ownership chain, because the owner will revert changes made lower down. To test it, look at `metadata.ownerReferences` before you edit anything.
- **Wait for the rollout, not for the apply.** Rule of thumb: a pipeline should end with `kubectl rollout status` and check its exit code, since apply reports only that the object was stored. To test it, deploy an image tag that does not exist and see whether the pipeline fails.
- **Set requests and a readiness probe on every long-running container.** Rule of thumb: steps 7 and 11 depend on them. Without requests the scheduler reserves nothing meaningful for the container. Without a readiness probe, traffic can arrive before the application is ready, and a broken version can replace a healthy one.
- **Run more than one replica of anything that must stay up.** Rule of thumb: example 3 shows how long a single replica can be missing.
- **Avoid the tag `latest`.** Documented: it makes it hard to know which version is running and hard to roll back.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `The connection to the server ... was refused - did you specify the right host or port?` | kubectl did not reach an API server: wrong or missing kubeconfig, or the server is down | Check the current context and the server address, then the control plane |
| HTTP 401, `Unauthorized` | The credential is missing, expired or unknown to this cluster | Renew the credential, or choose the right user in the kubeconfig |
| HTTP 403, `User "..." cannot create resource "deployments" in API group "apps" in the namespace "shop"` | Authentication worked, but no authorizer allows the action | Grant the permission, or use the right identity |
| `strict decoding error: unknown field "..."` | A misspelled or misplaced field | Correct the manifest. `kubectl explain` shows the schema |
| `` `selector` does not match template `labels` `` | The Deployment's selector and its Pod labels differ | Make them equal |
| The Deployment exists, but no Pods do | Pod creation is rejected (quota, Pod Security, a webhook), or the controller manager is not working | Read the events of the ReplicaSet |
| Pod `Pending`, `spec.nodeName` empty | No feasible node, or the scheduler is not working | Read the `FailedScheduling` event |
| Pod `Pending`, node is set | A volume, sandbox, network or image problem on the node | Read the Pod's events and the condition `PodReadyToStartContainers` |
| `ErrImagePull`, then `ImagePullBackOff` | Wrong image name, missing credentials, or the registry is unreachable | Correct the image or the pull secret |
| `CrashLoopBackOff` | The process starts and exits again and again | Read the logs of the previous run, `kubectl logs --previous` |
| Pod `Running` but not ready | The readiness probe fails | Check the probe's path and port, then the application |
| Pods are ready, the Service does not answer | The Service selector matches nothing, or `targetPort` is wrong | Compare the labels, and look at the EndpointSlice |
| A changed field returns to its old value | A controller or another tool owns that field | Change it at the owner |

## Debugging

### Walk the chain

Every step leaves a trace in an object. Start at the top, and stop at the first object that is missing or unhappy.

```mermaid
flowchart TD
  A{"Does the Deployment exist?"} -- "no" --> A1["Steps 1-4: read the kubectl error"]
  A -- "yes" --> B{"Does a ReplicaSet exist?"}
  B -- "no" --> B1["Step 5: Deployment conditions, controller manager"]
  B -- "yes" --> C{"Do Pods exist?"}
  C -- "no" --> C1["Step 6: events on the ReplicaSet"]
  C -- "yes" --> D{"Is spec.nodeName set?"}
  D -- "no" --> D1["Step 7: FailedScheduling event"]
  D -- "yes" --> E{"PodReadyToStartContainers True?"}
  E -- "no" --> E1["Steps 8-9: volumes, sandbox, network"]
  E -- "yes" --> F{"Containers running?"}
  F -- "no" --> F1["Step 10: image pull, crash, logs"]
  F -- "yes" --> G{"Is the Pod Ready?"}
  G -- "no" --> G1["Step 11: readiness probe"]
  G -- "yes" --> H{"Is it in an EndpointSlice?"}
  H -- "no" --> H1["Step 12: Service selector and ports"]
  H -- "yes" --> I["Look at kube-proxy, DNS, network policy"]
```

Useful read-only commands, in the same order:

```bash
kubectl config current-context
kubectl -n shop get deployment,replicaset,pod -o wide
kubectl -n shop describe replicaset -l app=web
kubectl -n shop describe pod -l app=web
kubectl -n shop logs deployment/web
kubectl -n shop get endpointslice -l kubernetes.io/service-name=web
kubectl -n shop get events --sort-by=.metadata.creationTimestamp
```

Three habits help:

- **Compare `metadata.generation` with `status.observedGeneration`.** If the observed value is lower, the controller has not processed your latest change yet, and the rest of the `status` describes the past.
- **Read events early.** They are deleted after a limited time ([[03 - Events, Audit Logs and Tracing]]).
- **Suspect a component when everything stops at the same step.** If no Pod in the cluster gets a node, look at the scheduler and not at your manifest.

To see the HTTP requests that kubectl sends, raise its verbosity, for example with `-v=6` ([[05 - kubectl and kubeconfig]] lists the levels). Full methods are in [[04 - Troubleshooting Workloads]] and [[06 - Troubleshooting Clusters and Nodes]].

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| When validation runs | "Controlling Access to the Kubernetes API" says that an object is validated once it has passed all admission controllers. "Dynamic Admission Control" says that validating webhooks run after the object is validated by the API server. | It follows the second page: mutating admission, then validation, then validating admission, then storage (`staging/src/k8s.io/apiserver/pkg/registry/generic/registry/store.go`, function `create`). | The two pages disagree. This file uses the order of the second one. A validating webhook does not see objects that fail built-in validation. |
| Name of the resource filter | "Kubernetes Scheduler" calls it `PodFitsResources`. | The plugin is `NodeResourcesFit` (`pkg/scheduler/framework/plugins/noderesources/fit.go`). | Use the second name in scheduler configuration and when you search logs. |
| How Pods leave an unreachable node | "Nodes" says that the node controller triggers API-initiated eviction. | The taint eviction controller deletes the Pod directly (`pkg/controller/tainteviction/taint_eviction.go`), without the Eviction API. | A PodDisruptionBudget, which the Eviction API respects, does not hold back this deletion. See [[10 - Disruptions, Eviction and Graceful Shutdown]]. |

> [!warning] Do not rely on a disruption budget when a node is lost
> According to the code, the deletion in example 3 does not consult PodDisruptionBudgets. Plan replicas and spread them over nodes so that you can lose a whole node.

## Checklist

- [ ] I can explain why `kubectl apply` succeeding does not mean that the application runs.
- [ ] I can name the component that acts at each step, and the object that it writes.
- [ ] I know which context my kubectl uses before I change anything.
- [ ] Every service I run is managed by a workload object, not a bare Pod.
- [ ] Every long-running container has resource requests and an honest readiness probe.
- [ ] My pipeline waits for the rollout to finish.
- [ ] Given a stuck workload, I can find the first broken link in the chain.

## A map of the series

The book is split into parts, one folder each. Read the first two parts in order if you are new to Kubernetes. After that, each part can be read when you need it. Every part has a landing page with its reading order.

| Part | What it covers | Start with |
|---|---|---|
| 01 Foundations | Containers, architecture, the API, kubectl, apply, organising objects | [[02 - Containers from First Principles]] |
| 02 Workloads | Pods and everything that manages them, resources, configuration, disruption, application design | [[01 - Pods]] |
| 03 Networking | Pod network and data paths, CNI plugins, Services, load balancing, DNS, Ingress, the Gateway API, policies, service mesh | [[01 - The Network Model and CNI]] |
| 04 Storage | Volumes, persistent storage, CSI drivers, snapshots, storage backends, stateful workloads | [[01 - Volumes and Ephemeral Storage]] |
| 05 Scheduling and Capacity | The scheduler and its plugins, placement, preemption, autoscaling, node resource managers, devices, batch and AI workloads | [[01 - The Scheduler - Queue, Cycle and Framework]] |
| 06 Security | Threat model, identity, permissions, admission, pod hardening, sandboxing, secrets, supply chain, policy, tenancy, hardening | [[01 - The Kubernetes Threat Model and Attack Paths]] |
| 07 Internals | The API server, etcd, controllers and the kubelet from the inside, in four sub-parts | [[01 - The API Server Request Path]] |
| 08 Running Clusters | Bootstrapping, kubeadm, certificates, node setup, high availability, upgrades, recovery, scale, cost, distributions | [[01 - Bootstrapping a Cluster by Hand]] |
| 09 Observability and Troubleshooting | Logs, metrics, events and audit, and methods for debugging workloads, networking and clusters | [[04 - Troubleshooting Workloads]] |
| 10 Extending Kubernetes | Custom resources, client programming, controllers, operators, other extension points, how the project works | [[01 - Custom Resources and CRDs]] |
| 11 Ecosystem | Kustomize, Helm, GitOps, add-ons, multi-cluster, other workload models, Windows nodes | [[01 - Kustomize]] |
| 12 Platforms | How EKS, MicroK8s, GKE and AKS differ from upstream | [[01 - EKS - What Differs]] |
| 13 Putting It Together | Reference architectures, a production readiness review, published failure case studies | [[01 - Reference Architectures]] |

The full list is in [[Kubernetes/_landing]]. For the network beneath all of this, see [[Networking/_landing]].

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Watch the chain.** Goal: see the steps happen. Watch Deployments, ReplicaSets, Pods and EndpointSlices while you apply a small Deployment with a Service. Observe the order in which objects appear, and which Pod fields and conditions change over time.
2. **Break one link at a time.** Goal: connect symptoms to steps. Cause three separate failures: a CPU request larger than any node, an image tag that does not exist, and a readiness probe on the wrong port. Observe for each one which object carries the evidence, and how far down the chain the workload got.
3. **Argue with a controller.** Goal: feel the difference between desired and observed state. Delete a Pod, then scale the ReplicaSet directly, and then scale the Deployment. Observe which changes last, and work out who reverted the others.
4. **Cut the label.** Goal: see that ownership and traffic depend on labels. Change the `app` label on one running Pod. Observe the number of Pods, the EndpointSlice, and the Pod's owner references.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Overview: `/docs/concepts/overview/`
- Objects In Kubernetes: `/docs/concepts/overview/working-with-objects/`
- Owners and Dependents: `/docs/concepts/overview/working-with-objects/owners-dependents/`
- Cluster Architecture: `/docs/concepts/architecture/`
- Controllers: `/docs/concepts/architecture/controller/`
- Nodes: `/docs/concepts/architecture/nodes/`
- Communication between Nodes and the Control Plane: `/docs/concepts/architecture/control-plane-node-communication/`
- Organizing Cluster Access Using kubeconfig Files: `/docs/concepts/configuration/organize-cluster-access-kubeconfig/`
- Declarative Management of Kubernetes Objects Using Configuration Files: `/docs/tasks/manage-kubernetes-objects/declarative-config/`
- Kubernetes API Concepts: `/docs/reference/using-api/api-concepts/`
- Controlling Access to the Kubernetes API: `/docs/concepts/security/controlling-access/`
- Admission Controllers: `/docs/reference/access-authn-authz/admission-controllers/`
- Dynamic Admission Control: `/docs/reference/access-authn-authz/extensible-admission-controllers/`
- kube-apiserver and kube-controller-manager references: `/docs/reference/command-line-tools-reference/`
- Deployments: `/docs/concepts/workloads/controllers/deployment/`
- Kubernetes Scheduler: `/docs/concepts/scheduling-eviction/kube-scheduler/`
- Taints and Tolerations: `/docs/concepts/scheduling-eviction/taint-and-toleration/`
- Pod Lifecycle: `/docs/concepts/workloads/pods/pod-lifecycle/`
- Probes: `/docs/concepts/workloads/pods/probes/`
- Images: `/docs/concepts/containers/images/`
- Disruptions: `/docs/concepts/workloads/pods/disruptions/`
- Kubelet Sync Loop: `/docs/reference/node/kubelet-sync-loop/`
- Network Plugins: `/docs/concepts/extend-kubernetes/compute-storage-net/network-plugins/`
- Services, Load Balancing, and Networking: `/docs/concepts/services-networking/`
- EndpointSlices: `/docs/concepts/services-networking/endpoint-slices/`
- Kubernetes Configuration Good Practices (blog, 2025-11-25): `/blog/2025/11/25/configuration-good-practices/`

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `staging/src/k8s.io/kubectl/pkg/cmd/apply/apply.go` (client-side and server-side apply)
- `staging/src/k8s.io/apiserver/pkg/server/config.go` (handler chain), `staging/src/k8s.io/apiserver/pkg/endpoints/handlers/create.go` and `staging/src/k8s.io/apiserver/pkg/registry/generic/registry/store.go` (create path), `staging/src/k8s.io/apiserver/pkg/storage/etcd3/store.go` (storage)
- `pkg/apis/apps/v1/defaults.go` and `pkg/apis/core/v1/defaults.go` (defaults)
- `plugin/pkg/admission/serviceaccount/admission.go` and `plugin/pkg/admission/defaulttolerationseconds/admission.go`
- `pkg/controller/deployment/sync.go`, `pkg/controller/deployment/util/deployment_util.go`, `pkg/controller/replicaset/replica_set.go`, `pkg/controller/nodelifecycle/node_lifecycle_controller.go`, `pkg/controller/tainteviction/taint_eviction.go`
- `pkg/scheduler/schedule_one.go`, `pkg/scheduler/framework/plugins/defaultbinder/default_binder.go`, `pkg/registry/core/pod/storage/storage.go` (binding)
- `pkg/kubelet/kubelet.go`, `pkg/kubelet/config/apiserver.go`, `pkg/kubelet/kuberuntime/kuberuntime_manager.go`, `pkg/kubelet/kuberuntime/kuberuntime_container.go`, `pkg/kubelet/prober/prober_manager.go`
- `staging/src/k8s.io/cri-api/pkg/apis/runtime/v1/api.proto` (CRI), `staging/src/k8s.io/endpointslice/utils.go`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)

Other projects:

- Container Network Interface specification: the GitHub repository `containernetworking/cni` at tag v1.3.1, `SPEC.md`

## Self-check questions

1. `kubectl apply` printed `deployment.apps/web created`. What exactly do you know now, and what do you not know?
2. Why does the Deployment controller create a ReplicaSet and not Pods directly?
3. How does a kubelet find out that it should run a Pod? Which component told it?
4. A controller was down for ten minutes and missed several changes. Why is that usually not a problem?
5. A Deployment exists, but no Pods do. Where do you look first, and why not at the Deployment's Pods?
6. A node has 5% CPU usage, yet the scheduler says that it has insufficient CPU. How can both be true?
7. A Pod is `Running`, but the Service sends it no traffic. Name two different reasons.
8. With 3 replicas and default settings, how many healthy Pods remain if a new version never becomes ready?

> [!success]- Answers
> 1. The API server accepted and stored the Deployment. You do not know whether Pods were created, scheduled, started or became ready.
> 2. One ReplicaSet stands for one version of the Pod template. With two of them the controller can move replicas gradually between versions, and it can roll back.
> 3. It watches the API server for Pods whose `spec.nodeName` is its own node. The scheduler set that field through a binding, but it never contacted the kubelet.
> 4. Controllers are level-triggered. After a restart, the controller reads the current desired and observed state and acts on the difference. It does not need the history.
> 5. At the events of the ReplicaSet, because the ReplicaSet controller is the one that creates Pods. If creation is rejected, no Pod exists that could carry an event.
> 6. The scheduler compares the requests of the Pods with the allocatable capacity of the node, not with usage. The requests can be fully reserved while the containers are idle.
> 7. The Pod may not be ready, for example because its readiness probe fails. Or its labels may not match the Service's selector. A wrong `targetPort` also breaks traffic, although the endpoint is listed.
> 8. All three old Pods. `maxUnavailable` rounds down to 0, so no old Pod is removed before a new one is available.

**Next:** [[02 - Containers from First Principles]]
