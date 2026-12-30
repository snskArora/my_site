#kubernetes #workloads

# Pods

> [!abstract] What you will learn
> - Why Kubernetes runs pods and not single containers, and what the containers of a pod share.
> - What the sandbox and the "pause" container are, and why a pod keeps its address when a container restarts.
> - The Pod manifest field by field, at the level you need to read and write one.
> - How `command` and `args` combine with the image's `ENTRYPOINT` and `CMD`, and how `$(VAR)` expansion works.
> - What `hostNetwork`, `hostPID`, `hostIPC` and `hostPort` give up, and how a pod gets its hostname and DNS settings.
> - How to read a pod's phase, conditions and IP addresses, and why the STATUS column of `kubectl get` is not the phase.
> - What can be changed on a running pod, and why controllers replace pods instead.
> - What static pods and mirror pods are, and why you rarely create a pod yourself.

## Summary

A **pod** is one or more containers that Kubernetes places on the same node, starts in one shared environment and removes together. It is the smallest thing you can ask Kubernetes to run. Most pods hold one application container.

The containers of a pod share an IP address, a port range and a hostname. They can reach each other on `localhost`, and they can mount the same volumes. Each container still has its own image, its own root filesystem and, by default, its own process list.

A Pod is described by a `PodSpec`. The same structure appears inside every workload kind (Deployment, StatefulSet, DaemonSet, Job) as the **pod template**, so what you learn here applies to all of them.

Three facts explain most of the behaviour in this file:

- **A Pod is bound to one node, once.** It is never moved. If it has to run elsewhere, a new Pod with a new UID replaces it.
- **A Pod is nearly immutable.** Only a few fields can change after creation. A new version normally means a new Pod.
- **A Pod does not replace itself.** The kubelet restarts failed containers inside it, but if the Pod or its node is lost, only a controller creates another one. That is why you use a Deployment and not a bare Pod.

This file describes Kubernetes v1.38.0. In the text, "Pod" with a capital is the API object, and "pod" is the running thing. What happens over a pod's life (probes, restarts, shutdown) is in [[02 - Pod Lifecycle, Probes and Termination]]. Init containers and sidecars are in [[03 - Init Containers, Sidecars and Multi-Container Patterns]].

## Why a pod and not a container

### The problem

A container works best when it holds one application with one lifecycle. Its logs are then the application's logs, its exit is the application's exit, and its image has one owner. But some programs only make sense next to each other: a web server and a helper that refreshes its files, or an application and a proxy that encrypts its traffic.

You could put both programs in one container. Then something inside it must supervise them, their logs mix, one can fail without the platform noticing, and both must be released together. You could run them as two independent containers. Then the scheduler may put them on different nodes, and they can share neither files nor `localhost`.

The pod is the answer in between: separate containers, one placement and one shared environment. The documentation calls it an application-specific "logical host", because the programs relate to each other as they would on the same machine.

### Why it is the unit for everything

Because the pod is the smallest unit, other parts of the system become simpler:

| Part | What it does per pod |
|---|---|
| Scheduler | Chooses one node for the whole pod, using the resources of all its containers |
| Network | Assigns one address (one per IP family), so ports do not have to be remapped |
| Services | Send traffic to pods, not to containers |
| Controllers | Count, create and delete pods |
| Kubelet | Starts, watches and stops the containers as a group |

### When to put two containers in one pod

The documentation recommends this only when the containers are tightly coupled. A useful test, which is my summary: they belong in one pod if they must run on the same node, *and* must scale together, *and* must live and die together. A web server and its database fail this test, because you want to scale and update them separately.

> [!warning] More containers are not more replicas
> A second copy of the same application in one pod gives no protection: both copies are on one node and disappear together. To scale, run more pods ([[04 - ReplicaSets and Deployments]]).

## What the containers share

A pod is built from the Linux namespaces and cgroups that [[02 - Containers from First Principles]] explains. A **Linux namespace** gives a process its own view of one kind of system resource. A **cgroup** (control group) limits and counts CPU, memory and more. The question for a pod is which of these exist once per pod and which exist once per container.

| Aspect | Shared by the containers of a pod? | Consequence |
|---|---|---|
| Network namespace | Yes | One IP address and one port range. Two containers cannot listen on the same address and port. `localhost` works between them. |
| IPC namespace | Yes | Containers can use System V semaphores and POSIX shared memory together. IPC means inter-process communication. |
| Hostname | Yes | All containers see the same name. |
| Volumes | Only where mounted | Files are shared only through a volume that both containers mount. |
| PID namespace | No, by default | Each container sees only its own processes. `shareProcessNamespace: true` changes this. |
| Root filesystem | No | Each container has its own, from its own image. |
| Cgroup | Both | The pod has a cgroup, and each container has one inside it. Limits are covered in [[08 - Resource Requests, Limits and Quality of Service]]. |

**Why the process list is not shared.** Many images assume that their main process has process ID (PID) 1. The proposal that added sharing (KEP-495) kept separate PID namespaces as the default for this reason. With `shareProcessNamespace: true`, the containers can see and signal each other's processes, and none of your processes is PID 1. They can then also read each other's environment variables and files through `/proc`, limited only by normal Unix permissions. Details are in [[03 - Init Containers, Sidecars and Multi-Container Patterns]].

> [!warning] Do not treat containers in one pod as separated from each other
> They share a network, and a server that listens only on `127.0.0.1` is reachable from every container in the pod. If two programs must not trust each other, put them in different pods.

### The sandbox and the pause container

The shared environment has to exist before the first container and has to survive every one of them. The kubelet therefore asks the container runtime for a **sandbox** first, with the call `RunPodSandbox` of the Container Runtime Interface (CRI). The network plugin gives the sandbox its address. Only then are your containers created, and each one joins the sandbox.

```mermaid
flowchart TB
  subgraph POD["Pod web (one node, one IP address)"]
    subgraph SB["Sandbox: network, IPC, hostname"]
      P["pause process"]
    end
    A["container web<br/>own filesystem, own PIDs"]
    B["container files<br/>own filesystem, own PIDs"]
    V[("volume")]
    A -->|joins| SB
    B -->|joins| SB
    A -->|mounts| V
    B -->|mounts| V
  end
```

On Linux, runtimes such as containerd keep the sandbox alive with a tiny container whose image is called `pause`. Its program does almost nothing. It sleeps until it receives a signal, exits on `SIGINT` or `SIGTERM`, and collects exited child processes. The last part matters when the PID namespace is shared: `pause` is then PID 1, and PID 1 has to clean up orphaned processes.

This design has visible effects:

- **A container restart does not change the pod's IP address.** The network belongs to the sandbox, not to your container.
- **Losing the sandbox restarts everything.** If the sandbox dies, for example because the node rebooted, the kubelet stops all containers of the pod and creates a new sandbox with a new network configuration. The pod can then have a different IP address, although it is the same Pod object. The event reads `Pod sandbox changed, it will be killed and re-created.`
- **The pause container is not in your manifest or in the Pod's status.** You see it only with tools on the node. The image is chosen in the runtime's configuration, not in the Pod. On a node without internet access, a missing pause image stops every new pod.

