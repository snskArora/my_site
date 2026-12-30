#kubernetes #workloads

# Designing Applications for Kubernetes

> [!abstract] What you will learn
> - The small set of facts about pods from which every design rule in this file follows.
> - Where state can live, what each place survives, and why "stateless" really means "state is somewhere else".
> - What health endpoints should report, and what they must not.
> - How to start without a fixed order, stop without losing work, and let two versions run side by side.
> - How to retry without making an outage worse, and how to make repeated work harmless.
> - Why a single replica is not a singleton, what leader election really guarantees, and what a fencing token adds.
> - How long-lived connections and cached DNS answers defeat a Service, and what to do about it.
> - The common anti-patterns, with the reason why each one fails.

## Summary

Kubernetes keeps a number of identical processes running. It does this by *replacing* them: on a crash, on a rollout, when a node is drained, when a node fails, when the autoscaler scales down. An application runs well here if being replaced is an ordinary event for it.

The other files of this part explain the mechanisms. This one looks from the side of the application: what does the program have to do, so that those mechanisms help and do not hurt? Four ideas carry most of the answers:

1. **Any pod can disappear at any time, and so can its files.** Anything that must survive has to be stored outside the pod before you tell a client that it is done.
2. **More than one copy can run, even if you asked for one.** During a rollout, and when a node is cut off, an old and a new pod overlap. Work must be safe to repeat, and exclusive work needs protection at the place where it is written.
3. **Everything arrives late.** The news that a pod is gone, a new configuration or a changed DNS answer travels through several loops. An application must tolerate a period in which others still act on old information.
4. **The platform believes what the process tells it.** Exit codes, probe answers, resource requests and log lines are the interface. A wrong answer there causes a wrong action.

None of this is unique to Kubernetes. The Twelve-Factor App, a set of design rules for services from the Heroku platform, asks for processes that are "stateless and share-nothing" and that "can be started or stopped at a moment's notice". Kubernetes turns those wishes into things that happen every day.

This file describes Kubernetes v1.38.0.

## The contract between application and platform

This table is my summary. Each row is a fact about Kubernetes and the demand that it makes on the program. The right column names the file with the mechanism.

| What Kubernetes does | What the application must do | Mechanism |
|---|---|---|
| Replaces a pod instead of moving it | Keep nothing important in the pod | [[01 - Pods]] |
| Restarts a container with a fresh filesystem | Start correctly from nothing, and again after a crash | [[02 - Pod Lifecycle, Probes and Termination]] |
| Sends a stop signal, waits, then kills | Handle the signal and finish within the grace period | [[02 - Pod Lifecycle, Probes and Termination]] |
| Acts on probe results without asking why | Answer exactly the question that the probe asks | [[02 - Pod Lifecycle, Probes and Termination]] |
| Starts pods in no particular order | Wait and retry when a dependency is missing | [[03 - Init Containers, Sidecars and Multi-Container Patterns]] |
| Runs two versions during a rolling update | Stay compatible with the version before and after | [[04 - ReplicaSets and Deployments]] |
| May start the same work twice | Make the work idempotent | [[07 - Jobs and CronJobs]] |
| Gives a pod a share of a node, not a machine | Size threads and heap from the limits, not from the host | [[08 - Resource Requests, Limits and Quality of Service]] |
| Sends each new connection to a pod behind a Service | Reconnect now and then, and never store a pod's address | [[04 - Services and EndpointSlices]] |

> [!info] Why the demands are on your side
> Kubernetes sees a container from the outside: a process, an exit code, a port. It cannot know whether a request is half finished or whether two pods may write the same record. The documentation says that Kubernetes does not provide application-level services, such as middleware, databases or caches, as built-in services. What it cannot know, the application has to handle.

## State: where it can live

"Stateless" does not mean that the application has no state. It means that no replica holds anything that another replica cannot do without. The test is simple: delete any pod at any moment. If a user notices more than one failed request, or if data is gone, there was state in the pod.

| Place | Container restart | Pod replaced | Shared between replicas | Good for |
|---|---|---|---|---|
| Process memory | Lost | Lost | No | Caches that can be rebuilt |
| Container filesystem | Lost | Lost | No | Nothing. Treat it as read-only. |
| `emptyDir` volume | Kept | Lost | No | Scratch files, a cache that is slow to build |
| Persistent volume | Kept | Kept | Depends on the access mode | Software that manages its own data, usually in a StatefulSet |
| Database, queue, object storage | Kept | Kept | Yes | Everything that must survive |

The volume types are covered in [[01 - Volumes and Ephemeral Storage]] and [[02 - Persistent Volumes, Claims and Storage Classes]].

Three kinds of state hide in applications that look stateless:

- **Sessions.** A login session in process memory binds a user to one pod. Every rollout then logs people out. Put sessions in a shared store with an expiry time, or into a signed token that the client carries.
- **Uploads and generated files.** A file written by one replica is invisible to the next request, which may reach another replica. Use object storage.
- **Work accepted but not finished.** A request that is answered with "accepted" and then waits in an in-memory queue is lost with the pod. Write it to a durable queue or database first, then answer.

**Session affinity is not a solution for state.** A Service can send connections from one client address to the same pod (`sessionAffinity: ClientIP`, for 3 hours by default). That can raise the hit rate of a local cache. It cannot save a session when the pod is replaced, and all clients behind one address translator go to the same pod.

**If the application really owns data**, as a database does, it needs a stable identity and its own volume: [[05 - StatefulSets]] and [[06 - Running Stateful Workloads]]. Decide this per component. A web tier does not become stateful because its database is.

## Configuration and secrets

One image should run in every environment. What differs comes from outside, through a ConfigMap or a Secret. If you build an image per environment, the image that you tested is not the image that you run.

The design question is how a *change* reaches the process, because the two ways of delivery behave differently ([[09 - ConfigMaps, Secrets and the Downward API]]):

| Delivery | After a change | The application should |
|---|---|---|
| Environment variable | Never updated in a running container | Read it once at the start. A change needs a rollout. |
| Mounted file | Updated after a delay, but not with `subPath` | Either ignore changes on purpose, or watch the file and reload it completely |

