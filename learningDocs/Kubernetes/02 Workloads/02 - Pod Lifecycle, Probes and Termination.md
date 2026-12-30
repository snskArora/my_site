#kubernetes #workloads

# Pod Lifecycle, Probes and Termination

> [!abstract] What you will learn
> - The difference between a pod's phase, its conditions, its containers' states and the STATUS column of `kubectl get pods`.
> - When a container is restarted, how long the wait is each time, and what `CrashLoopBackOff` really means.
> - How to set a restart policy for one container, and restart rules based on exit codes.
> - What startup, liveness and readiness probes each do on failure, their defaults, and how to calculate their timing.
> - What happens, second by second, when a pod is deleted, and why requests can fail even when the application shuts down cleanly.
> - How `postStart`, `preStop` and stop signals fit into that sequence.
> - How image pulls are decided and retried.
> - How to read exit codes, termination messages and status reasons.

## Summary

A pod is created once, assigned to one node, and stays there until it ends. It is never moved. On that node, the kubelet (the node agent) starts the pod's containers, watches them, restarts them when the policy says so, and finally stops them. This file follows that life from start to end. What a pod is, and its fields, are in [[01 - Pods]].

Four ideas carry most of the weight:

1. **Restarting a container is not replacing a pod.** The kubelet restarts containers inside the same pod, on the same node, with the same IP address. Replacing a pod is the job of a controller, such as a ReplicaSet ([[04 - ReplicaSets and Deployments]]).
2. **The three probes answer three different questions.** Startup: has it finished starting? Liveness: should it be restarted? Readiness: should it receive traffic? Mixing up the last two is the most expensive mistake in this file.
3. **Repeated restarts are slowed down on purpose.** The wait is 0, 10, 20, 40, 80, 160 and then 300 seconds. `CrashLoopBackOff` is the name of that wait, not the name of a fault.
4. **Deletion is a race.** Stopping the containers and removing the pod from traffic begin at the same time, in different components. Nothing makes one wait for the other. A short pause before shutdown is how you make the order safe.

This file describes Kubernetes v1.38.0. Statements about the container runtime were checked against containerd v2.4.4.

## Four views of the same pod

People say "the status of the pod" and mean four different things.

| View | Where | What it tells you |
|---|---|---|
| Phase | `status.phase` | One word for the whole pod. Deliberately coarse. |
| Conditions | `status.conditions` | Several independent yes/no statements, each with a reason. |
| Container state | `status.containerStatuses[].state` and `lastState` | What each container does now, and how its previous run ended. |
| STATUS column | `kubectl get pods` | A display text built from the other three. It is not an API field. |

When they seem to disagree, trust the container states. They hold the detail from which the rest is derived.

## Phases

| Phase | Meaning |
|---|---|
| `Pending` | The cluster accepted the pod, but one or more containers have not been set up and started. This covers waiting for a node and pulling images. |
| `Running` | The pod is bound to a node and all containers have been created. At least one is running, starting or restarting. |
| `Succeeded` | All containers ended successfully and will not be restarted. |
| `Failed` | All containers have ended, at least one of them in failure, and it will not be restarted. |
| `Unknown` | The state could not be obtained, typically because the node cannot be reached. See the note below. |

`Succeeded` and `Failed` are *terminal*: a pod never leaves them.

```mermaid
stateDiagram-v2
  [*] --> Pending
  Pending --> Running: all containers created, one or more active
  Pending --> Failed: init container failed for good, or rejected by the node
  Running --> Succeeded: all ended with code 0, no restart
  Running --> Failed: all ended, one or more in failure, no restart
  Succeeded --> [*]
  Failed --> [*]
```

Three consequences are easy to miss:

- **A crash-looping pod is normally `Running`.** The container is "in the process of restarting", so the phase does not change. Do not build alerts on the phase alone.
- **With `restartPolicy: Always`, a pod does not finish by itself.** Its containers are always restarted. That is why run-to-completion work uses a Job with `OnFailure` or `Never` ([[07 - Jobs and CronJobs]]).
- **The documentation warns that nothing should be assumed about a pod with a given phase** beyond the meanings listed. Use conditions for decisions.

> [!info] `Unknown` is mostly history
> The documentation still lists `Unknown`. The API type in v1.38.0 marks it as deprecated and says that it has not been set since 2015. For a lost node, expect a pod that still says `Running` with its `Ready` condition set to `False`. [[05 - Node Lifecycle, Heartbeats and Failure Handling]] covers that case.

## Conditions

A condition is a named statement with the value `True`, `False` or `Unknown`, plus a `reason`, a `message` and the time of the last change. During a normal start they become `True` roughly in this order:

| Condition | `True` means | If it stays `False`, look at |
|---|---|---|
| `PodScheduled` | A node has been assigned. | The scheduler's message ([[01 - The Scheduler - Queue, Cycle and Framework]]) |
| `PodReadyToStartContainers` | The sandbox exists and its network is configured. Volumes were mounted before that. Stable since v1.37. | Volumes, the network plugin, the runtime |
| `Initialized` | All init containers have finished successfully. Without init containers it is `True` even before the sandbox exists. | The init containers ([[03 - Init Containers, Sidecars and Multi-Container Patterns]]) |
| `ContainersReady` | All containers are ready. | Readiness probes, crashes |
| `Ready` | `ContainersReady` is `True`, and so is every readiness gate. The pod should receive traffic. | As above, plus the gates |

Other conditions appear only when something happens:

| Condition | Set when |
|---|---|
| `DisruptionTarget` | The pod is about to be ended by a disruption: preemption, taint-based deletion, the Eviction API, pod garbage collection, or the kubelet itself ([[10 - Disruptions, Eviction and Graceful Shutdown]]) |
| `PodResizePending`, `PodResizeInProgress` | An in-place change of CPU or memory is waiting or being applied ([[08 - Resource Requests, Limits and Quality of Service]]) |
| `AllContainersRestarting` | A restart rule is restarting the whole pod in place (see below) |

### Readiness gates

Sometimes only something outside the pod knows whether it can take traffic. The usual example is an external load balancer that must first register the pod. A **readiness gate** lets such a component take part in the decision. You name an extra condition in the spec, and the pod is ready only when that condition is `True` as well.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: gated
spec:
  readinessGates:
    - conditionType: "example.com/load-balancer-registered"
  containers:
    - name: web
      image: registry.example.com/web:1.4.2