Not every runtime works this way. A runtime that isolates pods with virtual machines uses a small virtual machine as the sandbox. "Sandbox" is the general term, and "pause" is one implementation. See [[04 - Container Runtimes - CRI, containerd and runc]].

## A first Pod

This Pod runs one web server. It uses the names of the example in [[01 - How Kubernetes Works - From kubectl apply to a Running Container]].

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: web
  namespace: shop
  labels:
    app: web
spec:
  containers:
    - name: web
      image: registry.example.com/web:1.4.2
      ports:
        - name: http
          containerPort: 8080
      env:
        - name: LOG_LEVEL
          value: info
      volumeMounts:
        - name: cache
          mountPath: /var/cache/web
  volumes:
    - name: cache
      emptyDir: {}
```

Only `metadata.name` (or `generateName`) and one container with a `name` and an `image` are required. Everything else is optional or has a default.

**The name.** A Pod name must be a valid DNS subdomain, which allows up to 253 characters and dots. The documentation advises the stricter DNS label rules (at most 63 characters, no dots), because the name also becomes the hostname. Controllers do not choose names by hand. They set `metadata.generateName: web-`, and the API server adds five random characters.

**The labels.** Services and controllers find Pods only by labels ([[07 - Namespaces, Labels, Annotations and Selectors]]). A Pod without labels is invisible to them.

## The PodSpec, field by field

`kubectl explain pod.spec` prints every field from your own cluster's schema. This map shows where each group of fields is explained.

| Fields in `spec` | Purpose | Explained in |
|---|---|---|
| `containers` | The application containers | This file |
| `initContainers`, `ephemeralContainers` | Containers that run first, sidecars, and debugging containers | [[03 - Init Containers, Sidecars and Multi-Container Patterns]] |
| `volumes` | Storage that containers can mount | This file, then [[01 - Volumes and Ephemeral Storage]] |
| `restartPolicy`, `terminationGracePeriodSeconds`, `activeDeadlineSeconds`, `readinessGates` | Restart, shutdown and readiness | [[02 - Pod Lifecycle, Probes and Termination]] |
| `hostNetwork`, `hostPID`, `hostIPC`, `shareProcessNamespace`, `podNetwork` | Which namespaces are shared with what | This file |
| `hostUsers`, `securityContext` | User IDs, privileges, kernel protections | [[06 - Pod Security - Security Contexts and Pod Security Standards]] |
| `hostname`, `subdomain`, `setHostnameAsFQDN`, `hostnameOverride`, `hostAliases` | Names inside the pod | This file |
| `dnsPolicy`, `dnsConfig` | Name resolution | This file, then [[07 - Cluster DNS and Service Discovery]] |
| `serviceAccountName`, `automountServiceAccountToken` | The pod's identity towards the API | [[04 - Service Accounts and Workload Identity]] |
| `imagePullSecrets` | Registry credentials | This file, then [[09 - Image and Supply Chain Security]] |
| `nodeSelector`, `affinity`, `tolerations`, `topologySpreadConstraints`, `priorityClassName` | Placement and importance | [[03 - Placement - Affinity, Taints and Topology Spread]] |
| `nodeName`, `schedulerName`, `schedulingGates`, `schedulingGroup` | How and when scheduling happens | This file (outline), then [[01 - The Scheduler - Queue, Cycle and Framework]] |
| `resources`, `resourceClaims`, `overhead` | Pod-level resources, devices, cost of the sandbox | [[08 - Resource Requests, Limits and Quality of Service]], [[07 - Node Resource Managers - CPU, Memory and Topology]] |
| `runtimeClassName` | Which runtime configuration to use | [[04 - Container Runtimes - CRI, containerd and runc]] |
| `os` | Linux or Windows | This file |
| `enableServiceLinks` | Service environment variables | This file |

`evictionResponders` also exists in the v1.38 schema. It belongs to an alpha feature (`EvictionRequestAPI`, off by default) and can be ignored in ordinary manifests.

### Image and pull policy

`image` names the image, in the form `registry/repository:tag` or `registry/repository@digest`. Without a registry, Kubernetes assumes Docker Hub, unless the runtime is configured otherwise. Without a tag or digest, it assumes the tag `latest`.

`imagePullPolicy` decides what happens before the container starts:

| Value | Meaning |
|---|---|
| `IfNotPresent` | Pull only if the image is not on the node |
| `Always` | Ask the registry each time a container starts. Layers that are already on the node are not downloaded again. |
| `Never` | Never pull. If the image is not on the node, the container does not start. |

If you leave it out, the API server chooses once, when the object is created:

| Image reference | Default |
|---|---|
| No tag, or the tag `latest` | `Always` |
| Any other tag | `IfNotPresent` |
| A digest | `IfNotPresent` |

> [!warning] The default does not follow later changes
> If you create a Deployment with `web:1.4.2` and later change the image to `web:latest`, the policy stays `IfNotPresent`. Each node then keeps the first `latest` it saw, and two nodes can run different code.

For the same reason, do not push new content to an existing tag. A digest (`web@sha256:...`) always names the same content. `web:1.4.2@sha256:...` keeps the tag for people, and only the digest is used to pull.

**Private registries.** `imagePullSecrets` lists Secrets of type `kubernetes.io/dockerconfigjson` (or the older `kubernetes.io/dockercfg`). They must be in the Pod's own namespace. You can attach them to a ServiceAccount instead of repeating them in each Pod. Nodes can also have their own credentials. How failed pulls are retried is in [[02 - Pod Lifecycle, Probes and Termination]].

### command and args

An image carries two defaults for its process: `ENTRYPOINT` (the program) and `CMD` (its default arguments). The Pod has two fields with different names for the same ideas.

| Image | Pod field | Meaning |
|---|---|---|
| `ENTRYPOINT` | `command` | The program |
| `CMD` | `args` | The arguments |

> [!warning] The names are easy to confuse
> `command` in a Pod replaces the image's `ENTRYPOINT`, **not** its `CMD`.

They combine like this, for an image with `ENTRYPOINT ["/web"]` and `CMD ["serve", "--port=8080"]`:

| You set | The container runs |
|---|---|
| Nothing | `/web serve --port=8080` |
| `args: ["check"]` | `/web check` |
| `command: ["/bin/tool"]` | `/bin/tool` (the image's `CMD` is dropped too) |
| `command: ["/bin/tool"]`, `args: ["-v"]` | `/bin/tool -v` |

The third row is the one that surprises people. It is logical: the image's default arguments were written for the image's own program.

**There is no shell.** `command` and `args` are lists of strings, passed to the program as they are. Pipes, `&&`, `*` and `$HOME` have no meaning. If you need a shell, start one, and make sure the image has one:

```yaml
command: ["/bin/sh", "-c"]
args: ["cd /data && exec /web serve"]
```

`exec` replaces the shell with your program. Without it, the shell can stay as PID 1 and may not pass on the signal that asks your program to stop ([[02 - Pod Lifecycle, Probes and Termination]]).

**Quote numbers and booleans.** Every item must be a string. `args: ["--port", 8080]` is rejected, `args: ["--port", "8080"]` is correct.

`workingDir` sets the directory in which the process starts. Without it, the image decides.

### Environment variables

`env` lists variables one by one. `envFrom` imports every key of a ConfigMap or Secret.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: env-demo
spec:
  containers:
    - name: web
      image: registry.example.com/web:1.4.2
      envFrom:
        - configMapRef:
            name: web-config
      env:
        - name: DB_HOST
          value: db.shop.svc.cluster.local
        - name: DB_URL
          value: "postgres://$(DB_HOST):5432/shop"
        - name: DB_PASSWORD
          valueFrom:
            secretKeyRef:
              name: db
              key: password
        - name: POD_IP
          valueFrom:
            fieldRef:
              fieldPath: status.podIP
```

