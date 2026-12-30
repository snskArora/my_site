#kubernetes #workloads

# Init Containers, Sidecars and Multi-Container Patterns

> [!abstract] What you will learn
> - The four kinds of container a pod can hold, and how their lifecycles differ.
> - How init containers run, fail, retry and run again, and why they must be safe to repeat.
> - What makes a sidecar a real sidecar: its place in the start order, its probes, its shutdown order, and why it does not block a Job.
> - How to add a temporary ephemeral container to a running pod, and what it cannot do.
> - The sidecar, ambassador and adapter patterns, and when a separate pod is the better answer.
> - How containers in a pod share network, volumes and, if you ask for it, processes.
> - How to calculate the CPU and memory that a multi-container pod reserves, and how pod-level resources simplify it.

## Summary

Most pods need one container. Some need help: a step that must finish before the application starts, or a helper that must run beside it for its whole life. Kubernetes has a separate mechanism for each.

| Kind | Field | Runs | Typical use |
|---|---|---|---|
| App container | `spec.containers` | Alongside the other app containers, after initialization | The application |
| Regular init container | `spec.initContainers` | One at a time, to completion, before the app containers | Preparation |
| Sidecar container | `spec.initContainers` with `restartPolicy: Always` | From its place in the init order until after the app containers stop | Proxy, log shipper, config reloader |
| Ephemeral container | `spec.ephemeralContainers`, added later through a subresource | On demand in an existing pod, never restarted | Debugging |

Three rules explain most behaviour:

1. **Init entries start in list order.** A regular init container must *finish* before the next entry starts. A sidecar must only have *started*.
2. **Shutdown is the reverse for sidecars.** App containers stop first. Then the sidecars stop, last one first.
3. **A pod reserves the larger of two numbers:** the peak during initialization, or the sum while running. This is calculated for each resource separately, and the reservation stays for the pod's whole life.

Everything here describes Kubernetes v1.38.0. Init containers, sidecar containers (since v1.33) and ephemeral containers (since v1.25) are stable. Pod-level resources became stable in v1.38. This file assumes the pod basics from [[01 - Pods]]. Probe settings, restart backoff and the general termination sequence are in [[02 - Pod Lifecycle, Probes and Termination]].

## Why put more than one container in a pod?

Containers in one pod are always placed on the same node, share one network address, and can share volumes. They also live and die together: you cannot scale or schedule one of them separately. So the question to ask is not "are these two programs related?" but "must every copy of the first have its own copy of the second, right next to it?"

- A web application and its database: no. They scale differently, and the data must outlive a web pod. Use two workloads.
- A web application and a proxy that encrypts its traffic over `localhost`: yes.

The gain is separation. The helper has its own image, its own release cycle, its own resource settings and its own security settings, and the application image stays small. The cost is that every replica pays for the helper, and that each extra container is one more thing that can keep the pod from becoming ready.

## Init containers

### What they are for

An init container is an ordinary container that runs to completion before the application starts. The documentation lists the advantages of its separate image: it can hold tools that you do not want in the application image, and it can have access to Secrets that the application container never sees, because volumes are mounted per container.

Common uses are rendering a configuration file, fetching data into a shared volume, setting up something that needs more privilege than the application, and waiting for a precondition.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: web
  namespace: shop
spec:
  initContainers:
    - name: render-config
      image: registry.example.com/config-tool:2.1.0
      args: ["--output", "/work/app.conf"]
      volumeMounts:
        - name: config
          mountPath: /work
  containers:
    - name: web
      image: registry.example.com/web:1.4.2
      volumeMounts:
        - name: config
          mountPath: /etc/web
          readOnly: true
  volumes:
    - name: config
      emptyDir: {}