**Rule of thumb:** treat configuration as part of the release. Give each version of the ConfigMap its own name, so that a change alters the pod template and starts a rollout. A bad value then stops at the first new pod that does not become ready, and a rollback restores the old value too. Live reload changes all replicas within a short time, without that protection. To test it, deploy a broken value and see how many replicas are affected.

Further rules:

- **Validate at the start and fail loudly.** A process that exits with a clear message, before it reports ready, stops the rollout. A process that starts with a missing setting fails later, in front of users.
- **Reload credentials without a restart, if you can.** Certificates and tokens expire. A projected service account token, for example, is replaced in its file while the pod runs, so a client that reads it only once ends up with an expired token ([[04 - Service Accounts and Workload Identity]]).
- **Never print the whole environment or configuration.** It ends up in the log system. Protecting secrets is the subject of [[08 - Secrets Management and Encryption at Rest]].

## Health endpoints that mean something

The kubelet acts on the answer to a probe without knowing the reason for it. So design each endpoint backwards, from the action:

| Endpoint | The action if it fails | So it should ask | It must not ask |
|---|---|---|---|
| Startup | The container is killed | Is the one-time initialization finished? | Anything about later operation |
| Liveness | The container is killed | Is this process stuck in a way that only a restart repairs? | Is the database there? |
| Readiness | No new connections through Services | Would a request sent to *me* do better on another replica? | Is a dependency down that all replicas share? |

The wording in the readiness row is my own test. Readiness is a tool for *choosing between replicas*. It helps when one replica is warming up, overloaded or has lost its own connection. When a shared dependency fails, all replicas give the same answer, and there is no better one to choose. All of them leave the Service together, and clients get connection errors where they could have had a clear error message, a cached answer or the half of the page that does not need the database.

> [!info] The documentation allows the strict case
> The page on probes describes a readiness probe that also checks each *required* back-end service, for an application that could otherwise only return errors. That is legitimate. Do it as a decision, not by habit, and remember what your clients then see. It is never right for liveness: the same page warns of cascading failures, and [[02 - Pod Lifecycle, Probes and Termination]] works through such an outage.

Practical design:

- **Serve health from the same server that serves the traffic.** A separate health thread keeps answering "fine" when all request workers are blocked. For liveness, this needs care: if the pool is full only because of high load, a restart makes things worse. Let the check pass while requests are still being completed.
- **Do not calculate in the handler.** Let the application keep a status in memory and update it as it works. The probe reads it. Then ten probes cost as much as one, and a slow dependency cannot make the health check slow.
- **Shed load before you fail.** An overloaded replica that answers `503` quickly to excess requests stays healthy. One that accepts everything becomes slow, misses its probe timeouts and leaves the Service, and its share goes to the others.
- **Put the details somewhere else.** A page with the state of every dependency is useful for people and monitoring. Give it its own path and do not point a probe at it.
- **A worker without a port** can touch a file, or update a timestamp, after each unit of work. An `exec` probe checks its age. Make sure that an empty queue also counts as progress.

## Startup

**Do not depend on order.** Kubernetes has no start order between Deployments, and there is none after a power failure either. If the database is missing when the process starts, there are three possible answers:

| Behaviour | Result |
|---|---|
| Exit with an error | Works by itself. The restart backoff grows to 5 minutes, so the recovery can come minutes after the database is back. |
| Wait in an init container | Checks once, before the start. Does nothing about a failure one hour later. |
| Start, retry with backoff, report not ready until the first success | Recovers seconds after the dependency does. The same code also handles later failures. |

Prefer the third. The second is for software that you cannot change.

There is one trap in it: the retry loop must not block the health server. Otherwise the liveness probe kills a process that is only waiting. Start the health endpoint first, and then connect.

**Start fast.** The start time is added to every rollout, every recovery and every reaction of an autoscaler. Move work out of it: compile and bundle at build time, load large data lazily, and use a startup probe for what remains.

**Do not migrate the schema in every replica.** If each pod runs the migration at its start, ten pods try it at once, and every restart tries again. Run it once per release, as a Job before the rollout ([[07 - Jobs and CronJobs]]), and make it safe to run twice.

### Two versions at the same time

A rolling update runs old and new pods side by side, and a rollback does so again in the other direction. Both versions share the database, the queues and the caches. So every change of a shared format has to work with the neighbouring version:

1. **Expand.** Add the new column or field. Old code ignores it. Both versions work.
2. **Migrate.** Deploy code that writes both and reads the new one, with a fallback. Fill in the old records.
3. **Contract.** Remove the old column in a later release, when no running pod and no planned rollback needs it.

The same holds for messages in a queue: a message written by the new version may be read by the old one. If two versions truly cannot coexist, use the strategy `Recreate` and accept the downtime ([[04 - ReplicaSets and Deployments]]).

## Shutdown

The sequence is explained in [[02 - Pod Lifecycle, Probes and Termination]], and the whole path including load balancers in [[10 - Disruptions, Eviction and Graceful Shutdown]]. For the application it comes down to this:

1. **The signal must arrive.** The program has to be process 1, or something in front of it has to pass signals on. A shell as process 1 often does not. Why process 1 is special, and why it needs a handler even for `SIGTERM`, is in [[02 - Containers from First Principles]].
2. **Keep accepting for a moment.** New connections still arrive while the news of the deletion travels. A `preStop` sleep covers this without code.
3. **Then stop accepting, and finish what is open.** Close idle keep-alive connections. Tell clients of the others to go: `Connection: close` in HTTP/1.1, a GOAWAY frame in HTTP/2.
4. **Set an own deadline inside the grace period.** Give up on the rest before `SIGKILL` does, so that you can still write logs and close files.
5. **Flush, close, exit.** Do not wait for the kill.

Different programs finish different things:

| Program | On `SIGTERM` |
|---|---|
| HTTP or gRPC server | Drain open requests, then exit with 0 |
| WebSocket or streaming server | Ask clients to reconnect, spread over the grace period, so that they do not all arrive elsewhere in the same second |
| Queue consumer | Take no new message. Finish the current one, or give it back unacknowledged. |
| Batch job | Save a checkpoint. Exit with a **non-zero** code if the work is incomplete, or a Job can count it as done ([[07 - Jobs and CronJobs]]). |
| Leader | Stop the exclusive work first, then release the lock |

> [!warning] Do not fail readiness as the first act of shutdown
> Failing the readiness endpoint on `SIGTERM` is a common habit from other platforms. For traffic through a Service it is not needed: the endpoint of a terminating pod has `ready: false` anyway. It can even hurt. The documentation says that service proxies may still send traffic to endpoints that are `serving` and `terminating` when *all* endpoints are terminating. `serving` follows the pod's readiness, and the kubelet keeps running the readiness probe during termination. A pod that reports not ready while it could still answer gives up this fallback. Report ready for as long as you accept connections. The exception is a load balancer that polls a health path on the pod itself: it needs a path that fails early. Use a separate one for it.

**Graceful shutdown is an optimization, not a guarantee.** A power failure, a kernel panic or a memory kill sends no `SIGTERM`. Correctness must therefore never depend on the shutdown code. A good design asks: what happens if this process gets `SIGKILL` right now? The orderly shutdown then only makes the same recovery cheaper.

## Retries and idempotency

In a system in which pods come and go, some requests fail for a moment. A retry hides that from the user. Done carelessly, it also turns a small fault into a large one.

### Retry with limits

| Rule | Reason |
|---|---|
| Set a timeout on every network call | Without one, a lost peer can block a thread or a connection for a very long time |
| Wait longer after each failure, up to a maximum | Gives the other side time to recover |
| Add randomness ("jitter") | Clients that failed together would otherwise return together |
| Limit the attempts, and also the *share* of retries | When most requests fail, retries only add load |
| Retry at one layer only | Retries in several layers multiply (worked example 1) |
| Respect the caller's deadline | Work for a caller that has gone away is wasted |
| Do not retry a rejected request | "Bad request" stays bad. Retry connection errors, timeouts and `503`, and only if a repetition is harmless (next section). |

An article in the Amazon Builders' Library gives an example of the multiplication: in a call chain five levels deep, with three tries at each level, the load on the database rises by a factor of 243. It recommends retrying at a single point in the stack.

A service mesh or a gateway can do retries for you ([[11 - Service Mesh]]). Then switch them off in the code, or you have two layers.

### Make repetition harmless

A timeout has two meanings that the client cannot tell apart: the request never arrived, or it was carried out and the answer was lost. A pod that is killed between "write" and "reply" produces exactly the second case. So a client that retries will sometimes repeat a request that already succeeded.

An operation is **idempotent** if doing it twice has the same result as doing it once. "Set the balance to 80" is, "subtract 20" is not. To make the second kind safe, let the *caller* create a unique key for each intention and send the same key with every retry. The server stores the key and the result in the same transaction as the effect. A repeated key returns the stored result.

Two mistakes are common:

- **The key is created per attempt.** Then every retry looks new.
- **The key is stored before or after the effect, in a separate step.** A crash between the two steps either loses the work or repeats it. It has to be one transaction.

The same applies to queue consumers, because most queues deliver *at least once*. It also applies to Jobs and CronJobs, whose documentation demands it. [[07 - Jobs and CronJobs]] lists more techniques.

## Singletons and leader election

Some work must not be done twice at the same time: a scheduler, a cleaner, a writer for one partition.

### One replica is not "only one"

`replicas: 1` in a Deployment means that the controller aims for one. There are ordinary moments with two:

- **A rolling update.** With one replica, the defaults round to `maxSurge` 1 and `maxUnavailable` 0. The new pod runs before the old one is told to stop.
- **A manual deletion or a drain.** The ReplicaSet creates the replacement at once, while the old pod uses its grace period.
- **An unreachable node.** After about 50 + 300 seconds the control plane marks the pod for deletion, and a replacement starts elsewhere. The old process may still be running and writing.

| Approach | Overlap in a rollout | Overlap with an unreachable node | Recovery when the node dies |
|---|---|---|---|
| Deployment, `RollingUpdate` | Yes | Possible | About 6 minutes with the defaults, plus start time |
| Deployment, `Recreate` | No, but a manual deletion still overlaps | Possible | The same |
| StatefulSet, one replica | No | No, unless somebody forces it | Waits until the node returns, is removed or is marked as out of service |
| Several replicas with a leader | Standbys run, one leads | Short overlap of leaders is possible | Seconds |

The first question should be whether you need a singleton at all. Often the work can be split: one lock per item instead of one for everything, `SELECT ... FOR UPDATE` in the database, or a partition per consumer. Then all replicas work, and none is special.

### How a Lease elects a leader

Kubernetes has an object for this, the **Lease** (`coordination.k8s.io/v1`). All replicas run. One holds the Lease and does the work. The others wait. The Go client library `client-go` contains the algorithm that the control plane components use as well:

1. Each candidate tries to write its own identity into the Lease. The API server accepts only one of two competing updates, because each must name the `resourceVersion` that it read.
2. The leader renews the Lease every `RetryPeriod` (2 s in core components).
3. If it cannot renew for `RenewDeadline` (10 s), it stops leading. Normally the process then exits.
4. A standby takes over when it has seen *no change* in the Lease for `LeaseDuration` (15 s). It measures with its own clock and does not trust the timestamps in the object. So the clocks may differ, as long as they run at about the same speed.

`LeaseDuration` must be larger than `RenewDeadline`. This is the safety margin: the old leader should give up before a new one can take over. The details are in [[02 - Leader Election and Leases]].

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: billing-leader
  namespace: shop
rules:
  - apiGroups: ["coordination.k8s.io"]
    resources: ["leases"]
    verbs: ["create"]
  - apiGroups: ["coordination.k8s.io"]
    resources: ["leases"]
    resourceNames: ["billing"]
    verbs: ["get", "update"]