```

- Some controller has to set the condition, with a PATCH on the pod's `status` subresource. The kubelet only reads it.
- A missing condition counts as `False`. If the controller is not installed or is broken, the pod never becomes ready.
- While a gate is open, `ContainersReady` is `True`, and `Ready` is `False` with the reason `ReadinessGatesNotReady`.
- `kubectl get pods -o wide` has a READINESS GATES column, for example `0/1`.

## Container states

Each container is in one of three states.

| State | Meaning | Useful fields |
|---|---|---|
| `Waiting` | Not running yet, or waiting to be started again. | `reason`, `message` |
| `Running` | The process is running. A `postStart` hook, if any, has finished. | `startedAt` |
| `Terminated` | It ran and ended, or it failed to start. | `exitCode`, `reason`, `message`, `startedAt`, `finishedAt` |

Next to `state` there is `lastState`. It describes the *previous* run of the container. In a crash loop, `state` is `Waiting` most of the time and says nothing about the cause. The exit code you need is in `lastState.terminated`.

Two more fields matter:

- **`started`** becomes `true` when the startup probe has succeeded, or at once if there is none. Liveness and readiness probes wait for it.
- **`ready`** is the result of the readiness probe. Without a readiness probe, a container is ready as soon as it has started.

## Restarts

### Who restarts what

The pod's `restartPolicy` decides what the kubelet does when a container ends.

| Exit code | `Always` (default) | `OnFailure` | `Never` |
|---|---|---|---|
| 0 | Restart | No restart | No restart |
| Not 0 | Restart | Restart | No restart |

Deployments allow only `Always`. Jobs allow only `OnFailure` and `Never`. Sidecar containers always use `Always` for themselves, whatever the pod says.

A restart creates a **new container from the image**. Files written to the container's own filesystem are gone. Volumes, including `emptyDir`, survive, and so does the pod's IP address.

### Backoff and CrashLoopBackOff

If a process fails at once and is restarted at once, forever, it wastes the node's CPU and floods the API with updates. So the kubelet waits longer after each failure:

| Value | Default |
|---|---|
| First restart | Immediately |
| Wait before the next restarts | 10 s, 20 s, 40 s, 80 s, 160 s |
| Maximum wait | 300 s (5 minutes) |
| Reset | After the container has run for 10 minutes without a problem |

While the kubelet waits, the container is `Waiting` with the reason `CrashLoopBackOff`. The state's message names the wait, for example `back-off 40s restarting failed container=web pod=...`.

Some details from the source code that explain odd observations:

- The wait is counted from the moment the container *ended*. The kubelet then adds some random delay, so treat the values as minimums.
- The counter belongs to the pod's UID and the container's name, image and resources. A new image, changed resources or a new pod starts again from zero. This is why deleting a crash-looping pod gives an immediate retry.
- **A successful exit counts too.** With `restartPolicy: Always`, a program that prints one line and exits with code 0 also ends in `CrashLoopBackOff`.
- A container that always dies after, say, 8 minutes never reaches the reset. It ends up with 8 minutes of work and 5 minutes of waiting in each cycle.

### Changing the backoff

| Setting | Stage in v1.38 | Effect |
|---|---|---|
| Kubelet field `crashLoopBackOff.maxContainerRestartPeriod` (gate `KubeletCrashLoopBackOffMax`) | Beta, on by default | Sets the maximum wait per node, from `1s` to `300s`. If it is below 10 s, the first wait is lowered to the same value. |
| Gate `ReduceDefaultCrashLoopBackOffDecay` | Alpha, off by default | Changes the defaults to start at 1 s and stop at 60 s. The per-node setting takes precedence over it. |

A fragment of a kubelet configuration file:

```yaml
crashLoopBackOff:
  maxContainerRestartPeriod: "60s"
```

A shorter maximum helps when the cause is a dependency that comes back. The price is more load on the node from pods that will never recover.

### A restart policy for one container

One policy for the whole pod is too coarse for some pods. With the gate `ContainerRestartRules` (beta, on by default since v1.35), a container or init container can have its own `restartPolicy`, and rules that look at the exit code.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: trainer
spec:
  restartPolicy: Never
  containers:
    - name: trainer
      image: registry.example.com/trainer:2.0.1
      restartPolicy: Never
      restartPolicyRules:
        - action: Restart
          exitCodes:
            operator: In
            values: [42]
```

How it is evaluated:

1. The rules are read in order, and the first match decides. The operators are `In` and `NotIn`.
2. If no rule matches, the container's own `restartPolicy` applies. It is required when there are rules.
3. If the container has no `restartPolicy`, the pod's policy applies.

Here, exit code 42 means "try again on the same node", and anything else ends the container for good. The same backoff applies. A container can have at most 20 rules.

> [!warning] "Never" is not a guarantee of exactly one run
> The documentation says that state can be lost when the kubelet restarts, when the runtime cleans up old containers, or when the connection to the control plane is interrupted. A container may then run again although you did not expect it. Make the work safe to repeat.

### Restarting all containers in place

The rule action `RestartAllContainers` (gate `RestartAllContainersOnContainerExits`, beta, on by default since v1.36) restarts the entire pod without replacing it. Init containers run again, and even containers that had already finished are restarted. The pod keeps its UID, IP address, sandbox, devices and volumes.

The purpose is to avoid rescheduling where that is expensive, as in machine learning training. The shutdown is abrupt: `terminationGracePeriodSeconds` is not respected, and `preStop` hooks do not run. Every container must be able to start again on top of leftover data in the volumes.

## Probes

A probe is a check that the kubelet runs against a container, again and again. The kubelet runs it from the node. No other component is involved, and no result is shared between pods.

### The three types

| | Startup | Liveness | Readiness |
|---|---|---|---|
| Question | Has it finished starting? | Is it stuck beyond repair? | Can it take requests now? |
| Runs | From the start until it succeeds once | After startup, for the whole life | After startup, for the whole life |
| On failure | Container is killed, then the restart policy applies | Container is killed, then the restart policy applies | Container is marked not ready. **Nothing is restarted.** |
| Result before the first check | Not started | Assumed good | Assumed bad |
| Without this probe | Started at once | Never killed by a probe | Ready at once |
| While the pod terminates | Stops | Stops | Continues |

```mermaid
flowchart TD
  A["Container starts"] --> B{"Startup probe defined?"}
  B -- "yes" --> C{"Succeeds within its budget?"}
  C -- "no" --> K["Kill the container, apply restart policy"]
  C -- "yes" --> D["Liveness and readiness probes begin"]
  B -- "no" --> D
  D --> L{"Liveness: failureThreshold failures in a row?"}
  L -- "yes" --> K
  L -- "no" --> L
  D --> R{"Readiness result?"}
  R -- "success" --> T["ready: true, may receive traffic"]
  R -- "failure" --> U["ready: false, no new traffic"]
  T --> R
  U --> R
```

Liveness and readiness do not wait for each other. A container can be killed by its liveness probe before it was ever ready.

If readiness fails for one container, the whole pod is not ready. The EndpointSlice controller then publishes the pod's address with the condition `ready: false`, and Services stop choosing it ([[04 - Services and EndpointSlices]]). Existing connections are not closed by the probe.

### Which one do you need?