```

An `emptyDir` is an empty directory that lives as long as the pod ([[01 - Volumes and Ephemeral Storage]]). It is the usual way to hand a result to the application: an init container has exited before the application starts, so the two cannot talk over the network.

### Order and failure

The kubelet waits until the pod's network and volumes are ready. Then it runs the init containers one at a time, in list order. Only when all have succeeded does it start the app containers.

When an init container fails, the result depends on the restart policy:

| Pod `restartPolicy` | A regular init container exits with an error |
|---|---|
| `Always` (default) | It is retried, as if the policy were `OnFailure` |
| `OnFailure` | It is retried |
| `Never` | The pod fails. Its phase becomes `Failed` |

Retries use the usual growing delay, 10 s, 20 s, 40 s and so on up to 300 s. Later init containers and the application wait.

A single init container can override the pod's policy with its own `restartPolicy`. For example, `restartPolicy: Never` on an init container in an `Always` pod means "try once, and fail the pod if it does not work". This belongs to the feature `ContainerRestartRules` (beta, on by default since v1.35), which is explained in [[02 - Pod Lifecycle, Probes and Termination]].

While initialization runs, the pod's phase is `Pending` and its condition `Initialized` is `False`. There is no built-in time limit. The field `spec.activeDeadlineSeconds` sets one, but the documentation recommends it only for Jobs, because the deadline continues to count after initialization and would kill a healthy application too.

### What an init container cannot have

A regular init container may not set `lifecycle`, `livenessProbe`, `readinessProbe` or `startupProbe`. The API server rejects them with `may not be set for init containers without restartPolicy=Always`. The reason is simple: "ready" and "completed" would mean the same thing for a container whose only job is to finish.

### When they run again

A container restart inside a running pod does not repeat initialization. If the application crashes, only the application restarts. Init containers run again when:

- **a new pod is created**, which includes every rollout, eviction and scale-up;
- **the pod's sandbox is recreated**, for example after a node reboot. The *sandbox* is the shared environment, mainly the network, that all containers of the pod join;
- **the container runtime restarts while an init container is executing** and its state is lost;
- **a container triggers `RestartAllContainers`**, an action in the container restart rules (beta, on by default since v1.36). It restarts everything in the pod in place, including the init containers. The pod keeps its UID, address and volumes.

So the documentation requires init code to be *idempotent*: running it twice must give the same result as running it once. In particular, an `emptyDir` survives a sandbox restart, so files from the last attempt may still be there.

Changing the `image` of a regular init container in an existing Pod restarts nothing. Changing it in a Deployment's template creates new pods, like any other template change.

### Waiting for a dependency

A popular init container loops until a database or another Service answers. It works, but know what you get. The check runs once, before the start. It says nothing about the dependency five minutes later, so the application needs retry logic in any case. During an outage, every new pod hangs in `Init:0/1`, even if the application could have served part of its requests. Prefer retries in the application ([[11 - Designing Applications for Kubernetes]]), and use a waiting init container for software that you cannot change.

## Sidecar containers

### The problem with a plain second container

For years, a "sidecar" was just a second entry in `spec.containers`. The sidecar KEP (Kubernetes Enhancement Proposal, the design document of a feature) lists what went wrong:

- **Start:** nothing guaranteed that the proxy or log shipper was up before the application, or that init containers could use it.
- **Stop:** all containers received the stop signal at about the same time. A log shipper could exit before the application wrote its last lines, or a proxy could leave while requests were still open.
- **Jobs:** a Job's pod is complete only when its containers have exited. A helper that runs forever kept the pod alive forever.
- **Restarts:** in a pod with `restartPolicy: Never`, a crashed helper stayed dead while the main container still needed it.

### The mechanism

A native sidecar is an entry in `initContainers` with `restartPolicy: Always`.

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
      initContainers:
        - name: proxy
          image: registry.example.com/proxy:3.0.1
          restartPolicy: Always
          startupProbe:
            httpGet:
              path: /ready
              port: 15021
            periodSeconds: 1
            failureThreshold: 30
        - name: render-config
          image: registry.example.com/config-tool:2.1.0
      containers:
        - name: web
          image: registry.example.com/web:1.4.2
```

Why reuse `initContainers`, although the name fits badly? Because the start order between sidecars and init steps matters. Here `render-config` may need the proxy to reach the network. One ordered list can express that. The KEP considered a new list and a new field, and chose the existing ones.

> [!warning] The place matters, not only the field
> Since `ContainerRestartRules`, an entry in `spec.containers` may also have `restartPolicy: Always`. That does **not** make it a sidecar. It is an app container that always restarts, so it gets no start or stop order, and a pod that should complete never does.

### Start order: "started", not "ready"

The kubelet moves on to the next entry when the sidecar's status field `started` is true:

| The sidecar has | The next entry starts when |
|---|---|
| No startup probe | The process is running |
| A `startupProbe` | The probe has succeeded |
| A `postStart` hook | The hook has completed as well |
| Only a `readinessProbe` | The process is running. Readiness is **not** awaited |

A running process is not a listening one. If the application needs the sidecar from its first moment, give the sidecar a startup probe. If that probe never succeeds, the application never starts, and that is the trade you make.

### While the pod runs

- **Restarts:** a sidecar is restarted whenever it exits, whatever the exit code and whatever the pod's `restartPolicy`. The normal backoff applies. The app containers are not touched, and the pod is not initialized again.
- **Probes:** all three types work. A failed liveness or startup probe restarts only the sidecar.
- **Readiness counts:** the pod is `Ready` only if its sidecars are ready too. A broken readiness probe on a metrics helper takes the whole pod out of its Services. Give a sidecar a readiness probe only if the pod really cannot serve without it.
- **Ports:** a Service can send traffic to a sidecar's port, also by port name. This is how a proxy sidecar receives requests. The ports of regular init containers are never used.
- **Image changes:** changing a sidecar's image in an existing Pod restarts that container, but not the pod.

### Shutdown order

When the pod is deleted, the grace period (`terminationGracePeriodSeconds`, default 30 s) starts for the pod as a whole:

1. `preStop` hooks run at once in all containers that have one, **including the sidecars**.
2. Each app container receives its stop signal (`SIGTERM` by default) when its own hook is done.
3. When the last app container has exited, the last sidecar in the list receives its stop signal. When it has exited, the one before it follows, and so on.
4. If the grace period ends first, the ordering is given up. All remaining containers are stopped at the same time with a short final grace period, which is 2 seconds in the KEP and in the code.