```

The permission `create` stands alone, because RBAC cannot restrict it by name. Bind the Role to a ServiceAccount of this application only: whoever can write the Lease can take the leadership.

### What an election does not guarantee

> [!danger] A Lease reduces overlap, it does not exclude it
> The documentation says that Leases ensure that only one instance of a component is running at any given time. The package comment in `client-go` is more careful: "This implementation does not guarantee that only one client is acting as a leader (a.k.a. fencing)." Do not build on the first sentence alone if two writers would damage data.

The margin only works if the old leader notices the time. A process that is paused, by a frozen virtual machine or a long garbage collection, does not. When it wakes up, it continues in the middle of the write that it had begun, and by then there is a new leader (worked example 2).

The protection has to be at the place where the write lands. This is **fencing**: every leader gets a number that is higher than the one before, sends it with each write, and the storage refuses a number lower than the highest it has seen. The sleeper wakes up, sends its old number and is rejected.

- The Lease has a counter that grows with each change of holder, `spec.leaseTransitions`. It starts again if somebody deletes the Lease, and it only helps if the storage checks it. The simpler way is usually a counter that you increase in the target database when you become leader, checked in the same transaction as each write.
- If the target is the Kubernetes API, the API server already offers a check: an update that carries a `resourceVersion` fails if the object has changed ([[04 - The Kubernetes API - Objects, Groups and Versions]]).
- If the target is a third-party system without such a check, use idempotency keys, so that a doubled action has no second effect.

**Release on shutdown.** With `ReleaseOnCancel: true`, a leader that stops cleanly empties the Lease, and a standby can take over at its next try instead of waiting for the expiry. The comments in the library insist on the order: all protected work must have ended *before* the release.

**Standbys are ready.** A replica without the Lease is healthy. If its readiness fails, a Deployment with several replicas never becomes available, and a rollout hangs. If only the leader may receive requests, let the standbys forward or reject them, or have the leader publish itself in another way.

## Connections, pod addresses and DNS

A pod's address belongs to the pod and is reused after it. A Service gives a stable name and address in front of the changing pods ([[04 - Services and EndpointSlices]]). Two layers of caching in the *client* can defeat that.

### Long-lived connections are pinned

kube-proxy chooses a pod for each new *connection*, not for each request ([[05 - kube-proxy and the Service Data Plane]]). A client that opens one connection and keeps it, talks to one pod for as long as the connection lives. HTTP/2 and gRPC are the typical case, because they send all requests over one connection ([[36 - HTTP 2 and HTTP 3]]). Database pools are another.

The consequences:

- **Scaling out does not help existing clients.** New pods get only new connections.
- **After a rollout, the load is uneven.** Clients reconnect as their old pods stop, so pods that became ready early tend to collect more of them.
- **A pod that is not ready keeps its connections.** Readiness only affects new ones.

| Remedy | How | Cost |
|---|---|---|
| Limit the age of a connection | On the server, for example `MAX_CONNECTION_AGE` in gRPC, which is infinite by default. Or on the client's pool. | A few more handshakes |
| Balance in the client | Resolve a headless Service to all pod addresses and spread the requests | Logic in every client. New pods are found only at the next resolution. |
| Balance per request in a proxy | A mesh or a layer 7 gateway ([[11 - Service Mesh]], [[09 - The Gateway API]]) | One more component in the path |

**Rule of thumb:** limit the connection age on both sides, to a few minutes with some randomness. It is simple and also repairs the imbalance after every rollout. To test it, double the replicas under load and watch the requests per pod.

### DNS answers grow old

A normal Service name resolves to the cluster IP, which stays the same for the life of the Service. Caching it is nearly harmless. The danger is with names whose addresses change: **headless Services**, whose answers are pod addresses, and names outside the cluster, such as a managed database that fails over.

There are several caches on the way. Know each of them:

| Layer | Duration |
|---|---|
| Cluster DNS | kubeadm's default configuration of CoreDNS gives cluster records a TTL (time to live) of 30 seconds |
| Language runtime | Depends. Java 25 keeps successful answers for 30 s and failures for 10 s by default. The values are *security properties*, not `-D` options. |
| Connection pool | An open connection never asks again |
| The application | Often forever, if it resolves the name once at its start |

The documentation names the last habit as one of the reasons why Services use a virtual address at all: some applications look a name up once and cache the result indefinitely.

So: resolve the name at each new connection, honour the TTL, and drop a connection after an error instead of trying the same address again. For external names, end the name with a dot or list fewer search domains, to avoid the extra lookups that `ndots:5` causes ([[07 - Cluster DNS and Service Discovery]]).

### Count your connections

Replicas multiply everything that each of them opens. A database with a fixed connection limit meets the sum of all pools, including the extra pods of a rollout and those that are still shutting down. Worked example 4 shows how quickly this fills up. The usual answers are a small pool per pod and a connection pooler in front of the database.

## Size, scale and spread

How requests and limits work, and how to choose them, is in [[08 - Resource Requests, Limits and Quality of Service]]. For the design, four points matter:

- **Take the numbers from the limits.** Many programs choose their thread and heap sizes from the machine. On a node with 64 CPUs, a container with a limit of 2 may then start 64 workers and be throttled. Set the numbers explicitly, or pass the limits in through the downward API.
- **Bound every queue, pool and cache.** Memory that grows with the load ends in a memory kill, without warning and without `SIGTERM`.
- **Prefer several medium pods to one large one.** They fit on more nodes, and a lost one costs less. Not too many tiny ones either: each pays the base cost of the runtime again.
- **Know your unit of scale.** An autoscaler needs a number that falls when pods are added ([[05 - Autoscaling Pods - HPA, VPA and KEDA]]). CPU works for computing. A worker that waits for the network needs queue length or concurrency.

Replicas protect only if they do not fail together. Run at least two, better three, and spread them over nodes and zones ([[03 - Placement - Affinity, Taints and Topology Spread]]). Without your own rules, the scheduler applies only soft default constraints, with a skew of up to 3 per node and 5 per zone. Three replicas on one node satisfy those (my arithmetic: that is a skew of 3). A PodDisruptionBudget then limits how many are evicted at once during maintenance ([[10 - Disruptions, Eviction and Graceful Shutdown]]).

## Logs and signals to the outside

**Write logs to standard output and standard error**, one event per line, in a structured format such as JSON. The runtime writes them to files on the node, `kubectl logs` reads them, and a node agent ships them ([[01 - Logging]]). The application does not rotate, name or send files. The documentation recommends this over log files inside the container.

Know the limits of this path:

- The kubelet rotates each container's log at 10 MiB and keeps 5 files by default. `kubectl logs` shows only the latest file.
- When a pod is evicted, its logs on the node go with it. What was not shipped is lost.
- A flood of log lines costs CPU, disk and money. It can also lead to eviction, because container logs count as ephemeral storage.

So include what you need to find an event again: a request or trace ID, the version, and the pod's name from the downward API. Do not log secrets or personal data.

**Metrics:** publish at least the rate of requests, the errors, the duration, and the saturation of pools and queues ([[02 - Metrics and Monitoring]]). **Exit messages:** the last words before a crash are the most valuable ones. Write the reason to the termination log, or let Kubernetes take it from the end of the log ([[02 - Pod Lifecycle, Probes and Termination]]).

## The image

| Property | Why it matters at run time | Status |
|---|---|---|
| Contains only the program and what it needs | Faster start on a new node, less to patch, fewer tools for an intruder | Documented (security checklist) |
| No shell or debugging tools in production | `kubectl debug` adds them when needed | Documented (security checklist) |
| Runs as an unprivileged user | Limits what a break-out can do | Documented |
| Uses a **numeric** user ID | With `runAsNonRoot: true`, the kubelet cannot check a name. It refuses with `container has runAsNonRoot and image has non-numeric user`. | From the source |
| Works with a read-only root filesystem | An intruder cannot replace files, and hidden state becomes visible | Documented |
| Is referenced by digest | Every node runs the same content, also after a year | Documented |
| Starts the program directly | It then is process 1 and receives signals | Rule of thumb |

A read-only root filesystem is also a design test. If the program fails with it, it writes somewhere. Give it an `emptyDir` for that path, and ask whether what it writes is really disposable.

If the program starts other programs, process 1 also has to collect the dead ones. Use a small init program for this, or do not start child processes. How images are built up is in [[02 - Containers from First Principles]], signing and scanning in [[09 - Image and Supply Chain Security]], and the security fields in [[06 - Pod Security - Security Contexts and Pod Security Standards]].

## A complete example

This puts the points of this file into manifests. The numbers are illustrations. Choose your own by measurement.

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
      serviceAccountName: web
      automountServiceAccountToken: false
      enableServiceLinks: false
      terminationGracePeriodSeconds: 45
      securityContext:
        runAsNonRoot: true
        seccompProfile:
          type: RuntimeDefault
      topologySpreadConstraints:
        - maxSkew: 1
          topologyKey: kubernetes.io/hostname
          whenUnsatisfiable: ScheduleAnyway
          labelSelector:
            matchLabels:
              app: web
      containers:
        - name: web
          image: registry.example.com/web:1.4.2@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
          envFrom:
            - configMapRef:
                name: web-config-7f3a
          env:
            - name: POD_NAME
              valueFrom:
                fieldRef:
                  fieldPath: metadata.name
            - name: MEMORY_LIMIT_BYTES
              valueFrom:
                resourceFieldRef:
                  resource: limits.memory
          ports:
            - name: http
              containerPort: 8080
          resources:
            requests:
              cpu: 250m
              memory: 256Mi
            limits:
              memory: 256Mi
          startupProbe:
            httpGet:
              path: /live
              port: http
            periodSeconds: 2
            failureThreshold: 30
          livenessProbe:
            httpGet:
              path: /live
              port: http
            timeoutSeconds: 3
          readinessProbe:
            httpGet:
              path: /ready
              port: http
            periodSeconds: 5
            timeoutSeconds: 2
          lifecycle:
            preStop:
              sleep:
                seconds: 10
          terminationMessagePolicy: FallbackToLogsOnError
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
          volumeMounts:
            - name: tmp
              mountPath: /tmp
      volumes:
        - name: tmp
          emptyDir:
            sizeLimit: 100Mi
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: web
  namespace: shop
spec:
  maxUnavailable: 1
  selector:
    matchLabels:
      app: web
```