The rules:

- **Precedence.** With duplicate names, a later `envFrom` source wins over an earlier one, and `env` wins over `envFrom`. Variables from the Pod override those from the image.
- **`$(NAME)` is replaced by Kubernetes**, in `value`, `command` and `args`. The kubelet does it before the process starts, so it works without a shell. `$NAME` and `${NAME}` are left alone, for a shell to handle.
- **Order matters.** In `value`, only variables defined *earlier* in the list (or imported with `envFrom`, or set for a Service) can be used.
- **An unknown reference is not an error.** `$(TYPO)` stays in the text as it is.
- **Escape with `$$`.** `$$(NAME)` becomes the literal text `$(NAME)`.
- **Variables are fixed at container start.** Changing a ConfigMap does not change a running process.

`valueFrom` can read a ConfigMap key, a Secret key, a field of the Pod itself (the *downward API*), a resource value of the container, or a key from a file in an `emptyDir` volume (`fileKeyRef`, beta since v1.35 and on by default). All are covered in [[09 - ConfigMaps, Secrets and the Downward API]], the last one briefly.

**Variables for Services.** The kubelet also adds variables such as `WEB_SERVICE_HOST` and `WEB_SERVICE_PORT` for each Service with a cluster IP that exists in the Pod's namespace when the container starts. This is older than cluster DNS. It has two problems: a Service created later is missing, and the names can collide with your application's own settings. For example, a Service called `redis` produces `REDIS_PORT=tcp://...`, which an application may try to read as a number. `enableServiceLinks: false` turns them off (the default is `true`). The variables for the API server itself, such as `KUBERNETES_SERVICE_HOST`, are always set, because client libraries need them.

### Ports

```yaml
ports:
  - name: http
    containerPort: 8080
    protocol: TCP
```

**This list is information, not a switch.** The API reference says that leaving out a port does not prevent it from being exposed. Whatever listens on `0.0.0.0` in the pod is reachable from the network. To restrict access you need a NetworkPolicy ([[10 - Network Policies]]).

The list is still worth writing. A *named* port can be used by a Service (`targetPort: http`) and by probes, so the number can change in one place. `protocol` is `TCP` (the default), `UDP` or `SCTP` (Stream Control Transmission Protocol).

**A frequent mistake** is an application that listens on `127.0.0.1` only. It works from inside the pod, and even through `kubectl port-forward`, which connects from within the pod's network. Other pods and Services cannot reach it. Configure it to listen on all addresses.

`hostPort` is different, because it does have an effect. It is described under "Sharing the node".

### Volumes and mounts

A container's own filesystem is lost when the container is replaced, also after a crash. A **volume** belongs to the pod and outlives its containers. You declare it once under `spec.volumes`, and each container that needs it says where to put it with `volumeMounts`. The two are connected by `name`.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: shared-files
spec:
  containers:
    - name: web
      image: registry.example.com/web:1.4.2
      volumeMounts:
        - name: content
          mountPath: /srv/www
          readOnly: true
    - name: files
      image: registry.example.com/file-puller:2.0.1
      volumeMounts:
        - name: content
          mountPath: /out
  volumes:
    - name: content
      emptyDir: {}
```

Both containers see the same files, at different paths. `emptyDir` starts empty and is deleted with the Pod, so it is for scratch data and sharing. Data that must survive the Pod needs a persistent volume ([[02 - Persistent Volumes, Claims and Storage Classes]]).

A mount hides whatever the image had at that path. If you mount an empty volume over `/app`, your application is gone from view.

### restartPolicy

`restartPolicy` says whether the kubelet starts a container again after it exits. It never moves the Pod to another node.

| Value | Restart after | Used for |
|---|---|---|
| `Always` (default) | Any exit, also a successful one | Services. The only value that Deployments, StatefulSets and DaemonSets accept. |
| `OnFailure` | A non-zero exit code | Jobs |
| `Never` | Nothing | Jobs, and one-time pods |

A Job must set one of the last two explicitly. Backoff times, and restart settings per container, are in [[02 - Pod Lifecycle, Probes and Termination]].

### Operating system

`spec.os.name` is `linux` or `windows`. It tells the API server which fields make sense, so a Windows pod with Linux-only security settings is rejected, and Pod Security checks can skip rules that do not apply.

It does **not** choose the node. The scheduler ignores it, and the kubelet refuses a Pod whose value does not match, with the reason `PodOSNotSupported`. In a cluster with both systems, also set a node selector:

```yaml
spec:
  os:
    name: windows
  nodeSelector:
    kubernetes.io/os: windows
```

### Scheduling fields in outline

**`nodeName`** is where the scheduler writes its decision. If you set it yourself, you bypass the scheduler: it ignores the Pod, and the named node's kubelet tries to run it. If the node does not exist, the Pod does not run. If the node has no room, the Pod fails with a reason such as `OutOfcpu`. The API reference says not to use this field to express a wish for a certain node. Use a node selector or affinity.

**`schedulingGates`** (stable since v1.30) holds a Pod back. As long as the list is not empty, the scheduler does not try to place the Pod, and `kubectl get` shows `SchedulingGated`. Gates can be set only at creation, and later only removed. The use case is an external controller, for example one that checks a quota: it adds a gate during admission and removes it when the Pod may proceed. This spares the scheduler from retrying Pods that cannot run yet.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: gated
spec:
  schedulingGates:
    - name: example.com/quota-check
  containers:
    - name: work
      image: registry.example.com/work:3.1.0
```

**`schedulingGroup`** links the Pod to a PodGroup, so that several Pods are placed together or not at all. It needs the feature `GenericWorkload`, which is beta since v1.37 and off by default ([[09 - Batch and AI Workloads - Kueue, JobSet and Friends]]).

## Sharing the node

Some pods need the node's own view of the system: a network plugin, a monitoring agent, a node debugger. These fields remove one wall each.

| Field | Default | Effect when set to `true` |
|---|---|---|
| `hostNetwork` | `false` | The pod uses the node's network interfaces and addresses. It has no network namespace of its own. |
| `hostPID` | `false` | The pod sees, and with enough privilege can signal, all processes on the node. |
| `hostIPC` | `false` | The pod shares the node's inter-process communication objects. |
| `hostUsers` | `true` | User IDs in the pod are the same as on the node. Setting it to `false` gives the pod its own user namespace, which is safer (stable since v1.36). |

Note that the last one works the other way round: the *default* shares with the node, and `false` isolates.