```mermaid
sequenceDiagram
  participant K as kubelet
  participant W as web (app)
  participant L as log-shipper (sidecar 2)
  participant P as proxy (sidecar 1)
  Note over K,P: "Start, in list order"
  K->>P: "start"
  P-->>K: "startup probe succeeds"
  K->>L: "start"
  L-->>K: "started"
  K->>W: "start"
  Note over K,P: "Stop, app first, then sidecars in reverse"
  K->>W: "SIGTERM"
  W-->>K: "exited"
  K->>L: "SIGTERM"
  L-->>K: "exited"
  K->>P: "SIGTERM"
  P-->>K: "exited"
```

Three consequences:

- **Sidecars get what is left.** If the application uses 28 of 30 seconds, all sidecars together have about 2. The documentation adds that non-zero exit codes from sidecars during termination are normal and should be ignored by tools.
- **A `preStop` sleep in a sidecar no longer helps.** It runs at the beginning, beside the application's shutdown, and the ordering now does its job. The documentation says that you can remove hooks which only existed to control the order.
- **A sidecar that exits early stays down.** If a sidecar crashes, or its `preStop` hook makes it exit, while the application is still draining, v1.38 does not restart it. The original KEP planned such restarts. They were split into KEP-4438, whose code is not in v1.38.0.

### Sidecars in Jobs

A native sidecar does not keep a Job's pod alive. When all app containers have finished and none will be restarted, the kubelet stops the sidecars, and the pod's result depends only on the app containers and regular init containers. A sidecar that had to be killed does not make the Job fail.

The pod reaches `Succeeded` only after the sidecars have stopped. A sidecar that ignores the stop signal therefore delays every Job by the full grace period, as example 3 shows. See [[07 - Jobs and CronJobs]].

### Injected sidecars

Many sidecars are not in your manifest. A service mesh, for example, often adds its proxy with a mutating admission webhook, which changes the Pod while it is being created ([[11 - Service Mesh]], [[05 - Admission Control, Webhooks and CEL Policies]]). So the Pod object, not your Deployment, shows what really runs. The documentation warns about webhooks built with an old client library: they can drop the container-level `restartPolicy` as an unknown field. The sidecar then becomes an ordinary init container that never finishes, and the pod is stuck in initialization.

### Native sidecar or second app container?

| | Native sidecar | Second entry in `containers` |
|---|---|---|
| Runs before the application | Yes, guaranteed | No guarantee |
| Available to later init containers | Yes | No |
| Stops after the application | Yes, within the grace period | No, about the same time |
| Blocks completion of a Job | No | Yes, until it exits |
| Restart behaviour | Always | Follows the pod's or its own policy |
| Exit code affects the pod's phase | No | Yes |

Use a second app container when both parts are the application, neither depends on the other's start, and the failure of either should count.

## Ephemeral containers

A pod's containers are fixed when it is created. That is a problem when a minimal image has no shell and you need to look inside a running pod. An **ephemeral container** is a temporary container that you add to an existing pod. The usual way is `kubectl debug`:

```bash
kubectl -n shop debug -it web-7c9d8-abcde --image=registry.example.com/debug-tools:1.0 --target=web
```

`--target` sets `targetContainerName`. It asks the runtime to run the new container in the process namespace of that container, so that you can see its processes. The container runtime must support this.

It is built for inspection, not for workloads, and the API enforces that:

- `ports`, `resources`, `lifecycle` and all probes are rejected with `cannot be set for an Ephemeral Container`. So are volume mounts with `subPath`.
- It is never restarted, and it cannot be changed or removed. Its entry stays in the Pod until the Pod is deleted.
- It reserves nothing, but what it uses still counts. The API reference warns that the kubelet may evict the pod if an ephemeral container pushes it over its allocation.
- Static pods (pods that the kubelet reads from local files) do not support it.
- It can start while the pod is still stuck in an init container. The kubelet handles ephemeral containers first, on purpose.

### Permission

Adding one is a write to the subresource `pods/ephemeralcontainers`, not to the pod itself. The default roles `admin` and `edit` do not include it. The documentation calls this deliberate: some policies do not look at ephemeral containers, so a cluster administrator should decide who may add them. Grant `patch` and `update` on it explicitly.

> [!warning] Treat this as permission to run code inside the pod
> A new container joins the pod's network, and it can mount the pod's volumes. Pod Security admission checks ephemeral containers, but your own admission webhooks and policies must match `pods/ephemeralcontainers` to see them. See [[03 - Authorization and RBAC]] and [[06 - Pod Security - Security Contexts and Pod Security Standards]].

The full debugging method, including copies of a pod, is in [[04 - Troubleshooting Workloads]].

### A new alternative: dynamic containers