| Lines | Decision |
|---|---|
| `automountServiceAccountToken: false` | The program does not call the Kubernetes API, so it gets no credential for it |
| `web-config-7f3a` | The ConfigMap's name contains a version, so a new configuration is a new rollout |
| Memory request equal to limit, no CPU limit | The reasoning is in [[08 - Resource Requests, Limits and Quality of Service]]. The program reads the limit from `MEMORY_LIMIT_BYTES`. |
| 10 s sleep, 45 s grace period | Leaves 35 s for draining |
| `/live` and `/ready` | Two questions, two paths. `/live` checks no dependency. |
| Security fields | Together they satisfy the Restricted level of the Pod Security Standards. The read-only filesystem goes beyond it. |

## Worked examples

> [!info] These examples are illustrative
> They are calculated from the documented rules, the defaults and the v1.38.0 source code. Nothing here was measured or captured from a cluster.

### Example 1: retries that multiply

A request passes from `web` to `orders` to `payments` to a database. Each of the three callers makes up to 3 attempts. The database is overloaded, and every query fails.

```text
web       3 attempts
orders    3 attempts for each of them:   3 x 3     =  9
payments  3 attempts for each of them:   3 x 3 x 3 = 27 queries for one user request
```

A database that could not handle 1,000 queries per second now receives up to 27,000. If only `payments` retries, it is 3,000. If retries are also limited to 10% of the normal traffic, it is 1,100.

The timeouts matter too. `payments` waits 2 seconds per query, so it needs up to 3 x 2 = 6 seconds, plus the waits between the attempts. If `orders` gives up after 5 seconds, it starts its second attempt while `payments` is still working on the first. The inner total must fit into the outer timeout: here at most 2 attempts of 2 seconds, with under 1 second of waiting.