> [!warning] These fields weaken isolation for the whole node
> A `hostNetwork` pod can reach services that listen only on the node's `127.0.0.1`. The Baseline level of the Pod Security Standards forbids `hostNetwork`, `hostPID` and `hostIPC`. Allow them only in namespaces reserved for system components ([[06 - Pod Security - Security Contexts and Pod Security Standards]]).

### What changes with hostNetwork

- **Addresses.** `status.podIPs` contains the node's addresses, and every such pod on that node has the same one.
- **Ports.** The process opens ports directly on the node. For each entry in `ports`, the API server sets `hostPort` equal to `containerPort`, and rejects any other value. The scheduler uses these values to keep two pods with the same port off one node. Ports that you do not list are not checked, and the second process fails with "address already in use". So for `hostNetwork` pods the `ports` list does matter.
- **Hostname.** The pod has the node's hostname.
- **DNS.** The default policy `ClusterFirst` silently behaves like `Default`, and the pod uses the node's resolver. It then cannot find Services by name. Set `dnsPolicy: ClusterFirstWithHostNet` to keep cluster DNS.

### hostPort

`hostPort` publishes one container port on the node's address, while the pod keeps its own network. The network plugin does the forwarding and must support it.

Each combination of `hostIP`, `hostPort` and `protocol` can be used once per node, so the number of replicas is limited by the number of nodes. When no node has the port free, the scheduler reports `node(s) didn't have free ports for the requested pod ports`. The documentation's advice is to avoid both `hostPort` and `hostNetwork` unless you have no alternative, and to use a Service ([[04 - Services and EndpointSlices]]).

### No network at all

The opposite direction is new. With `podNetwork: Isolated`, a pod gets a network namespace with only a loopback interface, and no Pod IP. Containers in it can still use `localhost`. It suits work that must not talk to anything, or that receives its network in another way. It is alpha in v1.38 and off by default (`NetworkIsolatedPods`), and it needs support in the runtime. HTTP, TCP and gRPC probes are rejected for such pods, because the kubelet could not reach them.

## Addresses, names and DNS

### Pod IP addresses

Each pod gets one address per IP family: one in a single-stack cluster, an IPv4 and an IPv6 address in a dual-stack cluster.

| Field | Content |
|---|---|
| `status.podIP` | The primary address |
| `status.podIPs` | All addresses. The first equals `podIP`. |
| `status.hostIP`, `status.hostIPs` | The node's addresses |

Every pod can reach every other pod by address without network address translation, unless a policy forbids it ([[01 - The Network Model and CNI]]).

A pod address is temporary. It is assigned when the sandbox is created, released when the pod ends, and can then be given to a different pod. Never store it in configuration. Use a Service name. If each replica needs a stable name, use a StatefulSet ([[05 - StatefulSets]]).

### Hostname

By default, the hostname inside the pod is the Pod's name. Four fields change that:

| Field | Effect |
|---|---|
| `hostname` | Replaces the Pod name as the hostname |
| `subdomain` | Gives the pod a full name: `<hostname>.<subdomain>.<namespace>.svc.<cluster domain>` |
| `setHostnameAsFQDN: true` | The `hostname` command returns that full name too. FQDN means fully qualified domain name. |
| `hostnameOverride` | Sets any name of up to 64 characters, without affecting DNS records (stable since v1.37). Cannot be combined with `setHostnameAsFQDN: true` or `hostNetwork: true`. |

These set what the pod *believes* its name is. For *other* pods to resolve the full name, there must also be a headless Service (one without a cluster IP) with the same name as the `subdomain`, and `hostname` must be set. StatefulSets do all of this for you.

The Linux kernel limits a hostname to 64 characters. With `setHostnameAsFQDN: true`, a longer full name prevents the pod from starting (see worked example 5).

### /etc/hosts

The kubelet writes `/etc/hosts` for each container, with `localhost` and the pod's own name. Add entries with `hostAliases`, not by editing the file, because manual edits are lost when the container exits:

```yaml
spec:
  hostAliases:
    - ip: 192.0.2.10
      hostnames: ["legacy.example.com"]
```

### DNS policy

`dnsPolicy` decides what the pod's `/etc/resolv.conf` contains. DNS itself is explained in [[33 - DNS]].

| Value | Name servers | Use |
|---|---|---|
| `ClusterFirst` | The cluster DNS service, which forwards outside names | The default when you set nothing |
| `ClusterFirstWithHostNet` | The same, also with `hostNetwork: true` | Node agents that need Service names |
| `Default` | The node's own configuration | Pods that must not depend on cluster DNS |
| `None` | Only what you write in `dnsConfig` | Full control |

> [!warning] "Default" is not the default
> If you leave `dnsPolicy` out, you get `ClusterFirst`.

With `ClusterFirst`, a pod in the namespace `shop` gets a file like this, if the cluster domain is `cluster.local` and the DNS service has the address 10.96.0.10. Search domains of the node are added at the end of the `search` line.

```text
nameserver 10.96.0.10
search shop.svc.cluster.local svc.cluster.local cluster.local
options ndots:5
```

The `search` line is why the short name `web` finds the Service `web` in the same namespace, and `web.shop` works from other namespaces. `ndots:5` means that a name with fewer than five dots is tried with the search domains first. So `api.example.com` (two dots) causes several failed lookups before the right one. A final dot, `api.example.com.`, avoids this. [[07 - Cluster DNS and Service Discovery]] works through the cost.

`dnsConfig` adds to the result of the policy, or replaces it completely with `None`. It accepts up to 3 name servers and 32 search domains.

## Status: phase and conditions

You write `spec`. The system writes `status`, mostly through the kubelet. This section shows how to read it. How a pod moves between the states is in [[02 - Pod Lifecycle, Probes and Termination]].

### Phase

`status.phase` is a one-word summary.

| Phase | Meaning |
|---|---|
| `Pending` | Accepted by the cluster, but at least one container has not been started yet. Includes waiting for a node, volumes and image downloads. |
| `Running` | Bound to a node, all containers created, at least one is running, starting or restarting. |
| `Succeeded` | All containers ended successfully and will not be restarted. |
| `Failed` | All containers ended, at least one in failure, and none will be restarted. |
| `Unknown` | The state could not be obtained. v1.38 no longer sets this value (see the table under Debugging). |

The documentation warns that the phase is not a complete summary and not a state machine. In particular, **`Running` does not mean healthy**. A container that crashes every ten seconds leaves its pod in the phase `Running`.

### The STATUS column is something else

The STATUS column of `kubectl get pods` is a display text, computed for people. It starts from the phase and is replaced by something more specific when there is one: the reason why a container waits (`ImagePullBackOff`, `CrashLoopBackOff`), the reason why it ended (`Completed`, `OOMKilled`), or `Terminating` when the Pod is being deleted. None of these is a phase. This matters in scripts: `kubectl get pods --field-selector=status.phase=Running` also returns pods in `CrashLoopBackOff`.

The READY column shows ready containers out of all containers, for example `1/2`.

### Conditions

Conditions answer separate yes-or-no questions. Each has a `type`, a `status` (`True`, `False` or `Unknown`), a `reason` and a `message`. The normal ones appear roughly in this order:

| Condition | `True` means |
|---|---|
| `PodScheduled` | The Pod has a node |
| `PodReadyToStartContainers` | Sandbox and network are ready (stable since v1.37) |
| `Initialized` | All init containers have completed. Without init containers it is `True` early, before the sandbox exists. |
| `ContainersReady` | All containers are ready |
| `Ready` | The pod may receive traffic from Services |

Others appear only in special situations: `DisruptionTarget` when the Pod is about to be removed by a disruption ([[10 - Disruptions, Eviction and Graceful Shutdown]]), and `PodResizePending` and `PodResizeInProgress` during a change of resources ([[08 - Resource Requests, Limits and Quality of Service]]).

For automation, use `Ready` and not the phase. `kubectl wait --for=condition=Ready pod/web` does this.

### The details per container

`status.containerStatuses` holds one entry per container: its `state` (`waiting`, `running` or `terminated`, with a reason), its `lastState`, `ready`, `restartCount` and `imageID`. `imageID` tells you which image content really runs, which a tag cannot. When a pod has a problem, the answer is usually here or in the events.

## Changing a running Pod

Most of a Pod's `spec` cannot be changed. An update may touch only these fields:

| Field | Allowed change |
|---|---|
| `spec.containers[*].image`, `spec.initContainers[*].image` | Any |
| `spec.activeDeadlineSeconds` | Set it, or lower it |
| `spec.tolerations` | Add entries |
| `spec.schedulingGates` | Remove entries |
| `spec.nodeSelector`, `spec.affinity.nodeAffinity` | Only while the Pod has scheduling gates, and only to narrow the choice (preferred terms may change freely) |

The Pods documentation also lists `spec.terminationGracePeriodSeconds`. In v1.38.0 this works only in one special case, so do not plan with it (see the table under Debugging).

Labels and annotations can be changed at any time.

Some other changes go through a **subresource**, a separate endpoint of the object with its own permission:

| Subresource | Purpose |
|---|---|
| `status` | Used by the kubelet and controllers to report |
| `binding` | Used by the scheduler to set the node |
| `resize` | Change CPU and memory without replacing the pod |
| `ephemeralContainers` | Add a debugging container |
| `dynamic` | Add or remove application containers (alpha in v1.38, off by default) |

**Why so strict?** This is my explanation, not a quotation. The scheduler chose the node, admission approved the content, and the kubelet built the sandbox from the original spec. If most fields could change later, each of these decisions would have to be repeated on a running pod. Replacing the pod reuses the normal path, and it lets a rollout keep old pods until the new ones work.

`metadata.generation` starts at 1 and grows by one with each change to the spec. `status.observedGeneration` tells which generation the kubelet's report is based on (stable since v1.35).

### Dynamic containers

Until now, the list of application containers was fixed at creation. The alpha feature `DynamicContainers` lifts this: a client can add and remove application containers in a running Linux pod through the `dynamic` subresource. The documentation gives three uses: warm pools of prepared pods, frameworks that start tasks inside a pod, and replacing one container while the others keep running.

> [!warning] Admission rules must cover `pods/dynamic`
> A webhook or policy that matches only `pods` does not see updates sent to `pods/dynamic`. If you enable this feature, extend your rules to `pods/dynamic` with the operation `UPDATE` first, and grant the permission sparingly. The documentation says that a user who has it can run any code in the pod.

## Pod templates and controllers

### Why you rarely create a bare Pod

A **bare Pod** (the documentation also says "naked") is one that no controller owns. Compare what happens:

| Event | Bare Pod | Pod owned by a controller |
|---|---|---|
| A container crashes | The kubelet restarts it, following `restartPolicy` | The same |
| Someone deletes the Pod | It is gone | A replacement is created |
| The node fails | It is gone after a timeout | A replacement is created on another node |
| The node is short of memory and evicts the Pod | It ends as `Failed` and stays that way | A replacement is created |
| A new image version | You change it by hand, with an interruption | A controlled rollout |

Bare Pods are fine for experiments and one-time debugging. For everything else:

| You want | Use |
|---|---|
| A service that is always running | [[04 - ReplicaSets and Deployments]] |
| Replicas with a stable name and storage | [[05 - StatefulSets]] |
| One pod on every node | [[06 - DaemonSets]] |
| Work that finishes, once or on a schedule | [[07 - Jobs and CronJobs]] |

### The template

A **pod template** is a Pod's `metadata` and `spec` inside another object, at `spec.template`. The controller copies it for each Pod it creates and fills in the name and the owner.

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
```

Two consequences are worth remembering:

- **Changing a template never changes existing Pods.** The controller creates new Pods and removes old ones, by its own rules. The kubelet knows nothing about templates.
- **Changing a Pod never changes the template.** If you edit a Pod that belongs to a Deployment, the edit is lost with that Pod.

## Static pods and mirror pods

Every pod so far came from the API server. A **static pod** does not. One kubelet reads it from a file on its own node and runs it, without any control plane.

This solves a circular problem: the API server runs in a pod, but who starts it if starting a pod needs an API server? With static pods, the kubelet does. This is how kubeadm runs `etcd`, `kube-apiserver`, `kube-scheduler` and `kube-controller-manager` ([[03 - Cluster Architecture]], [[02 - Building a Cluster with kubeadm]]).

The directory is set by `staticPodPath` in the kubelet configuration (`/etc/kubernetes/manifests` with kubeadm). The kubelet watches it, and also rescans it every 20 seconds by default (`fileCheckFrequency`). It can also fetch a manifest from a URL (`staticPodURL`).

So that you can see static pods, the kubelet creates a **mirror pod** in the API for each one. It is a read-only copy in effect:

| | Static pod | Mirror pod |
|---|---|---|
| Where it exists | In the kubelet, from a file | In the API server |
| Name | As in the file, plus `-<node name>` | The same |
| To change or remove it | Edit or delete the file | Deleting it has no effect on the containers. The kubelet creates it again. |
| How to recognise it | | Annotation `kubernetes.io/config.mirror`, and an owner reference of kind `Node` |

Limits:

- A static pod cannot refer to other API objects: no ServiceAccount, Secret, ConfigMap or persistent volume claim. The kubelet rejects such a file, with an error that begins `static pods may not reference`.
- It cannot have ephemeral containers.
- There is no rollout, no rollback and no scaling. For an agent on every node, use a DaemonSet.

> [!danger] Every file in the directory counts
> The kubelet reads all files whose name does not begin with a dot, whatever the extension. A backup such as `kube-apiserver.yaml.bak` in the same directory is a second definition of the same pod, and the old version can silently win. Keep backups elsewhere.

> [!warning] Write access to that directory is control over the node
> The kubelet runs what it finds there. Admission in the API server cannot prevent it: if the API server rejects the mirror pod, the static pod keeps running and is simply not visible in the API. Protect the directory like the root account.

## Worked examples

> [!info] These examples are illustrative
> They are derived from the documentation and from the v1.38.0 source code (and containerd v2.4.4 for example 2). Nothing here was captured from a cluster. Names, hashes and addresses are invented.

### Example 1: what the API server adds to a minimal Pod

You send only this:

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: tiny
  namespace: shop
spec:
  containers:
    - name: app
      image: registry.example.com/web:1.4.2
      ports:
        - containerPort: 8080
```