**Readiness**: for almost everything that receives traffic. It also protects rollouts. A new version that never becomes ready does not replace the old one ([[04 - ReplicaSets and Deployments]]).

**Liveness**: only for a process that can get stuck *without exiting*, such as a deadlock. The documentation is clear that you do not necessarily need one if the process crashes by itself when something is wrong, because the restart policy already covers that.

**Startup**: when the application may need longer to start than the liveness probe would allow. It gives a long budget at the start and lets the liveness probe stay quick afterwards. Before it existed, people used a large `initialDelaySeconds`, which delays failure detection even when the start was fast.

> [!danger] A liveness probe must not check dependencies
> Suppose the liveness endpoint queries the database. The database has a short outage. All replicas fail their liveness probes at about the same time, and all are restarted. The restart does not repair the database. It throws away caches and open requests, and it adds a wave of new connections at the worst moment. The documentation warns about such cascading failures. Check dependencies in the readiness probe, if anywhere. The liveness probe should ask only: can this process still make progress?

Checking a shared dependency in readiness has its own cost: all replicas become not ready together, and clients get a connection error in place of a meaningful answer. The documentation describes this pattern for a *strict* dependency, without which the pod could only return errors. If the application can still do something useful, stay ready and degrade. [[11 - Designing Applications for Kubernetes]] discusses what health endpoints should mean.

### Four ways to check

Each probe uses exactly one mechanism.

| Mechanism | Success | Notes |
|---|---|---|
| `httpGet` | Status code from 200 to 399 | Sent to the pod IP. With `scheme: HTTPS` the certificate is not verified. |
| `tcpSocket` | The port accepts a connection | Proves only that something listens. Success even if the connection closes at once. |
| `grpc` | The gRPC health service answers `SERVING` | Needs the standard gRPC health protocol. The port must be a number, not a name. |
| `exec` | The command exits with 0 | Runs inside the container and starts new processes on every check. This is costly on nodes with many pods. |

Practical details, all documented:

- **Listen on the pod IP.** A server bound only to `127.0.0.1` fails HTTP, TCP and gRPC probes.
- **Virtual hosts.** Set the `Host` header in `httpHeaders`. Do not use the `host` field, which changes the address that is contacted.
- **Redirects.** The kubelet follows a redirect only to the same host name. A redirect to another host counts as **success**, with a `ProbeWarning` event. A health path that redirects to an external login page therefore looks healthy while the application is not.
- **Small answers.** The kubelet stops reading after 10 KiB and closes the connection. The probe still succeeds, but your application may log "broken pipe" errors.
- **HTTP/2 without TLS (h2c).** Set `protocol: HTTP2` on `httpGet`. Gate `H2CContainerProbe`, beta, on by default since v1.38. It needs `scheme: HTTP` and an empty `host`.
- **gRPC over TLS.** Set `mode: TLS`. Gate `GRPCContainerProbeTLS`, beta, on by default since v1.38. The certificate is not verified.

For the last two, a kubelet older than v1.38 ignores the field by default and probes the old way, which then fails. Upgrade all nodes before using them.

> [!warning] Redirect loops: the documentation and the code disagree
> The documentation says that a probe with 11 or more redirects counts as successful. In v1.38.0 a redirect loop on the same host is a **failure**, so a liveness probe on such a path restarts the container. Point probes at a path that never redirects.

### Fields and defaults

| Field | Default | Minimum | Meaning |
|---|---|---|---|
| `initialDelaySeconds` | 0 | 0 | Wait after the container started. With a startup probe, the delay of the other two begins only after it has succeeded (the code differs, see the table under Debugging). |
| `periodSeconds` | 10 | 1 | Time between checks |
| `timeoutSeconds` | 1 | 1 | How long one check may take |
| `failureThreshold` | 3 | 1 | Failures in a row before the probe counts as failed |
| `successThreshold` | 1 | 1 | Successes in a row to recover. Must be 1 for liveness and startup. |
| `terminationGracePeriodSeconds` | The pod's value | 1 | Grace period when this probe kills the container. Not allowed on readiness probes. |

Points that surprise people:

- **The default timeout is 1 second.** A garbage collection pause or a CPU-throttled container can exceed it. Repeated timeouts under load then turn a slow service into a restarting one.
- While a container is not ready, the readiness probe may run more often than `periodSeconds`, so that the pod becomes ready sooner.
- When a liveness probe fails, the container is stopped with the normal grace period. A hung process usually ignores the stop signal, so the restart can take another 30 seconds. Set the probe-level `terminationGracePeriodSeconds` to a small value to shorten this without affecting normal shutdowns.

### Timing formulas

These are my derivations from the definitions above. *P* is the period, *F* the failure threshold, *T* the timeout. They assume that every failing check runs into its timeout, with *T* not larger than *P*.

| Quantity | Formula | With defaults |
|---|---|---|
| Startup budget (as documented) | *F* x *P* | 30 s |
| Time to detect a hang, best case | (*F* - 1) x *P* + *T* | 21 s |
| Time to detect a hang, worst case | *F* x *P* + *T* | 31 s |
| Time until a hung container is stopped | Detection + grace period | Up to 61 s |

### A complete example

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
      terminationGracePeriodSeconds: 45
      containers:
        - name: web
          image: registry.example.com/web:1.4.2
          ports:
            - name: http
              containerPort: 8080
          startupProbe:
            httpGet:
              path: /live
              port: http
            periodSeconds: 5
            failureThreshold: 24
          livenessProbe:
            httpGet:
              path: /live
              port: http
            periodSeconds: 10
            timeoutSeconds: 3
            failureThreshold: 3
            terminationGracePeriodSeconds: 5
          readinessProbe:
            httpGet:
              path: /ready
              port: http
            periodSeconds: 5
            timeoutSeconds: 2
            failureThreshold: 2
          lifecycle:
            preStop:
              sleep:
                seconds: 10