### Example 2: two leaders, and the write that comes too late

The settings are those of the core components: `LeaseDuration` 15 s, `RenewDeadline` 10 s, `RetryPeriod` 2 s. Pod A leads. Its last successful renewal is at 0 s.

**Case 1: A loses its connection to the API server.** (Derived from `leaderelection.go`.)

| Time | A | B (standby) |
|---|---|---|
| 0 s | Last renewal succeeds | Sees this change at its next check |
| 2 s | Starts to renew again, fails, keeps trying | |
| 12 s | 10 s of trying are over. Stops leading and exits. | |
| 15 s at the earliest | - | 15 s without a change. Takes the Lease. |

That leaves about 3 seconds between the two leaders, less the time that the answer to the last renewal was on its way. The latest takeover is later: B checks every 2 to 4.4 seconds (the period plus up to 120% random delay). It may see the last renewal up to 4.4 s late, and it may notice the expiry up to 4.4 s late. So it takes over after at most about 15 + 8.8 = 23.8 seconds, plus the time of the API calls.

**Case 2: the whole process A is frozen for 30 seconds**, in the middle of a write to a database.

| Time | A | B | Database without fencing | Database with fencing |
|---|---|---|---|---|
| 1 s | Checks "am I leader?": yes. Prepares a write. Freezes. | | | Highest number: 7 |
| 15 to 24 s | Frozen | Becomes leader, writes | Accepts B | B sends 8. Accepted. Highest: 8 |
| 31 s | Wakes up, sends its write | Leads | **Accepts A and overwrites B** | A sends 7. Rejected. |
| Up to about 10 s later | Its election loop reads the Lease and finds B, but the renewal round keeps trying until `RenewDeadline` ends. Only then does it stop leading and exit (derived from `renew` in `leaderelection.go`). | | | |

No choice of timers repairs case 2, because the pause can always be longer. A second check directly before the write does not repair it either, because the process can freeze after the check.

### Example 3: scaling out behind gRPC

Four client pods each hold one gRPC connection to the Service `web`, which has 2 pods. The load is high, and the autoscaler raises `web` to 10 pods.

- Without a limit on the connection age, the four connections stay where they are. The 8 new pods receive nothing. The two old ones stay overloaded, the average CPU usage falls because of the idle pods, and the autoscaler may even see its goal as reached.
- With a maximum age of 5 minutes, each client reconnects within 5 minutes, and a pod is chosen again. But four connections reach at most four pods. At least 6 of the 10 stay idle.

The second result surprises people. With fewer connections than pods, connection-level balancing cannot be even. Only balancing per request, in the client or in a proxy, uses all ten.

### Example 4: the database runs out of connections

`web` has 10 replicas, each with a pool of up to 20 connections. The database allows 250. `10 x 20 = 200`, so it seems to fit.

During a rolling update with the default `maxSurge` of 25%, the controller may create `10 x 0.25 = 2.5`, rounded up to 3 extra pods: `13 x 20 = 260`. The new pods cannot connect. If they report ready only after the first successful query, the rollout stops. Pods that are still draining are not even in this number, because terminating pods no longer count for the limit of the rollout.

If an autoscaler may go to 30 replicas, the worst case is `(30 + 8) x 20 = 760`. Calculate with the maximum number of replicas plus the surge plus the draining pods, not with today's value. Here: a pool of 5 per pod gives `38 x 5 = 190`.

### Example 5: a payment is sent twice, with and without a key

A client asks for a charge of 20. The pod writes the charge to the database and is killed by a node failure before it answers. The client times out and retries. The Service sends the retry to another pod.

```mermaid
sequenceDiagram
  participant C as Client
  participant P1 as Pod 1
  participant P2 as Pod 2
  participant D as Database
  C->>P1: "charge 20, key K1"
  P1->>D: "one transaction: insert key K1, insert charge"
  D-->>P1: "committed"
  Note over P1: "node fails, no answer"
  C->>P2: "retry: charge 20, key K1"
  P2->>D: "insert key K1"
  D-->>P2: "unique constraint violated"
  P2->>D: "read the result stored for K1"
  P2-->>C: "charged 20 (stored result)"
```

Without the key, pod 2 would insert a second charge. If the node had failed *before* the commit, neither key nor charge would exist, and the retry would do the work for the first time. Both cases end with exactly one charge, although the request was processed twice.

## Good practice

- **Kill pods on purpose, regularly.** *Rule of thumb*: it is the shortest test of everything here. Delete a random pod under load, once gracefully and once with the process killed by `SIGKILL`, and count the errors.
- **Keep every replica interchangeable.** *Rule of thumb*: no replica with a special role that is not elected.
- **Give each workload its own ServiceAccount, and mount a token only if the program calls the API.** *Documented* (application security checklist).
- **Keep dependencies out of liveness.** *Documented* in substance: a liveness probe must indicate an unrecoverable failure.
- **Set a memory limit, equal to or above the request.** *Documented* (application security checklist).
- **Use the Service name, and never a pod's address.** *Documented*: pods are created and destroyed to match the desired state, and their addresses change with them.
- **Limit the age of connections.** *Rule of thumb*, tested as described above.
- **Retry in one layer, with backoff, jitter and a budget.** *Rule of thumb*, supported by the Amazon article. To test it, make a dependency fail and compare the number of requests that reach it with the normal number.
- **Name the Lease after the product**, and make the name unique if the product can be installed twice. *Documented* (Leases).
- **Set the timers in a chain.** *Rule of thumb*: client timeout > server's request limit, and grace period > `preStop` sleep + longest request. Write the chain down, because three teams usually own the parts.
- **Talk to the Kubernetes API only if you must.** *Rule of thumb*: an application that needs it to serve requests fails with the control plane. Without that dependency, running pods keep serving ([[03 - Cluster Architecture]]).

### Anti-patterns