By the time it is stored, the object has grown:

| Added by | Field | Value |
|---|---|---|
| Defaulting | `restartPolicy` | `Always` |
| | `dnsPolicy` | `ClusterFirst` |
| | `terminationGracePeriodSeconds` | `30` |
| | `schedulerName` | `default-scheduler` |
| | `enableServiceLinks` | `true` |
| | `securityContext` | `{}` |
| | container `imagePullPolicy` | `IfNotPresent` (the tag is not `latest`) |
| | container `terminationMessagePath`, `terminationMessagePolicy` | `/dev/termination-log`, `File` |
| | port `protocol` | `TCP` |
| Admission (default plugins) | `serviceAccountName` | `default` |
| | a volume and a mount | A short-lived token for that ServiceAccount |
| | `tolerations` | 300 seconds for not-ready and unreachable nodes |
| | `priority`, `preemptionPolicy` | `0`, `PreemptLowerPriority` (without a default PriorityClass) |
| Create logic | `status.phase` | `Pending` |
| | `status.qosClass` | `BestEffort`, because no resources are set |

The token is worth noticing. Every pod receives a credential for the API unless you set `automountServiceAccountToken: false`.

### Example 2: which command runs?

The image has `ENTRYPOINT ["/web"]` and `CMD ["serve", "--port=8080"]`. The container has:

```yaml
env:
  - name: PORT
    value: "9090"
args: ["serve", "--port=$(PORT)", "--host=$(HOST_NAME)", "--label=$$(PORT)"]
```

1. `command` is not set, so the program is the image's `ENTRYPOINT`: `/web`.
2. `args` is set, so the image's `CMD` is ignored completely. That is why `serve` is repeated.
3. `$(PORT)` is defined and becomes `9090`.
4. `$(HOST_NAME)` is not defined. It stays as it is. No error or event is produced.
5. `$$(PORT)` is escaped and becomes the literal `$(PORT)`.

The process receives these arguments:

```text
/web  serve  --port=9090  --host=$(HOST_NAME)  --label=$(PORT)
```

If an application complains about an odd value that contains `$(`, look for a misspelled or later-defined variable.

### Example 3: order in the env list

```yaml
env:
  - name: URL
    value: "https://$(HOST):$(PORT)/"
  - name: HOST
    value: api.example.com
  - name: PORT
    value: "8443"
```

The kubelet processes the list from top to bottom. When it reaches `URL`, neither `HOST` nor `PORT` is known, so `URL` is `https://$(HOST):$(PORT)/`. Move `URL` to the end, and it becomes `https://api.example.com:8443/`.

Service variables and `envFrom` imports are the exception. They are known before the list is read, so any entry can refer to them.

### Example 4: phase, STATUS and READY for a pod with two containers

A pod has the containers `web` and `agent` and no init containers. `web` has no readiness probe, so it is ready when it runs. `restartPolicy` is `Always`.

| Situation | Phase | STATUS | READY |
|---|---|---|---|
| `web` runs, `agent` cannot pull its image and has never started | `Pending` | `ImagePullBackOff` (or `ErrImagePull`) | `1/2` |
| `web` runs, `agent` crashed and waits for its restart | `Running` | `CrashLoopBackOff` | `1/2` |
| Both run | `Running` | `Running` | `2/2` |

The rule behind the first two rows, in the kubelet's `getPhase`: a waiting container that has *never* run makes the pod `Pending`. A waiting container that has run before counts as "stopped", and a pod with a running container and nothing pending is `Running`.

So a pod in the phase `Pending` can have a container that already does work, and a pod in the phase `Running` can be broken. In both cases `Ready` is `False`, because `ContainersReady` needs all containers. A Service sends the pod no traffic, although `web` is fine. That is the price of a second container.

### Example 5: a full name that is too long

A Deployment sets `subdomain: workers` and `setHostnameAsFQDN: true` in the namespace `payments`. One of its Pods is called `checkout-worker-7d9c5b8f6d-x2k4q`. The cluster domain is `cluster.local`.

```text
checkout-worker-7d9c5b8f6d-x2k4q . workers . payments . svc . cluster.local
        32                       1    7    1    8     1  3  1      13        = 67
```

67 is more than 64. The kubelet refuses to create the sandbox. The Pod stays `Pending`, and the STATUS column shows `ContainerCreating`. The message, built from the format string in the source, is:

```text
failed to construct FQDN from pod hostname and cluster domain, FQDN checkout-worker-7d9c5b8f6d-x2k4q.workers.payments.svc.cluster.local is too long (64 characters is the max, 67 characters requested)
```

The API server accepted the Deployment without complaint. The generated part of the name (17 characters with its hyphens) is easy to forget when you count.

### Example 6: a static pod, from file to mirror

The file `/etc/kubernetes/manifests/probe.yaml` on `node-1` defines a pod named `probe` without a namespace.

```mermaid
sequenceDiagram
  participant F as File on node-1
  participant K as kubelet
  participant R as Container runtime
  participant A as API server
  F->>K: "file appears (watch or 20 s rescan)"
  K->>K: "name probe-node-1, namespace default, nodeName node-1, validate"
  K->>R: "RunPodSandbox, then containers"
  K->>A: "POST mirror pod probe-node-1"
  Note over A: "visible in kubectl get pods"
  A-->>K: "a user deletes the mirror pod"
  K->>A: "POST mirror pod again"
  Note over R: "containers were not touched"
```

- The kubelet sets the namespace to `default` because the file names none.
- It derives a UID from the content, the node name and the file path (if the file sets none). An edited file gives a new UID, so the kubelet treats it as a different pod: it stops the old one and starts the new one.
- It adds a toleration for all `NoExecute` taints, so node problems do not evict the pod.
- If the API server cannot be reached, everything except the mirror still works.

## Good practice