v1.38 adds an alpha feature, `DynamicContainers` (off by default), that can add and remove real **app** containers in a running pod through the subresource `pods/dynamic`. Its purposes are pre-started pods that receive work later, and frameworks that manage their own tasks.

| | Ephemeral container | Dynamic container |
|---|---|---|
| Stage in v1.38 | Stable | Alpha, off by default |
| Purpose | Debugging | Running work |
| Resources and probes | No | CPU, memory and probes |
| Affects readiness | No | Yes |
| Can be removed | No | Yes |
| Subresource | `pods/ephemeralcontainers` | `pods/dynamic` |

You cannot add init containers or sidecars this way. Admission rules that match only `pods` do not see these changes either.

## The classic patterns

The names come from a 2015 article by Brendan Burns on the Kubernetes blog. They describe what the helper is *for*. In Kubernetes terms, all three are normally built as native sidecars today.

```mermaid
flowchart LR
  subgraph S["Sidecar: extends the app"]
    A1["app"] -- "writes files" --> V1[("shared volume")]
    V1 --> H1["log shipper"]
  end
  subgraph B["Ambassador: represents the outside"]
    A2["app"] -- "localhost" --> H2["proxy"]
    H2 --> X2["remote service"]
  end
  subgraph D["Adapter: presents the app"]
    X3["monitoring system"] --> H3["format converter"]
    H3 -- "localhost" --> A3["app"]
  end
```

| Pattern | The helper | Direction | Example |
|---|---|---|---|
| Sidecar | Adds a function to the application | Beside it | Ship log files, keep content in sync with Git |
| Ambassador | Makes the outside world look simple to the application | Outbound | The application talks to `localhost`. The helper finds the right server and adds TLS and retries |
| Adapter | Makes the application look standard to the outside world | Inbound | Convert an application's own statistics to the format that the monitoring system expects |

A later article on the same blog (2025) adds two: the *init container* pattern, and the *configuration helper*, a sidecar that fetches configuration first and then keeps it current.

### When not to use one

| Situation | Better choice |
|---|---|
| The helper serves the whole node, such as an agent that reads all container logs | A DaemonSet, one pod per node ([[06 - DaemonSets]]) |
| The helper has its own scaling needs or its own users | A separate Deployment with a Service |
| The step must run once per release, not once per pod, such as a schema migration | A Job ([[07 - Jobs and CronJobs]]) |
| The function is a small library call in a program that you own | The library |

My arithmetic for the first row: a 100 MiB log agent as a sidecar in 40 pods on one node costs 4,000 MiB there. As a DaemonSet it runs once.

## What the containers share

| Shared | By default | How to use it |
|---|---|---|
| Network: address, ports, `localhost` | Always | Two containers cannot listen on the same address and port |
| Volumes | Only where mounted | Declare in `spec.volumes`, mount in each container that needs it |
| Root filesystem | Never | Use a volume |
| Processes | No | `shareProcessNamespace: true` |

With `shareProcessNamespace: true`, every container sees the processes of the others. This lets a helper send a signal to the application, for example to reload its configuration, and it makes debugging easier. The documentation names three effects to consider first:

1. **Your program is no longer process 1.** The sandbox process is. Programs that insist on being process 1, such as `systemd`, may refuse to start, and `kill -HUP 1` reaches the wrong process.
2. **Process information is visible to all.** Passwords in arguments or environment variables are then protected only by normal Unix permissions.
3. **Filesystems become reachable** through `/proc/<pid>/root`, again limited only by Unix permissions.

It cannot be combined with `hostPID: true`. For the Linux side, see [[02 - Containers from First Principles]].

> [!tip] Reload without shared processes
> If the helper only has to tell the application about a new file, an HTTP reload endpoint on `localhost` or an application that watches the file avoids all three effects.

## Resources of a multi-container pod