```

The start may take up to 24 x 5 = 120 seconds. After that, a hang is detected within 33 seconds, and the hung container gets 5 seconds to stop. The numbers are an illustration, not a recommendation.

## Lifecycle hooks

A hook runs an action at a fixed point in a container's life.

| | `postStart` | `preStop` |
|---|---|---|
| Runs | Right after the container is created, at the same time as the main process. No order is guaranteed. | Before the stop signal is sent |
| Blocks | The container may not be shown as `Running` until the hook ends | The stop signal waits for the hook, within the grace period |
| On failure | The container is killed, then the restart policy applies. Event `FailedPostStartHook`. | Event `FailedPreStopHook`. Shutdown continues. |
| Not run when | - | The container exits or crashes by itself, or the grace period is 0 |

The possible actions are:

- **`exec`**: runs a command in the container. The image must contain that command.
- **`httpGet`**: sends a request from the kubelet. In the source, only a failed connection counts as an error. The status code is not checked, so an answer of 500 does not make the hook fail.
- **`sleep`**: waits for a number of seconds. Stable since v1.34. The kubelet does the waiting, so the image needs no `sleep` program or shell. The value must not be larger than `terminationGracePeriodSeconds`, or the API server rejects the pod.
- `tcpSocket` is deprecated. It passes validation and fails at run time.

Hooks are delivered *at least once*: in rare cases, such as a kubelet restart, a hook can run twice. Their output is not in the pod's log, and in v1.38.0 the event does not contain it either. If a hook must be debuggable, let it write somewhere that you can read.

Use `postStart` with care. It runs in parallel with your application, so it cannot prepare anything that the application needs at its start. An init container can ([[03 - Init Containers, Sidecars and Multi-Container Patterns]]).

## Termination

### The sequence

You delete a pod, or a controller does. The defaults apply.

```mermaid
sequenceDiagram
  participant U as Client
  participant A as API server
  participant K as kubelet
  participant C as Container
  participant E as EndpointSlice controller
  participant P as kube-proxy (every node)
  U->>A: "DELETE pod"
  A->>A: "set deletionTimestamp and grace period"
  par "On the node"
    A-->>K: "watch: pod is terminating"
    K->>C: "run preStop hook"
    K->>C: "stop signal (SIGTERM)"
    C-->>K: "exits, or SIGKILL at the end of the grace period"
  and "In the network"
    A-->>E: "watch: pod is terminating"
    E->>A: "endpoint ready: false, terminating: true"
    A-->>P: "watch: EndpointSlice changed"
    P->>P: "stop sending new connections"
  end
  K->>A: "final status, then DELETE with grace period 0"
  A->>A: "remove the object"
```

1. **The API server marks the pod.** It sets `metadata.deletionTimestamp` (now plus the grace period) and `metadata.deletionGracePeriodSeconds`. The object still exists. `kubectl` shows `Terminating`. A pod without a node, or one that is already `Succeeded` or `Failed`, gets a grace period of 0.
2. **Controllers react.** A ReplicaSet no longer counts the pod and creates a replacement at once.
3. **The kubelet runs `preStop`** in each container that has one. The grace period is already running.
4. **The runtime sends the stop signal** to process 1 of each container. The order between containers is arbitrary. Sidecar containers are the exception: they are stopped after the main containers, in reverse order.
5. **At the end of the grace period the runtime sends `SIGKILL`** to whatever is left.
6. **The kubelet reports the final phase**, `Succeeded` or `Failed` depending on the exit codes, and then removes the object from the API.

The grace period is a maximum, not a delay. If all containers exit after one second, the pod does not wait for the rest.

### One budget for everything

`terminationGracePeriodSeconds` (default 30) covers the `preStop` hook **and** the application's shutdown. The clock starts before the hook.

If the hook uses up the whole period, the kubelet gives a one-off extension of 2 seconds. The application then has 2 seconds from the stop signal to the kill. A long hook with an unchanged grace period therefore means an abrupt end.

### The race between traffic and shutdown

Look again at the two parallel branches in the diagram. The node branch is short: the kubelet sees the change and stops the container. The network branch is longer: a controller updates the EndpointSlice, then every node, and any external load balancer, has to notice. During the gap, new connections still arrive at a process that may have closed its port. The clients see "connection refused".

A readiness probe does not solve this. The endpoint becomes not ready because of the deletion itself, not because of the probe. The problem is the travel time of that news.

What works is to keep serving for a moment after the deletion starts:

```yaml
lifecycle:
  preStop:
    sleep:
      seconds: 10
```

During these seconds the application has not received a signal and works normally, while the network catches up. After that, `SIGTERM` arrives, and the application finishes its open requests and exits. The alternative is to do the same in the application: on `SIGTERM`, keep accepting connections for a few seconds and then drain.

**Rule of thumb:** 5 to 15 seconds for traffic inside the cluster, and longer behind an external load balancer that has its own health checks and deregistration delay. To test it, send a steady stream of requests during a rolling restart and count the errors. Increase the value until there are none. The whole path, with load balancers and disruption budgets, is in [[10 - Disruptions, Eviction and Graceful Shutdown]].

Then choose the grace period: `terminationGracePeriodSeconds` >= `preStop` time + longest request to be drained + a reserve.

### Stop signals

The default signal is `SIGTERM`. It can be changed in two places, and the first one found wins:

1. `lifecycle.stopSignal` in the container spec. Gate `ContainerStopSignals`, beta, on by default since v1.38. It requires `spec.os.name`. On Windows only `SIGTERM` and `SIGKILL` are valid.
2. `STOPSIGNAL` in the image.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: proxy
spec:
  os:
    name: linux
  containers:
    - name: proxy
      image: registry.example.com/proxy:3.2.0
      lifecycle:
        stopSignal: SIGQUIT
```

This is for software in which another signal means "finish politely".

Two mistakes make the signal useless. Both are explained in [[02 - Containers from First Principles]]:

- **The process ignores it.** Process 1 in a container is protected from signals that it has no handler for. A program without a `SIGTERM` handler keeps running until `SIGKILL`.
- **A shell receives it.** If the container starts with `sh -c "myapp"`, process 1 may be the shell, which does not forward the signal. Use the list form of `command`, or `exec myapp` in the script.

The sign of both is a pod that always needs the full grace period to disappear, with exit code 137.

### Shortening the grace period and forcing

- `kubectl delete pod web-0 --grace-period=5` overrides the pod's value. If a pod is already terminating, the period can only be shortened.
- `--now` means a grace period of 1 second.
- `--grace-period=0 --force` removes the object from the API **at once**, without waiting for the node.

> [!danger] A forced deletion does not prove that the containers stopped
> The API server forgets the pod immediately. If the node is unreachable, the processes may continue to run, and the documentation says that this can last indefinitely. For a StatefulSet, a second pod with the same identity can then start while the first one is still writing. Read [[05 - StatefulSets]] before you do this.

### Finished pods

Pods that reached `Succeeded` or `Failed` and were not deleted stay in the API, so that you can read their status and logs. The pod garbage collector removes old ones when there are more than `--terminated-pod-gc-threshold` of them (default 12500). It also removes pods whose node no longer exists. See [[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]].

### When the kubelet restarts

Restarting the kubelet does not stop the containers. Since v1.35, containers that were ready also stay ready. The old behaviour, resetting them to not ready, is available only through the deprecated gate `ChangeContainerStatusOnKubeletRestart`, which is off by default. If a kubelet or runtime restart happens while a pod is terminating, the termination starts again with the full grace period.

## Image pulls

Before a container can start, its image has to be on the node. The `imagePullPolicy` decides what the kubelet does *each time it starts the container*, including restarts.

| Policy | Behaviour |
|---|---|
| `IfNotPresent` | Pull only if the image is not on the node |
| `Always` | Ask the registry every time for the digest behind the tag. Layers that are already present are not downloaded again. |
| `Never` | Never pull. Fails if the image is missing. |