| Anti-pattern | Why it fails here | Instead |
|---|---|---|
| Sessions or uploads in the pod | Lost at every replacement, invisible to other replicas | Shared store, object storage |
| A process manager with several services in one container | A dead part is not visible to the kubelet, logs mix | One container per process, or one Deployment each |
| Database check in the liveness probe | One outage restarts everything | Local check only |
| `sleep 30` before the start "until the database is up" | Too long on good days, too short on bad ones | Retry with backoff |
| Migration at the start of every replica | Races, and repeated at each restart | One Job per release |
| `replicas: 1` as a lock | Two run during rollouts and partitions | Election plus fencing |
| A timer inside a replicated service | Every replica runs it | CronJob, or run it on the leader |
| Writing the own pod address into a registry | Stale after a crash, later reused by another pod | A Service, or entries that expire |
| Cleanup only in the shutdown handler | Never runs after a kill or a power failure | Expiry times, cleanup at the next start |
| Patching a running container by hand | Gone at the next restart, and only in one replica | New image, new rollout |

## Failure modes

| Symptom | Likely cause | Fix |
|---|---|---|
| Users are logged out at every release | Sessions in memory | Shared session store or signed tokens |
| "File not found" for a share of the requests | Files written to one replica's disk | Object storage |
| All replicas not ready at the same moment | Readiness checks a shared dependency | Degrade instead, check only the local state |
| A dependency recovers, then collapses again | Synchronized retries and reconnects | Backoff with jitter, retry budget |
| Load on a dependency far above the user traffic | Retries in several layers | Retry in one layer |
| Duplicate orders or mails after a rollout | Retried or redelivered work without a key | Idempotency key in the same transaction |
| New replicas idle, old ones overloaded | Long-lived connections | Connection age limit, per-request balancing |
| Connection attempts to addresses that no longer exist | Address cached in the client | Resolve at each connection, honour the TTL |
| "Too many connections" only during rollouts | Pool size times replicas plus surge | Smaller pools, a pooler |
| A scheduled task runs once per replica | Timer inside the service | CronJob or leader |
| Two leaders in the logs for a short time | Pause or partition longer than the margin | Expected. Add fencing. |
| Leader election never succeeds, `forbidden` in the log | The Role lacks `create`, `get` or `update` on `leases` | Correct the Role |
| About 15 to 24 s without a leader at every rollout | The Lease is not released at shutdown | `ReleaseOnCancel`, after the work has stopped |
| `container has runAsNonRoot and image has non-numeric user` | The image sets a user by name | Numeric user in the image, or `runAsUser` |
| "Read-only file system" | The program writes outside its volumes | `emptyDir` for that path |
| New configuration has no effect | Environment variable or `subPath` mount | Versioned ConfigMap name, rollout |
| Old version fails during a rollout | A shared format was changed in one step | Expand, migrate, contract |

## Debugging

Most design faults show up only when something changes. So first ask **what changed at that moment**: a rollout, a scaling step, a drain, a node failure. Then compare the replicas with each other.

```bash
kubectl -n shop get pods -l app=web -o wide --sort-by=.metadata.creationTimestamp
kubectl -n shop rollout history deployment/web
kubectl -n shop get endpointslices -l kubernetes.io/service-name=web -o yaml
kubectl -n shop get lease billing -o yaml
kubectl -n shop get events --sort-by=.lastTimestamp
```

| Question | Evidence |
|---|---|
| Do errors come from one replica or from all? | Error rate per pod. One: local state, pinned connections. All: a shared dependency or the configuration. |
| Do errors coincide with pod changes? | Compare the error times with the creation times of the pods. If so, look at startup, shutdown and connections. |
| Does the signal arrive? | A log line as the first action of the handler. If it is missing, check what process 1 is. |
| Is the load balanced? | Requests *and open connections* per pod |
| Who leads, and how often does it change? | `spec.holderIdentity`, `spec.renewTime` and `spec.leaseTransitions` of the Lease. A quickly growing counter means that renewals fail: look for CPU throttling and slow API calls. |
| Which address does the client use? | The client's open connections, compared with the EndpointSlice |
| Is a request processed twice? | The same idempotency key or request ID in the logs of two pods |

If a single pod behaves oddly, remove the label that both the Service and the ReplicaSet select (here `app`) from that pod. It leaves the Service, the ReplicaSet creates a replacement, and you can examine the original in peace ([[07 - Namespaces, Labels, Annotations and Selectors]]). For a systematic path from the symptom to the cause, see [[04 - Troubleshooting Workloads]].

### Where the docs and the code differ

| Topic | What the docs say (page) | What v1.38.0 does (path) | What it means for you |
|---|---|---|---|
| Strength of leader election | Leases are used "to ensure only one instance of a component is running at any given time" ("Leases"). Only one instance performs control tasks at a time ("Coordinated Leader Election"). | The package comment says that the implementation "does not guarantee that only one client is acting as a leader (a.k.a. fencing)" (`staging/src/k8s.io/client-go/tools/leaderelection/leaderelection.go`) | Two leaders can overlap after a pause. Protect the writes themselves. |

## Checklist

- [ ] I can delete any pod at any time, and no data or session is lost.
- [ ] The application starts when its dependencies are missing, and recovers when they return.
- [ ] Liveness checks nothing outside the process. Readiness checks a shared dependency only by deliberate decision.
- [ ] `SIGTERM` reaches the program, and it drains within the grace period.
- [ ] A `SIGKILL` at any moment leaves the data correct.
- [ ] The versions before and after this one can run side by side.
- [ ] Every network call has a timeout, and retries happen in one layer with backoff, jitter and a limit.
- [ ] Every operation that can be retried or redelivered is idempotent.
- [ ] Exclusive work is protected at the storage, not only by `replicas: 1` or a Lease.
- [ ] Clients reconnect regularly and resolve names again.
- [ ] Maximum replicas plus surge, times the pool size, fits the database.
- [ ] Threads, heap, queues and caches have limits derived from the container's resources.
- [ ] Logs go to standard output, are structured and contain no secrets.
- [ ] The image is small, runs with a numeric non-root user and a read-only filesystem, and is pinned by digest.

## Try it yourself

These need a throwaway cluster that you can afford to break.