Requests and limits are explained in [[08 - Resource Requests, Limits and Quality of Service]]. This section covers only how the values of several containers combine. The documentation calls the result the pod's **effective** request or limit. The scheduler, quotas and the pod's control group (the kernel's resource limits for the pod) all use it.

### The formula

For each resource separately:

- **Initialization value:** for each regular init container, add its request to the requests of all sidecars listed *before* it. Take the highest result.
- **Running value:** the sum of all app containers and all sidecars.
- **Effective request:** the higher of the two, plus the pod overhead, if there is any. Overhead is an extra amount that a runtime class can add.

Two details are easy to miss. The result for CPU may come from one phase and the result for memory from the other. And the reservation never shrinks: a large init container costs that capacity for the pod's whole life.

For limits the same method applies, but a container without a limit counts as unlimited. One helper without a memory limit means that the pod as a whole has none.

### Order changes the price

Because only *earlier* sidecars count, a heavy init container is cheaper before the sidecars than after them. Example 1 shows a difference of 100m CPU per pod. Move it only if it does not need the sidecar.

### Quality of service

The QoS class (quality of service, which influences who is evicted or killed first) looks at **all** init, sidecar and app containers. Without pod-level resources, a pod is `Guaranteed` only if every one of them has CPU and memory requests equal to its limits. One injected proxy without limits turns a `Guaranteed` pod into a `Burstable` one.

For `Burstable` pods the kubelet protects sidecars a little. Small requests normally make a process a preferred victim of the kernel's out-of-memory killer. A sidecar's `oom_score_adj` (the value that steers this choice, where lower is safer) is therefore never worse than that of the app container with the smallest memory request.

### Pod-level resources

Setting good values for each of five containers is hard, and unused capacity in one is not reserved for the others. The field `spec.resources` sets the values once for the whole pod. The feature, `PodLevelResources`, was on by default as beta since v1.34 and is stable since v1.38:

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: web
  namespace: shop
spec:
  resources:
    requests:
      cpu: 500m
      memory: 768Mi
    limits:
      cpu: "1"
      memory: 1Gi
  initContainers:
    - name: proxy
      image: registry.example.com/proxy:3.0.1
      restartPolicy: Always
    - name: log-shipper
      image: registry.example.com/log-shipper:0.9.4
      restartPolicy: Always
  containers:
    - name: web
      image: registry.example.com/web:1.4.2
      resources:
        requests:
          cpu: 250m
          memory: 512Mi
```

The rules from the documentation:

- `cpu`, `memory` and `hugepages-<size>` are supported for this purpose. Windows pods cannot use the field.
- For a resource that is set at pod level, the pod-level value **replaces** the calculation above, for scheduling, for the QoS class and for the pod's control group.
- The pod-level request must be at least the effective request of the containers, init containers included.
- No single container may have a CPU or memory limit above the pod's limit. The *sum* of the container limits may be higher. That is the point: containers can use what the others leave idle.
- A container without its own limit is bounded by the pod's limit.
- Missing pod-level values are filled in. A missing request becomes the containers' effective request, or the pod-level limit if no container requests that resource.

The trade-off is isolation. In this example, a leak in `log-shipper` can use memory up to the pod's 1 GiB, and then any container in the pod may be killed for it. Set a limit on the containers that you trust least.

Changing resources in a running pod is possible for app containers, sidecars, and regular init containers while they run, but not for ephemeral containers. Pod-level values can be resized in place too, stable since v1.38. See [[08 - Resource Requests, Limits and Quality of Service]].

## Worked examples

> [!info] These examples are illustrative
> They are derived from the documentation, KEP-753 and the v1.38.0 source code. The numbers are calculated by hand from the stated rules. Nothing was captured from a cluster.

### Example 1: what does this pod reserve?

| # | Container | Kind | CPU request | Memory request |
|---|---|---|---|---|
| 1 | `fetch` | init | 100m | 64Mi |
| 2 | `proxy` | sidecar | 100m | 128Mi |
| 3 | `prepare` | init | 500m | 512Mi |
| 4 | `log-shipper` | sidecar | 50m | 64Mi |
| 5 | `web` | app | 250m | 512Mi |

| Moment | Running | CPU | Memory |
|---|---|---|---|
| Step 1 | `fetch` | 100m | 64Mi |
| Step 3 | `proxy` + `prepare` | 100 + 500 = 600m | 128 + 512 = 640Mi |
| Running | `proxy` + `log-shipper` + `web` | 100 + 50 + 250 = 400m | 128 + 64 + 512 = 704Mi |
| **Effective request** | the higher value of each column | **600m** | **704Mi** |

CPU is decided by initialization, memory by the running phase. The pod keeps 600m reserved, although its running containers ask for only 400m.

Now move `prepare` before `proxy`. Its step needs 500m and 512Mi. The effective request becomes 500m and 704Mi. With 100 replicas, that one change frees 100 x 100m = 10 CPUs.

If you gave this pod a pod-level CPU request of 500m in the *original* order, the API server would reject it, because 500m is below the effective 600m. The message contains `must be greater than or equal to aggregate container requests of 600m`.

### Example 2: a shutdown, second by second

The pod has the sidecars `proxy` and `log-shipper`, in this order, and a grace period of 30 s. `web` has a `preStop` sleep of 5 s and then needs 12 s to drain. `log-shipper` needs 3 s to flush, `proxy` needs 2 s.

| Time | Event | Left for the rest |
|---|---|---|
| 0 s | The pod is marked for deletion. The `preStop` sleep of `web` begins | 30 s |
| 5 s | `web` receives `SIGTERM` | 25 s |
| 17 s | `web` exits. `log-shipper` receives `SIGTERM` | 13 s |
| 20 s | `log-shipper` exits. `proxy` receives `SIGTERM` | 10 s |
| 22 s | `proxy` exits. The pod is finished | 8 s unused |

Now `web` hangs and never exits:

| Time | Event |
|---|---|
| 5 s | `web` receives `SIGTERM` |
| 30 s | The grace period is over. `web` is killed with `SIGKILL`. Both sidecars receive `SIGTERM` at the same moment, without order |
| 32 s | Any sidecar that is still running is killed |

`log-shipper` needed 3 s and got 2. The last log lines, which would have explained the hang, are lost. A safe grace period is at least the sum of the longest path: 5 + 12 + 3 + 2 = 22 s here, plus a margin.

### Example 3: a Job with a deaf sidecar

A Job runs `report`, which takes 40 s. The native sidecar is a shell script that follows a log file. The shell is process 1 in its container and has no handler for `SIGTERM`, so the kernel does not deliver the signal's default effect ([[02 - Containers from First Principles]]).

1. At 40 s, `report` exits with code 0. No app container is running, and none will be restarted.
2. The kubelet stops the sidecar: `SIGTERM`, with the full 30 s of grace. Nothing happens.
3. At 70 s, the sidecar is killed with `SIGKILL`. Its exit code is not zero.
4. The pod becomes `Succeeded`, because only `report` counts. The Job completes.

The Job is correct but took 70 s instead of 40 s. A sidecar that handles `SIGTERM` removes the wait. With the same helper in `spec.containers`, the Job would not have completed at all.

### Example 4: reading the status column

A pod has the init entries `proxy` (sidecar), `prepare` (init) and one app container `web`. This is what `kubectl get pod` would show, derived from the server's printing code:

| State | READY | STATUS |
|---|---|---|
| The proxy's startup probe has not succeeded yet | `0/2` | `Init:0/2` |
| The proxy is started and ready, `prepare` is running | `1/2` | `Init:1/2` |
| `prepare` has failed and waits for its next attempt | `1/2` | `Init:CrashLoopBackOff` |
| Everything is up | `2/2` | `Running` |
| `web` is healthy, but the proxy keeps crashing | `1/2` | `Init:CrashLoopBackOff` |

READY counts app containers and sidecars, but not regular init containers. The last row is the trap: `Init:` does not always mean that the pod is still initializing. The phase is `Running`, and the application is up. Look at the condition `Initialized` to tell the cases apart.

## Good practice

- **Use native sidecars for helpers that run beside the application.** Documented: they start first, stop last and do not block Jobs.
- **Make init containers idempotent.** Documented. To test it, run the step twice against the same volume.
- **Give a sidecar a startup probe if the application depends on it.** Documented: without one, a running process is enough for the next step.
- **Do not put schema migrations in an init container of a scaled workload.** Rule of thumb: ten new replicas start ten migrations, and each later pod start repeats the step. Use a Job, or a tool that takes a lock. To test it, scale from 1 to 5 and count the runs.
- **Set requests and limits on every init container and sidecar, or use pod-level resources.** Rule of thumb: one missing limit changes the QoS class and the pod's total limit. To test it, compare `status.qosClass` before and after you add the helper.
- **Size the grace period for the whole chain.** Rule of thumb: longest `preStop` plus drain time plus all sidecars in sequence. To test it, delete a pod under load and check that no container was killed.
- **Handle `SIGTERM` in sidecars too.** Rule of thumb: otherwise every pod shutdown and every Job waits for the full grace period.
- **Order init entries deliberately.** Rule of thumb: steps that need no helper first, then sidecars, then steps that depend on them. To test it, calculate the effective request for both orders.
- **Name the main container.** Set the annotation `kubectl.kubernetes.io/default-container`, so that `kubectl logs` and `kubectl exec` pick the application. Documented.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `Init:0/2` for a long time | An init container is running and waiting, often for a dependency that does not exist | Read its log with `-c`. Check the name it waits for |
| `Init:Error` or `Init:CrashLoopBackOff` with `Initialized: False` | An init container fails again and again | `kubectl logs --previous -c <init>` |
| `Init:CrashLoopBackOff`, but the application works | A sidecar is crashing | Read the sidecar's log |
| The pod never leaves initialization, and the last init entry is a helper that runs well | The helper has no `restartPolicy: Always`, or a webhook removed it | Check the field in the Pod object, not in your manifest |
| The application starts and cannot connect to its proxy | The sidecar has started but is not listening yet | Add a startup probe to the sidecar |
| `may not be set for init containers without restartPolicy=Always` | A probe or hook on a regular init container | Remove it, or make the container a sidecar |
| Pod not ready, application healthy | A sidecar's readiness probe fails | Fix it, or remove it if the pod can serve without that helper |
| A Job's pod keeps running after the work is done | The helper is in `spec.containers` | Move it to `initContainers` with `restartPolicy: Always` |
| Job pods finish about 30 s late | A sidecar ignores `SIGTERM` | Handle the signal |
| Last log lines are missing after a shutdown | The application used up the grace period, or the helper is not a native sidecar | Raise the grace period, shorten the drain, or convert the helper |
| `Insufficient cpu`, although the running containers ask for little | A large init container sets the effective request | Reduce it, or move it before the sidecars |
| A pod lost its `Guaranteed` class | A helper without equal requests and limits was added | Complete its resources, or set pod-level resources |
| Second start fails with "file exists" | The init step is not idempotent | Overwrite, or write to a temporary name and rename |
| `cannot patch resource "pods/ephemeralcontainers"` | Missing permission | Grant `patch` and `update` on the subresource |

## Debugging

### Find the container first

In a multi-container pod, the first question is always *which one*.

```bash
kubectl -n shop describe pod <pod>
kubectl -n shop logs <pod> -c <container>
kubectl -n shop logs <pod> -c <container> --previous
kubectl -n shop logs <pod> --all-containers --prefix
kubectl -n shop get pod <pod> -o jsonpath='{range .status.initContainerStatuses[*]}{.name}{"\t"}{.started}{"\t"}{.ready}{"\t"}{.restartCount}{"\n"}{end}'
```

`describe` lists init containers and sidecars together under `Init Containers`. The statuses of both are in `status.initContainerStatuses`, and ephemeral containers have `status.ephemeralContainerStatuses`. If you leave out `-c`, kubectl chooses a container and says so: `Defaulted container "web" out of: web, proxy (init)`. Sidecars carry the mark `(init)` there as well.

### Follow the start order

```mermaid
flowchart TD
  A{"PodReadyToStartContainers True?"} -- "no" --> A1["Volume, sandbox or network problem"]
  A -- "yes" --> B{"Initialized True?"}
  B -- "no" --> C["Find the first init entry that is not done"]
  C --> D{"Is it a sidecar?"}
  D -- "yes" --> D1["Look at 'started' and its startup probe"]
  D -- "no" --> D2["Read its log and exit code"]
  B -- "yes" --> E{"Are all sidecars ready?"}
  E -- "no" --> E1["Sidecar log and readiness probe"]
  E -- "yes" --> F["Look at the app containers"]
```

The first unfinished entry is the only one that matters. Everything after it is waiting with the reason `PodInitializing`.

When the image has no shell, add an ephemeral container. This works during initialization too.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Feature gate `SidecarContainers` | "Sidecar Containers" and the sidecar tutorial tell you to check that the gate is enabled. The tutorial still calls the feature beta. | The gate no longer exists (`pkg/features/kube_features.go`). Sidecars are always available. | Do not set it. A component refuses an unknown gate with `unrecognized feature gate`. |
| Condition `Initialized` | "Pod Conditions" says that all init containers have completed successfully. | For a sidecar, `started` is enough (`pkg/kubelet/status/generate.go`, `isInitContainerInitialized`). | `Initialized: True` is normal while sidecars run. |
| `Init:N/M` | "Debug Init Containers" says that N of M init containers have completed. | Started sidecars are counted in N, and all init entries in M (`pkg/printers/internalversion/printers.go`). | `Init:1/2` can mean that a sidecar is up and nothing has completed yet. |
| Lost completion records | "Init Containers" first lists a lost completion record as a reason to run init containers again, and then says that this does not apply since v1.20. | If an app container of the current sandbox has started, regular init containers are not repeated (`pkg/kubelet/kuberuntime/kuberuntime_container.go`, `computeInitContainerActions`). | The second statement is the current one. Idempotent init code is still required, for the other reasons above. |

## Checklist

- [ ] Every helper that runs beside the application is an init entry with `restartPolicy: Always`.
- [ ] Sidecars that the application needs at once have a startup probe.
- [ ] Only sidecars that are essential for serving have a readiness probe.
- [ ] Every init container can run twice without harm.
- [ ] Work that must happen once per release is in a Job.
- [ ] I have calculated the effective request, and I know which phase sets it.
- [ ] The QoS class is still the one I want after injection.
- [ ] The grace period covers the application and all sidecars in sequence.
- [ ] Permission for `pods/ephemeralcontainers` is granted on purpose, and admission policies cover it.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **See the order.** Goal: tell "started" from "ready". Build a pod with a sidecar, a regular init container and an app container. Compare three versions: no probe, a slow startup probe, and a failing readiness probe on the sidecar. Observe when the app container starts in each, and what READY and STATUS show.
2. **Convert a Job.** Goal: feel the difference between the two kinds of helper. Run a short Job with an endless helper as an app container, then as a native sidecar. Observe when each Job completes, and find out what decides the delay in the second case.
3. **Predict, then check.** Goal: master the effective request. Choose requests for two init containers, two sidecars and one app container. Calculate the result for CPU and memory, then change the order and calculate again. Compare with what the node reports as reserved.
4. **Use up the grace period.** Goal: see the order given up. Make the app container ignore its stop signal, and let two sidecars log when they receive theirs. Observe the times for a normal and for a hanging application.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Init Containers: `/docs/concepts/workloads/pods/init-containers/`
- Sidecar Containers: `/docs/concepts/workloads/pods/sidecar-containers/`
- Ephemeral Containers: `/docs/concepts/workloads/pods/ephemeral-containers/`
- Dynamic Containers: `/docs/concepts/workloads/pods/dynamic-containers/`
- Pod Lifecycle: `/docs/concepts/workloads/pods/pod-lifecycle/`
- Termination of Pods: `/docs/concepts/workloads/pods/pod-termination/`
- Pod Conditions: `/docs/concepts/workloads/pods/pod-condition/`
- Pod Quality of Service Classes: `/docs/concepts/workloads/pods/pod-qos/`
- Effective Pod requests and limits: `/docs/concepts/resource-management/effective-pod-requests-limits/`
- Resource Management for Pods and Containers: `/docs/concepts/configuration/manage-resources-containers/`
- Assign Pod-level CPU and memory resources: `/docs/tasks/configure-pod-container/assign-pod-level-resources/`
- Resize CPU and Memory Resources assigned to Containers: `/docs/tasks/configure-pod-container/resize-container-resources/`
- Resize CPU and Memory Resources assigned to Pods: `/docs/tasks/configure-pod-container/resize-pod-resources/`
- Share Process Namespace between Containers in a Pod: `/docs/tasks/configure-pod-container/share-process-namespace/`
- What Happens After A Node Restart: `/docs/reference/node/what-happens-on-restart/`
- Debug Init Containers: `/docs/tasks/debug/debug-application/debug-init-containers/`
- Debug Running Pods: `/docs/tasks/debug/debug-application/debug-running-pod/`
- Adopting Sidecar Containers: `/docs/tutorials/configuration/pod-sidecar-containers/`
- Well-Known Labels, Annotations and Taints: `/docs/reference/labels-annotations-taints/`

Kubernetes blog, for history and pattern names:

- Brendan Burns, "The Distributed System ToolKit: Patterns for Composite Containers", 2015-06-29
- Agata Skorupka, "Kubernetes Multicontainer Pods: An Overview", 2025-04-22, and "Start Sidecar First: How To Avoid Snags", 2025-06-03

Kubernetes Enhancement Proposals:

- KEP-753 Sidecar Containers, KEP-4438 Restarting sidecar containers during Pod termination, KEP-277 Ephemeral Containers, KEP-2837 Pod Level Resource Specifications, KEP-5307 Container Restart Policy, KEP-5532 Restart All Containers on Container Exits, KEP-5972 Dynamic Containers

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `pkg/kubelet/kuberuntime/kuberuntime_manager.go`, `kuberuntime_container.go` and `kuberuntime_termination_order.go` (start, restart and stop order)
- `pkg/kubelet/kubelet_pods.go` (`getPhase`), `pkg/kubelet/status/generate.go` (conditions)
- `pkg/kubelet/qos/policy.go` (`oom_score_adj`), `pkg/apis/core/v1/helper/qos/qos.go` (QoS class), `pkg/kubelet/util/util.go` (`GetLimits`)
- `staging/src/k8s.io/component-helpers/resource/helpers.go` (effective requests and limits), `pkg/api/pod/util.go` (pod-level defaults)
- `pkg/apis/core/validation/validation.go`, `staging/src/k8s.io/api/core/v1/types.go`
- `pkg/printers/internalversion/printers.go` (status column), `staging/src/k8s.io/endpointslice/utils.go` (`FindPort`), `staging/src/k8s.io/kubectl/pkg/cmd/util/podcmd/podcmd.go`
- `pkg/features/kube_features.go` and `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)