If you leave it out, the API server sets it when the object is created: `Always` for the tag `latest` or no tag, otherwise `IfNotPresent`. It is not changed when you edit the tag later.

Two consequences:

- With `Always`, a registry outage also stops *restarts* of containers whose image is already on the node.
- With `IfNotPresent` and a tag that is overwritten in the registry, different nodes can run different code under the same name. Use unique tags or digests ([[09 - Image and Supply Chain Security]]).

An image on the node is not automatically available to every pod. With `KubeletEnsureSecretPulledImages` (beta, on by default since v1.35), a pod must show credentials that were already used successfully for that image. Otherwise the kubelet pulls again to verify them. By default, images that were placed on the node outside the kubelet are exempt.

### Failed pulls

A failed pull is retried with its own backoff, separate from the one for crashes. The wait starts at 10 seconds, doubles, and stops at 300 seconds. The status alternates between two reasons:

- `ErrImagePull`: an attempt has just failed.
- `ImagePullBackOff`: the kubelet is waiting before the next attempt.

They are the same problem at two moments. The cause is in the message of the `Failed` event and in `state.waiting.message`. Other reasons are `InvalidImageName` (the name cannot be parsed), `ErrImageNeverPull` (policy `Never` and no image) and `ImageInspectError`.

By default a node pulls one image at a time (`serializeImagePulls: true`). One very large image delays all other pods that start on that node. [[02 - Kubelet Pod Startup and Shutdown - From Spec to Processes]] covers the settings.

## Exit codes and reasons

### Exit codes

A code above 128 usually means that a signal ended the process: the code is 128 plus the signal number.

| Code | Usual meaning | First thing to check |
|---|---|---|
| 0 | Success | If it keeps restarting: should this be a Job? |
| 1, 2 and other small numbers | The application's own error | Its logs |
| 126 | Shell convention: command found but not executable | File permissions, wrong architecture |
| 127 | Shell convention: command not found | `command`, `args`, the image's `PATH` |
| 128 | containerd could not start the container (reason `StartError`) | The state's `message` |
| 137 | 128 + 9, `SIGKILL` | `OOMKilled`? Grace period exceeded? |
| 139 | 128 + 11, `SIGSEGV`, an invalid memory access | A crash in native code |
| 143 | 128 + 15, `SIGTERM` | Normal for a process that ends on `SIGTERM` without its own handling |
| 255 | containerd uses it when the real code is unknown (reason `Unknown`). Applications also use it. | Did the node or the runtime restart? |

An application can return any of these numbers itself, so treat them as evidence, not proof.

**137 has several causes.** Compare them like this:

| Evidence | Cause |
|---|---|
| Reason `OOMKilled` | The kernel killed it for exceeding the memory limit, or because the node ran out of memory ([[08 - Resource Requests, Limits and Quality of Service]]) |
| Event `Killing` with "failed liveness probe" | The probe killed it, and it did not stop in time |
| The pod was deleted, and the run ended one grace period later | It ignored `SIGTERM` or drained too slowly |
| Reason `ContainerStatusUnknown` | The kubelet could not find the container any more. It fills in 137 itself. |

A missing `OOMKilled` does not rule out a memory kill. Comments in the containerd source say that the detection can be lost in a race when the cgroup disappears first.

### Termination messages

A container can leave a short explanation when it ends. It writes text to the file `/dev/termination-log`, and the kubelet copies it to `state.terminated.message`. `kubectl describe pod` shows it.

| Field | Default | Notes |
|---|---|---|
| `terminationMessagePath` | `/dev/termination-log` | Cannot be changed after the pod is created |
| `terminationMessagePolicy` | `File` | `FallbackToLogsOnError` uses the end of the log if the file is empty and the container failed |

One message can have at most 4096 bytes, and the log fallback uses at most 2048 bytes or 80 lines. All containers of a pod share 12 KiB. `FallbackToLogsOnError` is a cheap improvement: the last lines before the crash stay in the pod's status.

> [!warning] Status is easier to read than logs
> A termination message is visible to everyone who may read the pod, and monitoring tools often copy it. If your application prints secrets when it crashes, do not use the log fallback.

### What the STATUS column shows

| STATUS | Source | Meaning |
|---|---|---|
| `Pending`, `Running` | Phase | As described above. `Running` does not mean ready: look at READY. |
| `SchedulingGated` | Condition `PodScheduled` | The pod waits for its scheduling gates to be removed |
| `ContainerCreating` | Waiting reason | Volumes, sandbox, network or the first image pull are in progress |
| `PodInitializing`, `Init:1/3` | Waiting reason, init containers | Init containers are running. One of three is done. |
| `Init:Error`, `Init:CrashLoopBackOff` | Init container | An init container fails |
| `ErrImagePull`, `ImagePullBackOff` | Waiting reason | The image cannot be pulled |
| `CreateContainerConfigError` | Waiting reason | Often a ConfigMap, Secret or key that does not exist |
| `CreateContainerError`, `RunContainerError` | Waiting reason | The runtime refused to create or start the container |
| `PostStartHookError` | Waiting reason | The `postStart` hook failed |
| `CrashLoopBackOff` | Waiting reason | Waiting before the next restart |
| `Error`, `Completed`, `OOMKilled` | Terminated reason | How the last run ended |
| `NotReady` | Calculated by the printer | Some containers completed, others still run, and the pod is not ready |
| `Terminating` | `deletionTimestamp` is set | Being deleted |
| `Unknown` | `deletionTimestamp` and reason `NodeLost` | Being deleted, but the node does not answer |
| `Evicted` | `status.reason` | The kubelet ended the pod because the node ran short of memory, disk or process IDs. A container's terminated reason takes precedence in the column, so such a pod can show `Error` or `Completed` instead (derived from `pkg/printers/internalversion/printers.go`); `kubectl describe pod` shows the pod's `Reason`. |
| `DeadlineExceeded` | `status.reason` | `activeDeadlineSeconds` has passed |
| `OutOfcpu`, `OutOfmemory` and similar | `status.reason` | The node rejected the pod on arrival, because the resources were no longer free |

A pod with several containers has only one STATUS. `kubectl describe pod` shows each container separately.

## Worked examples

> [!info] These examples are illustrative
> All times are calculated from the documented defaults and the v1.38.0 source code. Nothing here was captured from a cluster. Real values are slightly larger, because of random delays, polling and API latency.

### Example 1: the first eleven minutes of a crash loop

A process runs for 5 seconds and exits with code 1. `restartPolicy` is `Always`.