- **Use a workload kind, not a bare Pod.** *Documented* (configuration good practices): bare Pods are not rescheduled when their node fails.
- **One main application per pod.** *Documented*: use several containers only when they are tightly coupled.
- **Never deploy `latest`.** *Documented* (Images): it is hard to track what is running, and hard to roll back. Use a specific tag, and a digest where it matters.
- **Name your ports and use the names.** *Rule of thumb*: a Service or probe that refers to `http` keeps working when the number changes. To test it, search your manifests for port numbers that appear more than once.
- **Set `enableServiceLinks: false` if you use DNS.** *Rule of thumb*: it removes accidental variables, and it keeps the environment small in namespaces with many Services. To test it, compare the output of `env` in a container before and after.
- **Set `automountServiceAccountToken: false` when the application does not call the API.** *Rule of thumb*: most applications do not need the token. To test it, remove it in a test environment and look for failed calls. See [[04 - Service Accounts and Workload Identity]].
- **Avoid `hostNetwork` and `hostPort`.** *Documented*: they tie pods to nodes and limit scheduling. Prefer a Service.
- **With `hostNetwork`, set `dnsPolicy: ClusterFirstWithHostNet` and list every port.** *Documented* for both: the DNS page asks for the first, the API reference for the second.
- **Set both `os.name` and a node selector in mixed clusters.** *Documented*: the scheduler does not read `os.name`.
- **Use `exec` when a shell starts your program.** *Rule of thumb*: your program then receives signals directly. To test it, delete a pod and measure whether it stops before the grace period ends.
- **Keep Pod names under 64 characters and without dots.** *Documented*: DNS label rules avoid surprises with the hostname.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| The container exits at once, or "executable not found" | `command` replaced the image's `ENTRYPOINT` and also dropped its `CMD` | Use `args` to change only the arguments, or give the full command |
| A literal `$(NAME)` reaches the application | The variable is undefined, misspelled or defined later in the list | Correct the name or the order |
| `&&`, a pipe or `$HOME` has no effect | There is no shell | Start one with `/bin/sh -c` |
| The application works on `localhost` but not from other pods | It listens on `127.0.0.1` | Listen on `0.0.0.0` (or `::`) |
| "address already in use" in one of two containers | Containers in a pod share ports | Use different ports |
| Different behaviour on different nodes with the same tag | The tag was moved, and `IfNotPresent` kept an old image | Use a new tag or a digest. Compare `imageID` |
| The application reads `tcp://...` where it expects a port number | A Service environment variable collides with its setting | `enableServiceLinks: false`, or set the variable in `env` |
| Service names do not resolve in a `hostNetwork` pod | `ClusterFirst` falls back to the node's DNS | `dnsPolicy: ClusterFirstWithHostNet` |
| `node(s) didn't have free ports for the requested pod ports` | A `hostPort` is taken on every suitable node | Remove `hostPort`, or run fewer replicas than nodes |
| The Pod is `SchedulingGated` | A scheduling gate is still set | Find the controller that owns the gate |
| Pod reason `PodOSNotSupported` | A Windows pod on a Linux node, or the reverse | Add a node selector on `kubernetes.io/os` |
| `pod updates may not change fields other than ...` | You edited an immutable field | Change the template of the owner, or recreate the bare Pod |
| A deleted Pod comes back | A controller owns it, or it is a mirror pod | Change the owner, or the file on the node |
| Files from the image are missing | A volume is mounted over their directory | Mount at another path |
| The pod's IP address changed, but the Pod did not | The sandbox was recreated, for example after a reboot | Use a Service, not the address |
| The Pod stays in `ContainerCreating` with "failed to construct FQDN" | The full name has more than 64 characters | Shorten the names, or drop `setHostnameAsFQDN` |

## Debugging

### Read the Pod in this order

```bash
kubectl -n shop get pod web -o wide
kubectl -n shop describe pod web
kubectl -n shop get pod web -o yaml
kubectl -n shop logs web -c web
kubectl -n shop logs web -c web --previous
```

1. **Is there a node?** The NODE column of `-o wide`. If it is empty, read the condition `PodScheduled` and the `FailedScheduling` event.
2. **Is there a sandbox?** The condition `PodReadyToStartContainers`. `False` points to volumes, the network plugin or the runtime.
3. **What do the containers say?** `state` and `lastState` in `containerStatuses`: reason, exit code, message.
4. **Is it ready?** If all containers run but the pod is not ready, look at the readiness probe.
5. **Who owns it?** `metadata.ownerReferences` tells you where to make the change.

### Compare what you wrote with what runs

Many errors are visible in the stored object: a default that you did not expect, a sidecar added by a webhook, a changed policy. These commands print the parts that most often differ:

```bash
kubectl -n shop get pod web -o jsonpath='{.spec.containers[*].name}'
kubectl -n shop get pod web -o jsonpath='{.spec.containers[0].command}{.spec.containers[0].args}'
kubectl -n shop get pod web -o jsonpath='{.status.containerStatuses[0].imageID}'
```

The `command` in the object is what you *asked for*. If it is empty, the image decides, and you have to look at the image.

If the image has no shell, `kubectl exec` cannot help. `kubectl debug` adds a temporary container with tools ([[03 - Init Containers, Sidecars and Multi-Container Patterns]]). Complete methods are in [[04 - Troubleshooting Workloads]].

### A static pod does not appear

Look at the node, not at the API. The kubelet's log says why it rejected a file. Common reasons are a reference to an API object, a YAML error, or a second file with the same pod name. If the containers run but no mirror pod exists, the API server rejected the mirror, and the kubelet logs `Failed creating a mirror pod`.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Changing the grace period | "Pods" lists `spec.terminationGracePeriodSeconds` among the fields that an update may change. | It may only be set to 1, and only if it was negative before (`pkg/apis/core/validation/validation.go`, `validatePodSpecUpdate`). | Set the right value at creation. For a single deletion, use `kubectl delete --grace-period`. |
| Phase `Unknown` | "Pod Lifecycle" describes it as a phase that typically occurs when the node cannot be contacted. | The constant is marked as deprecated and "isn't being set since 2015" (`staging/src/k8s.io/api/core/v1/types.go`). kubectl can still *display* `Unknown` for a Pod that is being deleted from an unreachable node. | Do not alert on the phase `Unknown`. Watch the `Ready` conditions of Pods and nodes. |
| `args` left out | The API reference for `args` says that the image's `CMD` is used if `args` is not provided. | containerd v2.4.4 uses `CMD` only if `command` is not set either (`internal/cri/opts/spec_opts.go`, `WithProcessArgs`). The task page "Define a Command and Arguments for a Container" does not describe this case. | If you set `command`, write all arguments yourself. |
| Pull policy for `image:latest@sha256:...` | "Images" gives two rules that both match: a digest gives `IfNotPresent`, the tag `latest` gives `Always`. | The tag is checked, so the result is `Always` (`pkg/apis/core/v1/defaults.go`). | Harmless for correctness, because the digest decides the content. Set the policy explicitly if the registry may be unreachable. |
| Length of `hostnameOverride` | "Pod Hostname" allows 64 characters. | The API server accepts 64, but the kubelet cuts any hostname after 63 (`pkg/kubelet/kubelet_pods.go`, `truncatePodHostnameIfNeeded`). | Stay at 63 or fewer. |
| Default hostname | "Pod Hostname" says it is the Pod's name. | The same, but cut to 63 characters without a trailing `-` or `.`. A Pod name can have 253. | Two Pods with long, similar names can have the same hostname. |
| Port names | The API reference says that each named port in a pod must have a unique name. | Duplicates inside one container are rejected. Across containers there is only a warning (`pkg/api/pod/warnings.go`). | Do not ignore the warning: Services and probes use the first match. |

## Checklist