## Self-check questions

1. Two init entries: a sidecar without probes, then a regular init container that needs the sidecar's port. What can go wrong, and what fixes it?
2. Why are sidecars in the list `initContainers` and not in a list of their own?
3. The application crashes in a running pod. Which init containers run again?
4. A pod has an init container that requests 1 CPU, no sidecars, and two app containers with 300m each. What does it reserve during initialization, and what an hour later?
5. A `preStop` hook on a proxy sidecar sleeps for 10 s, to keep the proxy alive until the application has drained. Does it work?
6. A Job's main container succeeds, and its native sidecar is killed with a non-zero exit code. What is the Job's result?
7. `kubectl get pod` shows `Init:CrashLoopBackOff`, but users say that the application works. Explain.
8. Pod-level memory limit 1 GiB, three containers without limits. How much memory can one container use, and what is the risk?

> [!success]- Answers
> 1. The kubelet starts the init container as soon as the sidecar's process runs, possibly before it listens. The init container then fails or has to retry. A startup probe on the sidecar makes the kubelet wait.
> 2. Because their start order relative to the init steps matters, and one ordered list can express it.
> 3. None. Only the application container restarts. Init containers run again in a new pod, after the sandbox is recreated, or after a `RestartAllContainers` action.
> 4. 1 CPU both times. The effective request is the higher of 1 CPU and 600m, and the reservation does not shrink after initialization.
> 5. No. The hook runs at the start of the shutdown, at the same time as the application's own shutdown. It is also unnecessary, because a native sidecar receives its stop signal only after all app containers have exited.
> 6. The Job succeeds. Exit codes of sidecars do not affect the pod's phase.
> 7. A sidecar is crashing. The status column shows its waiting reason with the prefix `Init:`, although the pod is initialized and its phase is `Running`.
> 8. Up to 1 GiB, if the others use almost nothing. All three share this limit, so a leak in one can cause the kernel to kill a process in any of them.

**Next:** [[04 - ReplicaSets and Deployments]]