| Run | Starts at | Ends at | Wait before the next start |
|---|---|---|---|
| 1 | 0 s | 5 s | 0 s |
| 2 | 5 s | 10 s | 10 s |
| 3 | 20 s | 25 s | 20 s |
| 4 | 45 s | 50 s | 40 s |
| 5 | 90 s | 95 s | 80 s |
| 6 | 175 s | 180 s | 160 s |
| 7 | 340 s | 345 s | 300 s |
| 8 | 645 s | 650 s | 300 s |

After about 11 minutes there are 7 restarts. From here on, each cycle takes 305 seconds, which is about 283 restarts per day (86400 / 305). Suppose that the cause was a missing database that comes back at 350 s. The pod still waits until 645 s. That is why people delete the pod: a new one tries at once.

### Example 2: how long does a hang last?

The container has a liveness probe with the defaults: period 10 s, threshold 3, timeout 1 s. The process deadlocks right after a successful check and ignores `SIGTERM`.

| Time | Event |
|---|---|
| 0 s | Last successful check. The hang begins. |
| 10 to 11 s | First failure (timeout) |
| 20 to 21 s | Second failure |
| 30 to 31 s | Third failure. The kubelet decides to kill the container and sends `SIGTERM`. |
| 61 s | The grace period of 30 s ends. `SIGKILL`. |
| 61 s | A new container starts, if this was the first restart |

Half of the outage is the grace period, which a hung process cannot use. With a probe-level `terminationGracePeriodSeconds: 5`, the restart comes at 36 s. Lowering the threshold to 1 would also be faster, but then a single slow answer restarts a healthy container.

### Example 3: a budget for shutdown

Requests take up to 20 seconds. `preStop` sleeps for 10 seconds.

| Time | With grace period 45 s | With grace period 25 s |
|---|---|---|
| 0 s | Pod deleted, `preStop` starts, the app still serves | The same |
| 0 to 10 s | The network stops sending new connections | The same |
| 10 s | `SIGTERM`. The app finishes its open requests. | The same |
| 25 s | Still draining | `SIGKILL`. Requests that began after 5 s and need 20 s are cut off. |
| At most 30 s | The last request ends, the app exits with 0 | - |

Needed: 10 + 20 = 30 seconds. So 45 leaves a reserve of 15, and 25 is too short. The default of 30 has no reserve at all.

Now suppose the hook is a script that hangs. With 45 seconds, the kubelet gives up on it at 45 s, sends `SIGTERM`, and the kill follows 2 seconds later, at 47 s.

### Example 4: a database outage of 60 seconds

Three replicas. The probe period is 10 s and the threshold is 3.

| | Database checked in liveness | Database checked in readiness |
|---|---|---|
| After about 30 s | All three containers are killed and restarted | All three pods are not ready |
| During the outage | They start with empty caches. If the application exits without its database, it crashes repeatedly and enters the backoff. | They keep running with their caches |
| Database returns at 60 s | All connect and warm up at once. A container in the backoff waits longer. | The next successful check makes them ready, within about 10 s |
| Damage | The outage, plus restart, warm-up and any remaining backoff | About as long as the outage |

The probe settings are the same. Only the question behind them is different.

### Example 5: exit codes with restart rules

The `trainer` pod from above has `restartPolicy: Never` and a rule for exit code 42.

| Exit code | Rule matches? | Result | Phase |
|---|---|---|---|
| 42 | Yes, `Restart` | Restarted in the same pod, with backoff | Stays `Running` |
| 1 | No, falls back to `Never` | Not restarted | `Failed` |
| 0 | No, falls back to `Never` | Not restarted | `Succeeded` |

## Good practice

- **Give every container that serves traffic a readiness probe.** Rule of thumb: without one, it counts as ready as soon as it starts. To test it, restart the Deployment under load and look for errors.
- **Add a liveness probe only if you can name the hang that it detects.** Documented in substance: a process that crashes by itself does not necessarily need one.
- **Keep liveness cheap and local.** Documented: use probes that truly indicate an unrecoverable failure. To test it, block a dependency and check that no container restarts.
- **Use a startup probe for slow starts, not a large `initialDelaySeconds`.** Documented. Set `failureThreshold` x `periodSeconds` above the slowest start you have measured.
- **Raise `timeoutSeconds` above 1 for services that can be busy.** Rule of thumb: compare it with the slowest answers of the health endpoint under full load.
- **If liveness and readiness use the same endpoint, give liveness a higher `failureThreshold`.** Documented as a common pattern: the pod loses traffic first and is restarted only later.
- **Handle `SIGTERM`, and combine it with a short `preStop` sleep.** Rule of thumb, tested as described above.
- **Set the grace period from arithmetic, not by habit.** Hook + drain + reserve.
- **Prefer HTTP or gRPC probes to `exec` on busy nodes.** Documented: `exec` starts new processes on every check.
- **Set `terminationMessagePolicy: FallbackToLogsOnError`** if the logs hold no secrets. Rule of thumb: it keeps the cause of a crash next to the exit code.
- **Alert on restarts and on pods that are not ready, not on the phase.** Rule of thumb: a crash loop is usually `Running`.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| `CrashLoopBackOff`, last exit code 1 | The application fails at its start: configuration, missing dependency, bug | Read `kubectl logs --previous` |
| `CrashLoopBackOff`, last exit code 0 | The program finishes, but the policy is `Always` | Use a Job, or keep the process in the foreground |
| Restarts during startup, event "failed liveness probe" | Startup takes longer than the liveness probe allows | Add a startup probe |
| Restarts only under high load | The probe times out, because the process is busy or throttled | Raise `timeoutSeconds`, simplify the endpoint, check the CPU limit |
| All replicas restart at the same time | Liveness depends on something shared | Move that check to readiness, or remove it |
| `Running`, READY `0/1`, no restarts | The readiness probe fails: wrong path or port, or the server listens only on localhost | Read the `Unhealthy` event |
| `ContainersReady` is `True`, `Ready` is `False` | A readiness gate is not satisfied | Check the controller that sets the condition |
| Connection errors during every rollout | The process stops before the network has stopped sending | `preStop` sleep plus clean draining |
| Every deletion takes exactly 30 s, exit code 137 | `SIGTERM` is not handled or does not reach the application | Add a handler, use the list form of `command` |
| Requests are cut off at shutdown | The grace period is shorter than hook plus drain | Raise `terminationGracePeriodSeconds` |
| Pod rejected: "must be non-negative and less than terminationGracePeriodSeconds" | The hook's `sleep` is longer than the grace period | Raise the grace period, or sleep for less |
| `FailedPostStartHook`, container restarts | The hook failed, or it assumed that the application was already running | Use an init container, or let the hook wait and retry |
| `Terminating` for much longer than the grace period | The node is unreachable, a finalizer is set, or a volume cannot be unmounted | Check the node, then `metadata.finalizers` ([[04 - Troubleshooting Workloads]]) |
| `ImagePullBackOff` | Wrong name or tag, missing credentials, registry down or limiting requests | Read the message of the `Failed` event |
| The probe is green, the application is broken | TCP probe on a hung server, or a redirect to another host | Probe a real health endpoint |