1. **Find the hidden state.** Goal: prove that an application is stateless. Take a web application that you know, run three replicas, use it, and delete one pod every minute. Then set the root filesystem to read-only. Observe what users would notice, and every path that the program tries to write to.
2. **Pin and unpin the load.** Goal: see connection-level balancing. Send constant traffic over a few persistent connections to a Service with two pods, then scale it to six. Observe the requests per pod. Repeat it with a limit on the connection age, and then with a new connection for each request.
3. **Freeze a leader.** Goal: see why fencing is needed. Run two replicas with a Lease-based election, in which the leader writes a line with its name to a shared store every second. Pause the leader's process for longer than the lease duration, then let it continue. Observe the order of the lines, and the Lease before and after.
4. **Break a dependency.** Goal: compare two designs. Make a database unavailable for some minutes, once with an application that exits without it and once with one that retries. Observe the restart counts, and the time from the return of the database to the first successful request.

## Sources

Official documentation (kubernetes.io, repository state of 2026-12-27):

- Overview: `/docs/concepts/overview/`
- Liveness, Readiness, and Startup Probes: `/docs/concepts/workloads/pods/probes/`
- Termination of Pods: `/docs/concepts/workloads/pods/pod-termination/`
- Init Containers: `/docs/concepts/workloads/pods/init-containers/`
- Leases: `/docs/concepts/architecture/leases/`
- Coordinated Leader Election: `/docs/concepts/cluster-administration/coordinated-leader-election/`
- Virtual IPs and Service Proxies: `/docs/reference/networking/virtual-ips/`
- EndpointSlices: `/docs/concepts/services-networking/endpoint-slices/`
- Service: `/docs/concepts/services-networking/service/`
- ConfigMaps: `/docs/concepts/configuration/configmap/`
- Logging Architecture: `/docs/concepts/cluster-administration/logging/`
- Volume types (`emptyDir`): `/docs/reference/storage/volume-types/`
- Pod Topology Spread Constraints: `/docs/concepts/scheduling-eviction/topology-spread-constraints/`
- Specifying a Disruption Budget for your Application: `/docs/tasks/run-application/configure-pdb/`
- Using RBAC Authorization: `/docs/reference/access-authn-authz/rbac/`
- Application Security Checklist: `/docs/concepts/security/application-security-checklist/`
- Security Checklist: `/docs/concepts/security/security-checklist/`
- Pod Security Standards: `/docs/concepts/security/pod-security-standards/`
- gRPC Load Balancing on Kubernetes without Tears (guest blog post, 2018-11-07, for the explanation of pinned connections)

Source code, the GitHub repository `kubernetes/kubernetes` at tag v1.38.0:

- `staging/src/k8s.io/client-go/tools/leaderelection/leaderelection.go` and `resourcelock/leaselock.go` (algorithm, guarantees, release)
- `staging/src/k8s.io/component-base/config/v1alpha1/defaults.go` (15 s, 10 s and 2 s)
- `staging/src/k8s.io/apimachinery/pkg/util/wait/wait.go` and `backoff.go` (retry timing and jitter)
- `staging/src/k8s.io/api/core/v1/types.go` (session affinity default)
- `pkg/kubelet/kuberuntime/security_context_others.go` (`runAsNonRoot` check)
- `cmd/kubeadm/app/phases/addons/dns/manifests.go` (default CoreDNS configuration)

Other sources, all read 2026-12-28:

- The Twelve-Factor App, "Processes" and "Disposability": `12factor.net/processes`, `12factor.net/disposability`
- Amazon Builders' Library, "Timeouts, retries, and backoff with jitter" (dated 2019-12-05 on the page): `builder.aws.com`
- gRPC documentation, "Keepalive": `grpc.io/docs/guides/keepalive/`
- Oracle, Java SE 25 Core Libraries, "Java Networking", table of address cache properties: `docs.oracle.com/en/java/javase/25/core/java-networking.html`

The expand, migrate and contract steps, the readiness test, the anti-pattern table and the fencing examples are my own summaries of general engineering practice.

## Self-check questions

1. A service stores uploaded files in an `emptyDir` volume. Which failure does it survive, which not, and what else goes wrong with three replicas?
2. All replicas become not ready whenever a shared cache is down, although the service could answer without it. What is wrong with the design?
3. Why is a graceful shutdown handler not enough to keep data correct?
4. You run a Deployment with `replicas: 1`, because two instances must never write at the same time. Name three situations in which two run anyway.
5. A leader checks that it still holds the Lease directly before each write. Why can a write from an old leader still arrive?
6. An autoscaler doubles the pods of a gRPC service, but the old pods stay overloaded. Explain it and name two remedies.
7. A client sends a new random idempotency key with every attempt. What happens after a timeout?
8. Three layers each make up to 4 attempts. How many calls can one request cause at the bottom, and what would you change?

> [!success]- Answers
> 1. It survives a restart of the container, but not the replacement of the pod. In addition, each replica sees only its own files, so a request that reaches another replica does not find the upload.
> 2. Readiness should help to choose between replicas. With a shared dependency, all give the same answer, and the Service has no endpoints left. The service should stay ready and work without the cache.
> 3. It does not run on a memory kill, a power failure or any other `SIGKILL`. Data must be correct at every moment. The handler only makes the recovery cheaper.
> 4. A rolling update with the default surge, a deletion or drain in which the replacement starts during the old pod's grace period, and an unreachable node on which the old process continues.
> 5. The process can be paused after the check and before the write. In that time the Lease expires and another leader takes over. Only a check at the storage, with a fencing number, rejects the late write.
> 6. A gRPC client keeps one connection, and the Service chooses a pod only for new connections. Remedies: a maximum connection age, or balancing per request in the client or a proxy.
> 7. If the first attempt was carried out and only the answer was lost, the retry looks like a new request and the effect happens twice. The key must belong to the intention, not to the attempt.
> 8. 4 x 4 x 4 = 64. Retry in one layer only, with backoff, jitter and a limit on the share of retries.

**Next:** [[Kubernetes/03 Networking/_landing]]