- [ ] The application runs under a Deployment, StatefulSet, DaemonSet or Job, not as a bare Pod.
- [ ] Every container in the pod needs to be placed, scaled and removed together with the others.
- [ ] Images have a specific tag or a digest, never `latest`.
- [ ] I know the image's `ENTRYPOINT` and `CMD` before I set `command` or `args`.
- [ ] Variables used in `$(...)` are defined earlier in the list.
- [ ] Ports have names, and the application listens on all addresses.
- [ ] No `hostNetwork`, `hostPID`, `hostIPC` or `hostPort` without a written reason.
- [ ] Nothing depends on a pod's IP address staying the same.
- [ ] My automation checks the `Ready` condition, not the phase or the STATUS column.
- [ ] There are no backup files in the static pod directory.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Prove what is shared.** Goal: see the boundary between pod and container. Run a pod with two containers from different images, one of them a small web server. Observe from the second container: the hostname, the network interfaces, the list of processes, the root filesystem, and whether the web server answers on `localhost`. Repeat with `shareProcessNamespace: true` and note which answers change.
2. **Lose the container, keep the address.** Goal: see what the sandbox is for. Note a pod's IP address, make its main process exit, and observe the address, the restart count and the Pod's UID. Then delete the Pod of a Deployment and observe the same three values on the replacement.
3. **Collect all phases.** Goal: separate phase from STATUS. Create pods that end up `Pending`, `Running`, `Succeeded` and `Failed`, and one that shows `CrashLoopBackOff`. Observe the phase, the STATUS column and the `Ready` condition of each.
4. **Try to edit a Pod.** Goal: learn the limits of an update. On a bare Pod, change the image, then an environment variable, then a label. Observe which changes are accepted, and what happens to the container, the UID and the restart count.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Pods: `/docs/concepts/workloads/pods/`
- Pod Lifecycle: `/docs/concepts/workloads/pods/pod-lifecycle/`
- Pod Conditions: `/docs/concepts/workloads/pods/pod-condition/`
- Pod Hostname: `/docs/concepts/workloads/pods/pod-hostname/`
- Static Pods: `/docs/concepts/workloads/pods/static-pods/`
- Dynamic Containers: `/docs/concepts/workloads/pods/dynamic-containers/`
- Scheduling Group: `/docs/concepts/workloads/pods/scheduling-group/`
- Advanced Pod Configuration: `/docs/concepts/workloads/pods/advanced-pod-config/`
- Images: `/docs/concepts/containers/images/`
- Container Environment: `/docs/concepts/containers/container-environment/`
- Container Runtimes: `/docs/setup/production-environment/container-runtimes/`
- Define a Command and Arguments for a Container: `/docs/tasks/inject-data-application/define-command-argument-container/`
- Define Dependent Environment Variables: `/docs/tasks/inject-data-application/define-interdependent-environment-variables/`
- Share Process Namespace between Containers in a Pod: `/docs/tasks/configure-pod-container/share-process-namespace/`
- Create static Pods: `/docs/tasks/configure-pod-container/static-pod/`
- Adding entries to Pod /etc/hosts with HostAliases: `/docs/tasks/network/customize-hosts-file-for-pods/`
- DNS for Services and Pods: `/docs/concepts/services-networking/dns-pod-service/`
- Network Plugins: `/docs/concepts/extend-kubernetes/compute-storage-net/network-plugins/`
- Pod Scheduling Readiness: `/docs/concepts/scheduling-eviction/pod-scheduling-readiness/`
- Assigning Pods to Nodes: `/docs/concepts/scheduling-eviction/assign-pod-node/`
- Pod Security Standards: `/docs/concepts/security/pod-security-standards/`
- Feature Gates: `/docs/reference/command-line-tools-reference/feature-gates/`
- Kubernetes Configuration Good Practices (blog, 2025-11-25): `/blog/2025/11/25/configuration-good-practices/`

Kubernetes Enhancement Proposals (KEPs), the GitHub repository `kubernetes/enhancements`:

- KEP-495: Shared PID Namespace
- KEP-4762: Allows setting arbitrary FQDN as the pod's hostname
- KEP-6313: Network-Isolated Pod Sandboxes

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `staging/src/k8s.io/api/core/v1/types.go` (Pod types and field descriptions)
- `pkg/apis/core/v1/defaults.go`, `pkg/util/parsers/parsers.go` (defaults)
- `pkg/apis/core/validation/validation.go`, `pkg/api/pod/warnings.go`, `pkg/api/pod/util.go` (validation, warnings, API references)
- `pkg/registry/core/pod/strategy.go`, `plugin/pkg/admission/serviceaccount/admission.go`, `plugin/pkg/admission/priority/admission.go` (create path)
- `staging/src/k8s.io/apiserver/pkg/storage/names/generate.go` (generated names)
- `pkg/kubelet/kubelet_pods.go` (hostname, environment, hosts file, phase), `pkg/kubelet/util/util.go`, `pkg/kubelet/network/dns/dns.go`
- `pkg/kubelet/kuberuntime/kuberuntime_sandbox.go`, `pkg/kubelet/kuberuntime/util/util.go`, `pkg/kubelet/kuberuntime/kuberuntime_manager.go` (sandbox)
- `pkg/kubelet/config/common.go`, `pkg/kubelet/config/file.go`, `pkg/kubelet/pod/mirror_client.go`, `pkg/kubelet/kubelet.go` (static and mirror pods)
- `pkg/kubelet/lifecycle/predicate.go` (kubelet admission)
- `pkg/scheduler/framework/plugins/nodeports/node_ports.go`
- `pkg/printers/internalversion/printers.go` (the STATUS column)
- `build/pause/linux/pause.c`
- `staging/src/k8s.io/cri-api/pkg/apis/runtime/v1/api.proto` (CRI)
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)

Other projects:

- containerd: the GitHub repository `containerd/containerd` at tag v2.4.4, `internal/cri/opts/spec_opts.go`

## Self-check questions

1. Two containers in one pod both want to listen on port 8080. What happens, and why?
2. A container crashes and restarts. Does the pod's IP address change? When can it change while the Pod object stays the same?
3. An image has `ENTRYPOINT ["/app"]` and `CMD ["--safe"]`. You set `command: ["/app"]` and nothing else. Which arguments does the program get?
4. You remove an entry from a container's `ports` list. Is the port closed now?
5. `kubectl get pods` shows `CrashLoopBackOff`. What is the phase of the Pod, and what does that mean for a script that looks for `Running`?
6. You delete the pod `kube-apiserver-cp-1` with kubectl. What happens to the API server process?
7. You set `spec.os.name: windows` and the Pod is placed on a Linux node. Why, and how do you prevent it?
8. Why does a changed environment variable in a Deployment lead to new Pods and not to updated ones?

> [!success]- Answers
> 1. The second one fails with "address already in use". The containers share one network namespace and therefore one port range.
> 2. No, because the network belongs to the sandbox. It can change when the sandbox is recreated, for example after a reboot of the node.
> 3. None. Setting `command` replaces `ENTRYPOINT` and also drops the image's `CMD`.
> 4. No. The list is information. A process that listens on all addresses stays reachable. Use a NetworkPolicy to block it.
> 5. Usually `Running`, because a container that has run before and waits for its restart does not make the pod `Pending`. The script counts a broken pod as fine. It should check the `Ready` condition.
> 6. Nothing. It is a mirror pod. The kubelet keeps the static pod running and creates the mirror again. To stop it, you would have to remove the file on the node.
> 7. The scheduler does not look at `os.name`. The kubelet then rejects the Pod with `PodOSNotSupported`. Add a node selector for `kubernetes.io/os: windows`.
> 8. A Pod's environment cannot be changed after creation. The Deployment controller creates new Pods from the changed template and removes the old ones.

**Next:** [[02 - Pod Lifecycle, Probes and Termination]]