## Debugging

Start with these. All of them only read.

```bash
kubectl -n shop get pod -l app=web -o wide
kubectl -n shop describe pod web-7c9d8-abcde
kubectl -n shop logs web-7c9d8-abcde -c web --previous
kubectl -n shop get pod web-7c9d8-abcde -o jsonpath='{range .status.containerStatuses[*]}{.name}{"\t"}{.restartCount}{"\t"}{.lastState.terminated.exitCode}{"\t"}{.lastState.terminated.reason}{"\n"}{end}'
```

The last one prints name, restart count, last exit code and last reason for each container.

```mermaid
flowchart TD
  A{"Restart count rising?"} -- "yes" --> B{"Killing event that names a probe?"}
  B -- "yes" --> C["Probe problem: compare its timing with the app's behaviour"]
  B -- "no" --> D{"Last exit code"}
  D -- "137" --> E["Check for OOMKilled, then the memory limit"]
  D -- "0" --> F["The program finishes: wrong workload type?"]
  D -- "other" --> G["kubectl logs --previous"]
  A -- "no" --> H{"Ready?"}
  H -- "no" --> I["Unhealthy events, then readiness gates"]
  H -- "yes" --> J["Look outside the pod: Service, network, client"]
```

Events that belong to this file:

| Reason | Message (shortened) | Meaning |
|---|---|---|
| `Unhealthy` | `Readiness probe failed: ...` | One check failed. The text says why, for example `HTTP probe failed with statuscode: 503`. |
| `Killing` | `Container web failed liveness probe, will be restarted` | The threshold was reached |
| `Killing` | `Stopping container web` | Normal shutdown |
| `BackOff` | `Back-off restarting failed container web in pod ...` | Waiting before a restart |
| `BackOff` | `Back-off pulling image "..."` | Waiting before a pull |
| `ProbeWarning` | `Readiness probe warning: ...` | Counted as success, but suspicious |
| `FailedPreStopHook` | `PreStopHook failed` | The hook failed. Shutdown went on. |

Hints:

- **An `Unhealthy` event is not yet a failure.** A few of them during startup are normal for a readiness probe.
- **Repeat the probe by hand.** Use the same path and port against the pod IP. `kubectl port-forward` is not equivalent, because it connects from inside the pod and also reaches a server that listens only on localhost.
- **If the container is gone too quickly to look inside**, use `kubectl debug` ([[04 - Troubleshooting Workloads]]).
- **The kubelet exposes the metric `prober_probe_total`**, by probe type and result, at `/metrics/probes`. It shows failures that never reached the threshold ([[02 - Metrics and Monitoring]]).

### Where the docs and the code differ

| Topic | What the docs say (page) | What v1.38.0 does (path) | What it means for you |
|---|---|---|---|
| HTTP probe with many redirects | 11 or more redirects count as success, with a `ProbeWarning` event ("Liveness, Readiness, and Startup Probes") | The client stops after 10 redirects with an error, and the probe is a failure. The unit test for a redirect loop expects this (`pkg/probe/http/http.go`, `http_test.go`). | A liveness probe on such a path restarts the container. Avoid redirects. |
| `initialDelaySeconds` together with a startup probe | The delay of liveness and readiness probes does not begin until the startup probe has succeeded ("Liveness, Readiness, and Startup Probes") | The delay is always counted from the start of the container (`pkg/kubelet/prober/worker.go`, function `doProbe`) | After a long startup the delay is already over, and liveness checks begin at once. Do not rely on an extra pause. |
| Condition for in-place restarts | `PodRestartInPlace` ("Pod Lifecycle") | `AllContainersRestarting` (`staging/src/k8s.io/api/core/v1/types.go`). The project's blog also uses this name. | Watch for the second name. This file uses it, because the documented name never appears in the API. |
| Phase `Unknown` | Typically occurs when the node cannot be reached ("Pod Lifecycle") | Marked as deprecated, not set since 2015 (`staging/src/k8s.io/api/core/v1/types.go`) | Do not wait for this phase in alerts. |
| Not-ready pods and EndpointSlices | The controller removes the pod's IP address from the EndpointSlices ("Liveness, Readiness, and Startup Probes") | The address stays, with `ready: false` (`staging/src/k8s.io/endpointslice/utils.go`). The "EndpointSlices" page agrees with the code. | Read the conditions, not only the list of addresses. |
| The 2 extra seconds | A one-off extension if `preStop` is still running at the end ("Termination of Pods") | 2 seconds are the minimum for every container stop, with or without a hook (`pkg/kubelet/kuberuntime/kuberuntime_container.go`) | Even a grace period of 1 gives the process about 2 seconds. |
| `--grace-period=0` without `--force` | `--force` must be given as well ("Termination of Pods") | No error. kubectl changes the value to 1 (`staging/src/k8s.io/kubectl/pkg/cmd/delete/delete.go`). | The pod is deleted quickly but not forcibly. |
| Text of hook events | The sample `FailedPostStartHook` event contains the command and its error ("Container Lifecycle Hooks") | The event says only `PostStartHook failed`, so that secrets do not leak (`pkg/kubelet/kuberuntime/kuberuntime_container.go`) | Look for the detail in the waiting state's message and in the kubelet log. |
| Stage of `KubeletCrashLoopBackOffMax` | The text calls it alpha ("Pod Lifecycle") | Beta, on by default since v1.35 (`pkg/features/kube_features.go`) | You can use the kubelet field without setting a gate. |

Two documentation pages also disagree with each other. "Pod Lifecycle" says that `kubectl patch` cannot patch a pod's status. "Pod Conditions" says that it can, with `--subresource=status`, and that is the current state.

## Checklist

- [ ] Every container that serves traffic has a readiness probe on a real health endpoint.
- [ ] Each liveness probe detects a hang that I can name, and checks no dependency.
- [ ] Slow starters have a startup probe with a budget above the slowest measured start.
- [ ] I have chosen `timeoutSeconds` on purpose, not left it at 1 by accident.
- [ ] The application handles `SIGTERM`, and the signal reaches it as process 1.
- [ ] A `preStop` sleep, or the same logic in the application, covers the time that endpoint updates need.
- [ ] `terminationGracePeriodSeconds` is larger than hook plus drain.
- [ ] A rolling restart under load produces no client errors.
- [ ] Alerts look at restarts and readiness, not at the phase.
- [ ] I can explain exit codes 0, 1, 137 and 143 for my application.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Measure the backoff.** Goal: see the waits grow. Run a pod whose process exits after a few seconds. Observe the time between restarts, the `Waiting` message, and how the phase differs from the STATUS column. Then repeat it with exit code 0.
2. **Liveness against readiness.** Goal: feel the difference. Run two Deployments with the same failing check, once as liveness and once as readiness. Observe restart counts, READY, the EndpointSlice, and how each recovers when the check passes again.
3. **Lose the race, then win it.** Goal: see the gap between shutdown and endpoint removal. Send constant requests to a Service while you restart its Deployment, first without and then with a `preStop` sleep. Observe the number and type of client errors.
4. **Ignore the signal.** Goal: recognise a process that never receives `SIGTERM`. Run a program that ignores it, and delete the pod with different grace periods. Observe how long the deletion takes, and find the exit code.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Pod Lifecycle: `/docs/concepts/workloads/pods/pod-lifecycle/`
- Pod Conditions: `/docs/concepts/workloads/pods/pod-condition/`
- Liveness, Readiness, and Startup Probes: `/docs/concepts/workloads/pods/probes/`
- Termination of Pods: `/docs/concepts/workloads/pods/pod-termination/`
- Container Lifecycle Hooks: `/docs/concepts/containers/container-lifecycle-hooks/`
- Images: `/docs/concepts/containers/images/`
- Configure Liveness, Readiness and Startup Probes: `/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/`
- Attach Handlers to Container Lifecycle Events: `/docs/tasks/configure-pod-container/attach-handler-lifecycle-event/`
- Determine the Reason for Pod Failure: `/docs/tasks/debug/debug-application/determine-reason-pod-failure/`
- Pods And Endpoints Termination Flow: `/docs/tutorials/services/pods-and-endpoint-termination-flow/`
- EndpointSlices: `/docs/concepts/services-networking/endpoint-slices/`
- What Happens After A Node Restart: `/docs/reference/node/what-happens-on-restart/`
- Feature Gates: `/docs/reference/command-line-tools-reference/feature-gates/`
- Blog post on the `RestartAllContainers` action (2026), in the website repository at `content/en/blog/_posts/2026/restart-all-containers.md`

Kubernetes Enhancement Proposals, the GitHub repository `kubernetes/enhancements`, under `keps/sig-node`:

- KEP-950 Add pod-startup liveness-probe holdoff for slow-starting pods
- KEP-2238 Liveness Probe Grace Period
- KEP-3960 Pod lifecycle sleep action
- KEP-4603 Tune Crashloop Backoff, and KEP-5593 Configure the max CrashLoopBackOff delay
- KEP-4781 Restarting kubelet does not change pod status
- KEP-4939 TLS Credentials in gRPC Probe, and KEP-5999 HTTP/2 cleartext (h2c) container probes
- KEP-4960 Container Stop Signals
- KEP-5307 Container Restart Policy, and KEP-5532 Restart All Containers on Container Exits

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `staging/src/k8s.io/api/core/v1/types.go`, `pkg/apis/core/v1/defaults.go`, `pkg/apis/core/validation/validation.go`
- `pkg/kubelet/kubelet.go` (backoff values), `pkg/kubelet/pod_workers.go` (grace period, requeue), `pkg/kubelet/kubelet_pods.go` (phase and container states), `pkg/kubelet/status/generate.go` (conditions), `pkg/kubelet/status/status_manager.go` (message limit)
- `pkg/kubelet/kuberuntime/kuberuntime_container.go`, `kuberuntime_manager.go` and `helpers.go` (start, stop, hooks, backoff key)
- `pkg/kubelet/prober/worker.go`, `prober.go` and `prober_manager.go`, `pkg/probe/` (probe mechanisms)
- `pkg/kubelet/lifecycle/handlers.go` (hook actions), `pkg/kubelet/images/image_manager.go` and `types.go` (pulls), `pkg/kubelet/events/event.go` (event reasons)
- `pkg/registry/core/pod/strategy.go` and `staging/src/k8s.io/apiserver/pkg/registry/rest/delete.go` (graceful deletion)
- `pkg/printers/internalversion/printers.go` (STATUS column), `staging/src/k8s.io/kubectl/pkg/cmd/delete/delete.go`, `staging/src/k8s.io/endpointslice/utils.go`
- `pkg/controller/podgc/config/v1alpha1/defaults.go` (garbage collection threshold)
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)

Other projects:

- containerd: the GitHub repository `containerd/containerd` at tag v2.4.4, `internal/cri/server/helpers.go`, `container_start.go`, `container_status.go`, `container_stop.go` and `events.go`, and `pkg/sys/reaper/reaper_unix.go` (exit codes, reasons, stop signal)
- Exit codes 126, 127 and 128+n: the `bash` manual page, section "Exit Status"

## Self-check questions

1. A pod is in the phase `Running`, but its only container crashes every few seconds. Why is that not a contradiction?
2. A container has failed five times in a row, each time after a few seconds. How long is the wait before the next start, and how could you get an immediate retry?
3. What does a failing readiness probe do that a failing liveness probe does not, and the other way round?
4. An application needs up to 4 minutes to start. The liveness probe should detect a hang in about 30 seconds. What do you configure?
5. Why can clients see "connection refused" during a rollout, even though the application handles `SIGTERM` perfectly?
6. A pod has `terminationGracePeriodSeconds: 30`, a `preStop` sleep of 20 seconds, and requests of up to 15 seconds. What happens to the longest requests?
7. A container ended with exit code 137. Name three possible causes, and the evidence for each.
8. Why is it risky to force-delete a pod on a node that does not answer?

> [!success]- Answers
> 1. `Running` means that all containers were created and at least one is running, starting or restarting. A container that waits for its next restart counts as restarting.
> 2. 80 seconds: the waits after failures 1 to 5 are 0, 10, 20, 40 and 80 seconds. A new pod, a changed image or changed resources start the counter again. Deleting the pod is the usual way, if a controller replaces it.
> 3. Readiness takes the pod out of traffic and leaves the container running. Liveness kills the container, and the restart policy decides what follows. It does not itself take the pod out of traffic.
> 4. A startup probe with `failureThreshold` x `periodSeconds` above 240 seconds, for example 30 x 10, and a liveness probe with a period of 10 and a threshold of 3.
> 5. Shutdown and the removal from endpoints start at the same time. Until every node and load balancer has learned of the change, new connections still go to a process that has closed its port. A short `preStop` sleep keeps it serving in the meantime.
> 6. `SIGTERM` arrives after 20 seconds, which leaves 10 seconds. A request that still needs more than 10 seconds at that point is cut off by `SIGKILL`. The sum is 35, so the grace period must be above that.
> 7. A memory kill (reason `OOMKilled`), a liveness failure with a process that did not stop in time (`Killing` event that names the probe), and a deletion in which the process ignored `SIGTERM` (the run ended one grace period after the deletion).
> 8. The API forgets the pod without any confirmation from the node. The processes may still run and write data, while a replacement with the same identity starts elsewhere.

**Next:** [[03 - Init Containers, Sidecars and Multi-Container Patterns]]
