#kubernetes #internals

# Leader Election and Leases

> [!abstract] What you will learn
> - What a Lease object is, what each of its fields means, and why the API server gives it no behaviour of its own.
> - The three uses of Leases in the control plane: node heartbeats, leader election and API server identity.
> - The client-go election algorithm step by step: acquire, renew, give up, release.
> - Why the algorithm ignores the timestamps in the object, and which assumption about clocks remains.
> - How to calculate failover times, and where the safety margin between two leaders disappears.
> - Why an election does not guarantee a single active leader, and what the built-in controllers rely on instead.
> - What coordinated leader election, release on exit and leader election recovery change, and their state in v1.38.
> - How to use leader election in your own controller without making its failures worse.

## Summary

A **Lease** is a small API object that says who holds something, for how long, and when the holder last renewed it. The API server stores it and checks its syntax. It does not expire it, delete it or hand it to anyone. All the meaning is in the clients.

**Leader election** builds on this. Several copies of a program try to write their own name into the same Lease. The API server accepts only one of several competing writes, so one copy becomes the leader and does the work. The others stand by. The leader renews every 2 seconds. A standby takes over when it has seen no change for 15 seconds. A leader that cannot renew stops by itself, about 12 seconds after its last success. These are the defaults of the control plane components.

The gap between 12 and 15 seconds is a safety margin and not a proof. A process that was paused, or an old request still on its way, can act after a new leader has started. The library says so in its first comment. Kubernetes tolerates this, because its controllers do not depend on being alone: their writes are checked by the API server against the current object, and their loops correct what went wrong. If your own controller changes something outside the Kubernetes API, you have to add that protection yourself.

[[11 - Designing Applications for Kubernetes]] introduces the subject from the application's side, with fencing. [[03 - Cluster Architecture]] shows where the elected components run. This file explains the code. It describes Kubernetes v1.38.0. Timings marked as derived are my calculations from the source.

## The Lease object

A Lease belongs to the API group `coordination.k8s.io`, version `v1`, and lives in a namespace. It has a `spec` and no `status`.

```yaml
apiVersion: coordination.k8s.io/v1
kind: Lease
metadata:
  name: kube-scheduler
  namespace: kube-system
spec:
  holderIdentity: cp-1_0c8914f7-0f35-440e-8676-7844977d3a05
  leaseDurationSeconds: 15
  acquireTime: "2026-12-28T09:00:00.000000Z"
  renewTime: "2026-12-28T09:14:32.120000Z"
  leaseTransitions: 4
```

| Field | Meaning | Rule in the API server |
|---|---|---|
| `holderIdentity` | Who holds the Lease. Empty means nobody. | None |
| `leaseDurationSeconds` | How long others must wait before they take it, counted from the last renewal they observed | Greater than 0 |
| `acquireTime` | When the current holder got it | None |
| `renewTime` | When the holder last renewed it | None |
| `leaseTransitions` | How often the holder has changed | 0 or more |
| `strategy` | How a leader is chosen under coordinated leader election | Dropped unless the feature gate is on |
| `preferredHolder` | A better candidate exists, so the holder should give up | The same, and only valid together with `strategy` |

All fields are optional. The types are in `staging/src/k8s.io/api/coordination/v1/types.go`, the rules in `pkg/apis/coordination/validation/validation.go` and `pkg/registry/coordination/lease/strategy.go`.

Two properties of this API carry everything that follows:

- **An update must name the version it is based on.** For Leases, `AllowUnconditionalUpdate` returns `false`: a PUT without `metadata.resourceVersion` is rejected, and one with an old version gets a 409 conflict. If two clients read the same version and both write, exactly one succeeds. This check is called **optimistic concurrency** ([[04 - The Kubernetes API - Objects, Groups and Versions]]).
- **The object is small.** Renewing it costs little, which is why it exists. The original proposal (KEP-589) introduced it because heartbeats in the Node object rewrote more than 15 kB in etcd every 10 seconds for each node, and large clusters reached etcd's size limit.

> [!info] Two different things are called a lease
> etcd has leases of its own: a time-to-live attached to keys, enforced by the etcd server ([[01 - etcd Internals - Raft, MVCC and bbolt]]). A Kubernetes Lease object is an ordinary record. Nothing removes it when its duration has passed.

## Three uses of the same object

| Use | Namespace and name | Written by | Renewed every | Duration | Read by |
|---|---|---|---|---|---|
| Node heartbeat | `kube-node-lease`, the node's name | kubelet | 10 s | 40 s | Node lifecycle controller |
| API server identity | `kube-system`, `apiserver-<hash>` | Each kube-apiserver | 10 s | 3600 s | Other API servers, cleanup, people |
| Leader election | Chosen by the component, for example `kube-system`, `kube-scheduler` | The leader | 2 s | 15 s | The standbys |

The first two share a small renewing loop, `staging/src/k8s.io/component-helpers/apimachinery/lease/controller.go`. It does not compete for anything: each Lease has only one intended writer. The third uses the election code described below.

### Node heartbeats

The kubelet writes its Lease with a duration of `nodeLeaseDurationSeconds` (default 40). It renews after a quarter of that, 10 s, plus up to 4% of random delay. `retryUpdateLease` makes up to five attempts in a row before it waits for the next interval. The Lease has an owner reference to the Node object, so it is cleaned up after the Node is deleted (`pkg/kubelet/util/nodelease.go`).

The node lifecycle controller checks all nodes every 5 s, in `tryUpdateNodeHealth`. It does not compare `renewTime` with its own clock. It asks whether `renewTime` has *moved forward* since it last looked. If so, it notes its own current time as the moment of the last sign of life. When that moment is older than `--node-monitor-grace-period` (50 s), the node's conditions become `Unknown`. An update of the Node's status counts as a sign of life too. The Lease field `leaseDurationSeconds` plays no part in this decision.

- *A wrong clock on the node does not matter.* Only the change counts. One exception follows from the code (derived): if the node's clock jumps *back*, new values of `renewTime` are smaller than the stored one, and renewals do not count until the clock has caught up.
- *A stale cache could condemn healthy nodes.* The controller reads Leases from a local cache. If that cache stops receiving updates, every node looks silent. Since v1.37 the controller therefore reads the Lease directly from the API server before it marks a node as unhealthy. If the direct read shows a newer version, it stops judging nodes until its cache has caught up. The feature gate is `NodeControllerLeaseCircuitBreaker`, beta and on by default.

What happens to the node and its pods afterwards is described in [[05 - Node Lifecycle, Heartbeats and Failure Handling]].

### API server identity

API servers are all active at once, so they need no election. But it is useful to know how many there are and how to reach them. With the feature gate `APIServerIdentity` (beta, on by default since v1.26), each kube-apiserver maintains one Lease:

- **Name:** `apiserver-` plus a hash, computed from the host name and the text `kube-apiserver`. The name stays the same after a restart on the same host. Two API servers with the same host name would collide, so host names must be unique.
- **Holder:** the name plus a new random identifier at each start. A changed holder therefore means a restart.
- **Labels:** `apiserver.kubernetes.io/identity: kube-apiserver` and `kubernetes.io/hostname`.
- **Annotation:** the address at which other API servers reach this one, if `UnknownVersionInteroperabilityProxy` is on (beta, on by default since v1.36). That feature forwards a request to an API server that knows the requested resource ([[01 - The API Server Request Path]]).

On start the server deletes a Lease left by its predecessor and creates a new one. On a clean shutdown it deletes its Lease. After a crash the Lease stays, and a cleanup loop in *every* API server handles it. The loop lists the identity Leases when it starts and then once an hour. It deletes those whose `renewTime` is more than 3600 s old, after reading them again directly (`pkg/controlplane/controller/apiserverleasegc/gc_controller.go`).

So a dead API server's Lease remains for one to two hours. This is intended. KEP-1965 argues that removing the identity of a living server by mistake does more harm than keeping a dead one for a while. To see which servers are alive now, look at the age of `renewTime`, not at the existence of the object.

Unlike the other two uses, this check compares the timestamp in the object with the local clock. A duration of an hour makes ordinary clock errors irrelevant.

## The election algorithm

The code is the package `staging/src/k8s.io/client-go/tools/leaderelection`. kube-controller-manager, kube-scheduler and cloud-controller-manager all use it.

### The parts

- **`LeaderElector`** runs the loop. Its method `Run` blocks until leadership is lost or its context is cancelled. A context is Go's standard way to tell running code to stop.
- **`resourcelock.Interface`** hides where the record is stored. The only remaining implementation is `LeaseLock`. The older locks on Endpoints and ConfigMaps now return an error that asks you to migrate.
- **`LeaderElectionRecord`** is the lock's view of the Lease `spec`, with nearly the same fields.
- **Callbacks:** `OnStartedLeading` starts your work, `OnStoppedLeading` reports the end, `OnNewLeader` reports a change of holder.

Three durations control it:

| Setting | Default in core components | Meaning |
|---|---|---|
| `LeaseDuration` | 15 s | How long a standby must see no change before it takes over |
| `RenewDeadline` | 10 s | How long the leader keeps trying to renew before it gives up |
| `RetryPeriod` | 2 s | The pause between attempts, for leader and standbys |

`NewLeaderElector` refuses combinations that cannot work:

- `LeaseDuration` must be greater than `RenewDeadline`. Otherwise a standby could take over while the leader is still trying.
- `RenewDeadline` must be greater than 1.2 × `RetryPeriod`. Otherwise one missed attempt could end the leadership.
- All three must be positive, both main callbacks must be set, and the identity must not be empty.

The library has no defaults of its own. The values in the table come from the components' configuration.

### Identity

The **identity** is the string that goes into `holderIdentity`. It must be unique among all processes that take part. The core components use the host name, an underscore and a new random UUID, "so that two processes on the same host don't accidentally both become active", as the comment says.

The reason is in the code: the only test for "am I the leader?" is `IsLeader`, which compares the holder's name with its own. A process that finds *its own* name in the Lease does not wait. It renews and leads. With a shared identity, two processes would both lead at once and no error would appear.

A new identity at each start has a price: a restarted leader does not recognise its own old Lease and waits like any other standby.

### One attempt: tryAcquireOrRenew

Leader and standbys call the same function, `tryAcquireOrRenew`:

```mermaid
flowchart TD
  A["Start an attempt"] --> B{"Am I the holder, and is the lease still valid by my clock?"}
  B -- "yes: fast path" --> C["PUT, based on the version I wrote last"]
  C -- "accepted" --> OK["true: I lead"]
  C -- "failed" --> D
  B -- "no" --> D["GET the Lease"]
  D -- "not found" --> E["POST a new Lease"]
  E -- "created" --> OK
  E -- "failed" --> NO["false: try again later"]
  D -- "other error" --> NO
  D -- "found" --> F["If the record changed: remember it and note my own time"]
  F --> G{"Is there another holder whose lease has not run out?"}
  G -- "yes" --> NO
  G -- "no" --> H["PUT with my identity, based on the version just read"]
  H -- "accepted" --> OK
  H -- "conflict or error" --> NO
```

1. **Fast path.** A healthy leader skips the read and sends the update directly, based on the version from its last write. In normal operation a renewal is therefore one request.
2. **Read or create.** If there is no Lease, the process creates it with itself as the holder. If two do so at once, the API server lets one succeed.
3. **Observe.** If the record differs from the one seen before, the process stores it, together with **its own current time**. This is `observedTime`.
4. **Decide.** If there is a different, non-empty holder, and `observedTime` + `leaseDurationSeconds` still lies in the future, the attempt ends.
5. **Take or renew.** Otherwise it writes its own identity. If the holder changes, `leaseTransitions` grows by one and `acquireTime` is set. If the same holder renews, both stay.

Details with consequences:

- **The duration comes from the record**, so from the holder, not from the waiting process's own configuration. After you change `LeaseDuration`, standbys follow the old value until a leader with the new value has written.
- **An empty holder is free at once**, whatever the times say. Release works through this.
- **A new process starts with a full wait.** `observedTime` is set when it first reads the Lease. It waits 15 s from then on, even if `renewTime` is a day old. The timestamp cannot be trusted, so it does not shorten the wait.
- **Whole seconds.** The duration is stored in whole seconds, and the record comparison has a resolution of one second. Do not use a `RetryPeriod` below a second.

### The standby loop: acquire

`acquire` calls the function above until it returns `true`. Between two attempts it waits `RetryPeriod` plus a random extra of up to 1.2 × `RetryPeriod`. With 2 s this is **2 to 4.4 s**, plus the duration of the request. The random part, called jitter, keeps the standbys from all trying at the same moment. Standbys poll. They do not open a watch, although one documentation page describes them that way.

### The leader loop: renew

After an acquisition the elector starts `OnStartedLeading` in the background and enters `renew`:

1. Wait `RetryPeriod`, without jitter.
2. Start a round with a deadline of `RenewDeadline`. Try at once, then every `RetryPeriod`, until one attempt succeeds.
3. After a success, go back to 1. If the deadline passes, stop.

The 10 s begin when the round begins, not at the last success. Counted from the last success, the leader gives up after `RetryPeriod` + `RenewDeadline` = **12 s**.

When `Run` ends, the order is: release the Lease (if configured), cancel the context given to `OnStartedLeading`, call `OnStoppedLeading`. In the core components `OnStoppedLeading` normally ends the process. This is crude but strong. No goroutine (Go's lightweight thread) can continue in a process that no longer exists.

> [!warning] Losing the Lease to somebody else does not stop the leader at once
> A failed attempt is just "false", whatever the reason. If the leader reads the Lease and finds *another holder*, `renew` still continues its round until the deadline. During that time the work goes on, for up to 10 s, next to the new leader (derived from `renew` in `leaderelection.go`). This happens after a long pause, or when somebody deletes or edits the Lease. The alpha recovery mode below is the exception: it stops at the first sight of another holder.

### Release: a clean handover

With `ReleaseOnCancel: true`, `release` runs after the loop. It reads the Lease, checks that it is still the holder, and writes an empty `holderIdentity` with a duration of 1 s. The next attempt of any standby then succeeds immediately. It repeats the attempt on a conflict and stops after at most `RenewDeadline`.

The library demands that all work protected by the Lease has ended *before* you cancel the context. The release does not wait for your workers.

> [!warning] Release also runs after a failed renewal, and it takes time
> When the deadline has passed, `renew` first tries to release, and only then does `Run` cancel the workers and call `OnStoppedLeading`. If packets are silently lost, this attempt waits for the client timeout: 5 s with `NewFromKubeconfig`, which uses half of `RenewDeadline`. The workers may then run until 12 + 5 = 17 s after the last success, while a standby can take over from 15 s on. If connections are refused at once, there is no such delay. This is derived from `renew`, `release` and `Run`, and it concerns every elector with `ReleaseOnCancel`, including kube-scheduler.

### Health check

An elector could hang, for example in a deadlock, without ending its process. `HealthzAdaptor` covers this. Its check fails if this process considers itself the leader but has not observed a renewal for `LeaseDuration` plus a tolerance. The core components use 20 s, so it fails after 35 s. For standbys it always passes.

It only helps if something acts on it. kubeadm's liveness probe for kube-controller-manager uses `/healthz`, which contains the check. Its liveness probe for kube-scheduler uses `/livez`, for which the scheduler registers no checks. There the election check appears in `/healthz` and `/readyz` only, so a failure makes the pod not ready but does not restart it (`cmd/kube-scheduler/app/server.go`, `cmd/kubeadm/app/phases/controlplane/manifests.go`).

## Clocks: what observed time means

A naive design would compare `renewTime` + duration with the current time. If a standby's clock were 20 s ahead, it would see every Lease as expired and take over from a healthy leader.

client-go avoids this. A standby never interprets the leader's timestamps. It only notices that the record has *changed*, and measures the time since then with its own clock. The package comment puts it this way: the implementation "is tolerant to arbitrary clock skew, but is not tolerant to arbitrary clock skew rate". **Skew** means that two clocks show different times. **Skew rate** means that they run at different speeds.

- *Different times are harmless.* They only make `renewTime` misleading for people who read it.
- *Corrections of the local clock are harmless too.* Go's time values also carry a reading of the monotonic clock, which only runs forward, and comparisons within a process use it (Go documentation, package `time`).
- *Different speeds matter.* The scheme works only if the leader's 12 s pass before the standby's 15 s.

The comment suggests choosing the ratio of `LeaseDuration` to `RenewDeadline` according to the difference in speed that you want to tolerate, here 15 / 10 = 1.5. If you include the 2 s before the round starts, the ratio is 15 / 12 = 1.25 (derived).

Real clocks do not differ by 25%. A *paused process* does. A frozen virtual machine, a process without CPU time or a very long garbage collection is a clock that stands still, and no ratio is large enough for that. Go's documentation adds that on some systems the monotonic clock stops while the computer sleeps. After waking, such a leader may even still consider its lease valid. Its next renewal is then rejected, because the version has changed, but its workers are already running again.

## Why this is not a guarantee, and what protects the cluster

The first lines of the package say: "This implementation does not guarantee that only one client is acting as a leader (a.k.a. fencing)." An election decides who *should* act. It cannot stop anyone from acting. These are the ways to get two active leaders:

| Cause | What happens |
|---|---|
| The leader is paused and then continues | It works until its loop notices and its deadline ends |
| A write is already on its way | The request is processed after the sender has lost the Lease or has exited |
| Workers ignore the cancelled context | They continue after `OnStoppedLeading`, if the process does not exit |
| The Lease is released before the work has ended | The next leader starts at once |
| Somebody deletes or edits the Lease | A standby takes it. The old leader goes on for up to about 12 s |
| Two processes use the same identity | Both believe that they are the holder |

A check of `IsLeader()` before each write does not close the gap. The method only compares names in the last observed record and ignores its age. And the process can be paused between the check and the write.

### What the built-in controllers rely on

The core components survive two leaders because of how they write:

1. **Conditional updates.** An update based on an old object fails with a conflict. A former leader with a stale view loses against the newer write.
2. **State checks in the API server.** Binding a Pod to a node fails if the Pod already has one: "pod %v is already assigned to node %q" (`pkg/registry/core/pod/storage/storage.go`). Two schedulers can choose different nodes for one Pod, but only one choice is stored.
3. **Names that follow from the content.** The Deployment controller names a ReplicaSet after a hash of its template, and the CronJob controller derives a Job's name from the scheduled time. A second leader that creates the same thing gets "already exists".
4. **Deletion of one exact object.** The garbage collector sends the UID with a delete, so it cannot remove a new object that has the same name.
5. **Reconciliation.** Pods of a ReplicaSet have random names, so two leaders *can* create too many. The next pass counts them and deletes the surplus.

Points 1 to 4 prevent wrong writes. Point 5 repairs what gets through. Together they turn an overlap into some wasted work and, at worst, a short deviation. [[01 - Controllers, Informers and the Reconciliation Loop]] explains this style. So for these components the election is mostly about *efficiency*: it keeps several copies from doing the same work and running into each other's conflicts.

This does not hold for effects outside the API server. A cloud API, a database or an e-mail server knows nothing about `resourceVersion`. There you need idempotent calls or a fencing token ([[11 - Designing Applications for Kubernetes]]).

> [!warning] leaseTransitions is a weak fencing token
> It starts again at 0 if the Lease is deleted and created anew. It does not grow if a process with the same identity takes the Lease again. It also does not grow under coordinated leader election (derived from `tryCoordinatedRenew`). A counter in the target system is safer.

## The core components and their settings

| | kube-controller-manager | kube-scheduler | cloud-controller-manager |
|---|---|---|---|
| Lease, in `kube-system` | `kube-controller-manager` | `kube-scheduler` | `cloud-controller-manager` |
| `--leader-elect` | `true` | `true` | `true` |
| Durations | 15 s, 10 s, 2 s | 15 s, 10 s, 2 s | 15 s, 10 s, 2 s |
| Releases on a clean stop | Only with a feature gate | Yes | No |
| Lost the Lease | Exits | Exits | Exits |
| Recovery mode (alpha) | Yes | No | Its elector uses it, but the process still exits |
| Coordinated election | With the gate | With the gate | No |

The cloud-controller-manager column describes the shared library `k8s.io/cloud-provider`. A provider that builds its own program may choose differently.

The flags are `--leader-elect-lease-duration`, `--leader-elect-renew-deadline` and `--leader-elect-retry-period`. Further flags set the name and the namespace of the Lease. `--leader-elect-resource-lock` accepts only `leases`. The scheduler reads the same values from `leaderElection` in its configuration file.

kube-controller-manager can use a second Lease during a *leader migration*, when controllers move to the cloud-controller-manager. See [[04 - The Built-in Controllers and the Cloud Controller Manager]].

### Release on exit in kube-controller-manager

By default a SIGTERM ends kube-controller-manager directly. It installs no handler for the signal, so it releases nothing, and a clean restart costs as much time as a crash. The feature gate `ControllerManagerReleaseLeaderElectionLockOnExit` (alpha since v1.36, off) changes this: the signal cancels the context, and the Lease is released.

The proposal (KEP-5366) requires that the release happens only after all controllers have returned. In v1.38.0 the same cancellation stops the controllers *and* starts the release. A standby can therefore take over while the last controllers are still finishing. The process exits soon after the release, which keeps the overlap short. kube-scheduler has the same order. For both, the protections listed above make it acceptable.

### Leader election recovery

A short outage of the API server or etcd has an unpleasant effect. No leader can renew, so all leaders exit. After the outage they restart, wait for a Lease and load their caches again, just when the API server is recovering. `LeaderElectionRecovery` (KEP-6361, alpha and off, new in v1.38) avoids the restart.

- **The write gate.** The clients of all controllers go through a filter in the HTTP layer (`writegate.go`). While the process is not the leader, only GET, HEAD, OPTIONS and TRACE pass. Everything else fails with `ErrWriteGateClosed`, and writes in flight are cancelled. Watches are GET requests, so the caches stay warm. The client for the Lease is not filtered.
- **At the deadline** the gate closes and `OnStoppedLeading` is called, but the process stays. It tries to renew every 2 s.
- **If a renewal succeeds**, the gate opens and work resumes.
- **If the Lease has another holder or was deleted**, the process exits. In this mode a former leader never *acquires* the Lease, it only renews one that it still holds. The first observation is enough, without waiting for a deadline.

`--leader-elect-recovery-deadline` limits the time spent trying (at least 1 s; 0, the default, means no limit). It matters in one bad case: renewals that reach etcd, but whose answers arrive too late. Each one restarts the standbys' wait while the gate stays closed. Then nobody leads until the answers are fast again or the limit ends it.

Cancelling a write in flight does not undo it. The API server may have stored it already. The gate narrows the window but is not a fencing token either.

Recovery cannot be combined with coordinated leader election. With both gates on, kube-controller-manager ignores recovery and logs this.

## Coordinated leader election

### The problem

In the normal election the fastest process wins, whatever its version. During an upgrade this can break the version skew policy, which demands that controller managers and schedulers are not newer than any API server they may talk to. KEP-4355 estimates a chance of about 25% for this in a node-by-node upgrade of three control plane nodes, and calls it almost certain in a rollback.

### The mechanism

Coordinated leader election separates candidacy from the decision. A controller inside kube-apiserver chooses, and the candidates only obey.

1. Each instance creates a **LeaseCandidate** in `kube-system`. Its `spec` contains `leaseName`, `binaryVersion`, `emulationVersion`, `strategy`, `renewTime` and `pingTime`. The *emulation version* is the version whose behaviour a newer binary imitates. The object's name is also the instance's identity.
2. When an election is needed, the controller sets `pingTime` on the candidates. A living candidate answers by updating `renewTime`. The controller waits about 5 s.
3. Among those that answered in the last 5 s it chooses according to the strategy, and **writes the winner into the Lease**, with a duration of 5 s.
4. The winner finds its name at its next attempt. It renews with its own 15 s from then on.
5. If a better candidate appears later, the controller writes its name into `preferredHolder`. The leader sees this, stops renewing and gives up at its deadline. After the Lease has expired, the controller assigns it again.

The only built-in strategy is `OldestEmulationVersion`: lowest emulation version first, then lowest binary version, then the oldest object. If candidates name different strategies, the one with the highest binary version decides. A strategy with a prefix such as `example.com/custom` is allowed. The controller then leaves the choice to somebody else.

The controller runs in only one API server at a time. It is elected in the classic way through the Lease `leader-election-controller`. An election is also forced when a candidate has not renewed for 15 minutes, and candidates silent for 30 minutes are removed (`pkg/controlplane/controller/leaderelection/`).

### What is different for you

- **A handover is not seamless.** The old leader keeps working until its deadline, and the Lease is reassigned only after it has expired.
- **Clocks matter more.** The controller compares `renewTime` with the API server's own clock (`isLeaseExpired`). The "arbitrary clock skew" of the classic algorithm does not apply to this step.
- **The metric changes its meaning.** `leader_election_slowpath_total` grows with every renewal, because this mode has no fast path.

### State in v1.38

The feature gate `CoordinatedLeaderElection` is beta since v1.33 and **off by default**. The API `coordination.k8s.io/v1beta1`, which contains LeaseCandidate, is not served by default either. You need both `--feature-gates=CoordinatedLeaderElection=true` and `--runtime-config=coordination.k8s.io/v1beta1=true` on kube-apiserver. The components have to set the gate as well. The proposal also describes a `priority` field for candidates, which does not exist in v1.38.0.

> [!warning] Enable it on the API servers first
> A component with the gate on never takes a Lease by itself. It waits until the controller in the API server writes its name (`tryCoordinatedRenew`). If the gate or the API version is missing on the API servers, and no other instance uses the classic election, *nobody* leads (derived). Switch it on in all API servers first, then in the components. Switch it off in the reverse order.

## Using leader election in your own controller

### Decide what it is for

If two leaders would only waste work, the election is enough. If two leaders could damage something, the election is an optimisation, and the protection has to be at the place of the write.

### The Lease and its permissions

The library creates the Lease if it is missing. RBAC (role-based access control) cannot limit `create` to a certain name, because the name may not be known when the request is authorized. So `create` on `leases` allows your controller to create any Lease in the namespace.

You can avoid the permission by delivering the Lease yourself:

```yaml
apiVersion: coordination.k8s.io/v1
kind: Lease
metadata:
  name: invoice-controller
  namespace: shop
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: invoice-controller-leader
  namespace: shop
rules:
  - apiGroups: ["coordination.k8s.io"]
    resources: ["leases"]
    resourceNames: ["invoice-controller"]
    verbs: ["get", "update"]
```

An empty `spec` has no holder, so the first candidate takes it immediately (derived from step 4 of the algorithm). Leave `spec` out of the manifest, so that your deployment tool does not compete with the leader for its fields. The drawback: if somebody deletes the Lease, no leader is elected until it is delivered again. If you prefer that the controller can create it, add a separate rule with only `create`, without `resourceNames`. Events about elections are optional. If you pass an event recorder, it needs permission to create Events.

- **Namespace.** Use the controller's own namespace. Leases in two namespaces are two independent elections. If your controller acts on the whole cluster and somebody installs it a second time elsewhere, both copies lead.
- **Name.** Choose one that clearly belongs to the product. If it can be installed twice in one namespace, make the name unique for each installation.
- **Who else may write it?** The default roles `edit` and `admin` include writing Leases. Whoever has them in this namespace can take the leadership or block it.

### Priority in the API server

API Priority and Fairness divides the API server's capacity among classes of requests, so that one client cannot crowd out the rest ([[04 - API Priority and Fairness]]). The suggested FlowSchema `system-leader-election` gives election traffic its own level. It covers only the controller manager, the scheduler and service accounts in `kube-system`. A controller in another namespace falls into `workload-low`, together with all other workloads. Under load its renewals wait behind their lists, and it loses its Lease exactly when the cluster is busy.

An administrator can add it to the protected level:

```yaml
apiVersion: flowcontrol.apiserver.k8s.io/v1
kind: FlowSchema
metadata:
  name: invoice-controller-leader-election
spec:
  matchingPrecedence: 110
  priorityLevelConfiguration:
    name: leader-election
  distinguisherMethod:
    type: ByUser
  rules:
    - subjects:
        - kind: ServiceAccount
          serviceAccount:
            name: invoice-controller
            namespace: shop
      resourceRules:
        - verbs: ["get", "create", "update"]
          apiGroups: ["coordination.k8s.io"]
          resources: ["leases"]
          namespaces: ["shop"]
```

Do this only for controllers that you trust. The level is small, and the control plane's own elections share it.

Also give the elector its **own client**. `NewFromKubeconfig` creates one, normally with a separate rate limit, and with a timeout of half of `RenewDeadline`. If you build a `LeaseLock` around the controller's normal client, renewals compete with your own requests for the client's rate limit, and there may be no timeout.

### Choose the durations

| Quantity | Formula (without request times) | 15 / 10 / 2 | 60 / 15 / 5 |
|---|---|---|---|
| Leader gives up after | `RetryPeriod` + `RenewDeadline` | 12 s | 20 s |
| Earliest takeover | `LeaseDuration` | 15 s | 60 s |
| Latest takeover | `LeaseDuration` + 2 × 2.2 × `RetryPeriod` | 23.8 s | 82 s |
| Margin | Earliest takeover minus giving up | 3 s | 40 s |
| Renewals per day | 86,400 / `RetryPeriod` | 43,200 | 17,280 |

The last column shows the values from the client-go example program. It prefers a large margin to a fast failover.

**Rule of thumb** (from the release behaviour above): if you use `ReleaseOnCancel`, make `LeaseDuration` greater than `RetryPeriod` + `RenewDeadline` + *twice* the client timeout: once for the last answer that arrived late, once for the attempt to release. With 10 s, 2 s and a timeout of 5 s that is more than 22 s, for example 25 s. Test it by dropping the leader's packets silently, and compare the time of its last write with the time of the takeover.

### Lose leadership properly

1. **Exit the process in `OnStoppedLeading`.** This is what the core components do. Restarting inside the process is possible only if you can prove that every goroutine has ended.
2. **On SIGTERM, stop the workers first.** Wait until they have finished. Then cancel the elector's context, so that the Lease is released. The two need *separate* contexts. If one signal cancels both, the release races with your workers.
3. **Set `terminationGracePeriodSeconds`** longer than both steps together. If the process is killed before the release, the takeover takes as long as after a crash.
4. **Do not assume that you ever led.** `OnStoppedLeading` is also called if the elector is stopped before it first acquired the Lease.
5. **Pass the context on** to every API call, so that work stops with the leadership.

Let standbys report ready, or a rollout with several replicas never completes. Standbys can fill their caches in advance to shorten the failover. The scheduler does so by default.

## Worked examples

> [!info] How these examples were made
> All are illustrative calculations with the defaults 15 s, 10 s and 2 s, derived from `leaderelection.go` and the package `wait`. Nothing was run. Time 0 is the leader's last successful renewal. Request times are left out unless mentioned.

### Example 1: steady state

The leader sends one PUT every 2 s: 30 per minute, 43,200 per day, each one a write in etcd. A standby sends one GET every 2 to 4.4 s, 3.2 s on average, so about 19 per minute. For three elected components with two standbys each, that is 1.5 writes and 6 / 3.2 = about 1.9 reads per second.

For comparison, 5,000 nodes that renew every 10 s cause 500 writes per second. Elections do not load a cluster, node heartbeats do.

### Example 2: the leader crashes

| Case | Standby sees the last renewal | Standby's wait ends | It attempts |
|---|---|---|---|
| Fastest | At 0 s | 15 s | 15 s |
| Slowest | At 4.4 s, because it had just read before the renewal | 19.4 s | 23.8 s, because it had just tried before 19.4 s |

So the takeover comes **15 to 23.8 s after the last renewal**. The crash itself happens 0 to 2 s after that renewal. Measured from the crash, the range is **13 to 23.8 s**. With more standbys the fastest one wins, so the worst case becomes less likely.

Then the new leader has to start its work. The controller manager still has to fill its caches at this point, which takes longer in a large cluster.

### Example 3: the leader is cut off but still running

```mermaid
sequenceDiagram
  participant A as "Leader A"
  participant S as "API server"
  participant B as "Standby B"
  A->>S: "PUT Lease, accepted (0 s)"
  B->>S: "GET Lease, sees the change (0 to 4.4 s)"
  Note over A: "network lost"
  A--xS: "round of attempts begins (2 s)"
  Note over A: "deadline: stops (12 s)"
  B->>S: "PUT Lease with holder B (15 to 23.8 s)"
  Note over B: "leads"
```

The margin is at least 15 - 12 = 3 s. It shrinks with the delay *d* of the last answer: A counts from the moment the answer *arrived*, but B can count from the moment the change was *stored*. The margin is 3 s - *d*. With a client timeout of 5 s, an answer may take almost 5 s and still count, so in the extreme case the leaders overlap by about 2 s.

How often A tries depends on the kind of failure. If connections are refused, it tries about every 2 s. If packets vanish, the PUT waits 5 s for its timeout and the following GET another 5 s, and the whole deadline is used up by one attempt.

If a renewal reaches the API server but its answer is lost, the takeover is only delayed. B sees the change and starts its wait again.

### Example 4: the leader is frozen for 30 s

A freezes at 1 s and wakes up at 31 s. B has been leading since 15 to 23.8 s.

| Time | A |
|---|---|
| 31 s | Its workers continue where they stopped. The timer for the renewal is overdue and fires. A **new** round with a new 10 s deadline begins. |
| 31 s | Its lease is no longer valid by its own clock, so it skips the fast path and reads. It finds B. The attempt returns `false`. |
| 33 to 39 s | It tries again and gets the same result. |
| 41 s | The deadline passes. A exits. |

A and B were both active from 31 to 41 s, although every clock was right and the network worked. With leader election recovery, A would close its write gate at its first read, right after 31 s. But a worker can still send a write in the moment before.

### Example 5: a graceful stop

| Component | Action | Next leader after the stop |
|---|---|---|
| kube-scheduler | Empties the holder | 0 to 4.4 s, plus request times |
| kube-controller-manager, default | Is ended by the signal, no release | 13 to 23.8 s, as after a crash |
| kube-controller-manager with the release gate | Empties the holder | 0 to 4.4 s, plus request times |

In an upgrade that restarts the controller manager on three nodes, the difference is up to about 20 s for each time the leader is restarted.

### Example 6: all copies restart at once

After a power failure all three schedulers start again. The Lease still names an old identity. Each scheduler reads it, sees a record that is new *to it*, and waits 15 s. One takes over between 15 and 19.4 s after its first read. Until then no Pod is scheduled, although three healthy schedulers are running and `renewTime` is minutes old.

## Good practice

- **Keep the default durations** unless you have measured a reason to change them. **Documented** (package comment): watch the rate of leader changes, and increase `RetryPeriod` and `LeaseDuration` until it is stable and low. Longer values tolerate more latency but make failover slower.
- **Never delete a Lease to force a failover.** Stop the leader instead. After a deletion a standby can lead at once, while the old leader works on for up to 2 + 10 = 12 s. *Derived.*
- **Design for two leaders.** Test by pausing the leader's process for longer than `LeaseDuration` and letting it continue. **Rule of thumb**, because no setting covers this case.
- **Do not put the elector and heavy work on one starved CPU.** If the container is throttled, renewals are late. **Rule of thumb:** compare throttling metrics with the times of leader changes.
- **Alert on the absence of a leader**, not only on dead processes. All copies can be healthy while none of them leads.
- **Keep clocks synchronised.** **Documented** as highly recommended, although not required. It also keeps `renewTime` readable, and coordinated leader election depends on it.
- **Do not run an election with one replica just for safety.** A rolling update does start a second pod for a moment, and then the election helps. But each crash costs a full wait of 15 s.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Leader exits with `leaderelection lost` or `Leaderelection lost`, several times a day | Slow API server or etcd, CPU throttling, renewals waiting in priority and fairness | Find the slow part first. Then consider longer durations |
| All elected components restart together | The API server or etcd was unreachable for more than 10 s | Repair the control plane. The recovery gate would soften this, but it is alpha |
| No leader, and `forbidden` in the logs | The Role lacks `get`, `update` or `create`, or names another Lease | Correct the Role |
| No leader, Lease missing, no permission to create | Somebody deleted a Lease that you deliver yourself | Apply the manifest again |
| No leader after enabling coordinated election | The gate or `v1beta1` is missing on the API servers | Enable both there, or switch the gate off in the component |
| Two copies work, one Lease, no change of holder | The same identity in both | Use a unique identity for each process |
| Two copies work, two Leases | Installed in two namespaces or with two names | One installation, or separate areas of work |
| Program ends with a panic at start | `RunOrDie` with invalid durations, for example `LeaseDuration` not above `RenewDeadline` | Correct the values |
| Work is done twice after a node was suspended | A paused leader continued | Idempotent work or fencing |
| A new leader needs far more than 24 s to act | Its caches are loading, or its own start is slow | Fill caches on standbys, measure the start |
| Rollout of the controller hangs | Standbys report not ready | Readiness must not depend on leadership |
| Nodes become `Unknown`, although the kubelet runs | Its Lease updates do not arrive | See [[05 - Node Lifecycle, Heartbeats and Failure Handling]] |

## Debugging

Start with the object:

```bash
kubectl -n kube-system get lease
kubectl -n kube-system get lease kube-controller-manager -o yaml
kubectl -n kube-system get events --field-selector involvedObject.kind=Lease
kubectl -n kube-system get lease -l apiserver.kubernetes.io/identity=kube-apiserver
```

| Question | Where to look |
|---|---|
| Who leads? | `spec.holderIdentity`. For core components it starts with the host name |
| Is the leader healthy? | `spec.renewTime`. With the defaults it should be only a few seconds old. An age of 5 s or more means that attempts have failed or were slow, unless your clock differs |
| How stable is it? | `spec.leaseTransitions`, compared over time. `acquireTime` shows the last change |
| Was it released or did it expire? | Released: empty holder and `leaseDurationSeconds: 1`, until the next leader writes |
| Does the process know? | Metric `leader_election_master_status`: 1 on the leader, 0 on standbys, grouped by `name` (alpha) |
| Do renewals fail now and then? | Metric `leader_election_slowpath_total` (alpha). It grows when the fast path did not work |

Events on the Lease have the reason `LeaderElection` and a text such as `<identity> became leader` or `<identity> stopped leading`.

In the logs, `Attempting to acquire leader lease...` without a following `Successfully acquired lease` is the normal state of a standby. `Failed to renew lease` marks the end of a leader's deadline. At higher verbosity (`-v=4`), `Lease is held by and has not yet expired` names the holder that a standby is waiting for.

For a leader that keeps losing its Lease, follow the path of one renewal: CPU time for the process, the client's own rate limit, the network or load balancer, priority and fairness, admission webhooks that match Leases, and the write to etcd. A webhook that intercepts Leases deserves special attention. If it is slow or down, no one can renew.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| Single leader | Leases "ensure only one instance of a component is running at any given time" ("Leases"). Only one instance performs control tasks at a time ("Coordinated Leader Election") | The package does not guarantee a single acting leader (`leaderelection.go`) | Do not build data safety on an election |
| Expiry | A Lease has expired when the current time is later than `renewTime` + `leaseDurationSeconds` ("Coordinated Leader Election") | client-go measures from its own observation. Only the coordinated election controller compares with `renewTime` | An old `renewTime` does not shorten the wait of a new process |
| How standbys follow the Lease | They watch the Lease or read it periodically ("Coordinated Leader Election") | They poll every 2 to 4.4 s (`acquire`) | A release is noticed after up to 4.4 s, not instantly |
| Renewal interval | For example `leaseDurationSeconds` ÷ 2 (same page) | `RetryPeriod`, 2 s by default (`renew`) | A Lease that is 7 s old already signals a problem |
| Who chooses under coordinated election | The remaining candidates compete after an expiry (same page) | The controller in kube-apiserver writes the holder (`reconcileElectionStep`) | Without that controller nobody is elected |
| `--leader-elect-renew-deadline` | "The interval between attempts" to renew (component references) | The total time for a round of attempts. The interval is the retry period (`renew`) | Do not lower it to make renewals more frequent |
| `--leader-elect-lease-duration` | Effectively the maximum time that a leader can be stopped before it is replaced (component references) | It is the minimum wait. Polling adds up to 8.8 s (`acquire`) | Plan with about 24 s, not 15 s |
| Node heartbeats | The control plane uses the timestamp in `renewTime` to determine availability ("Leases") | The controller uses its own time at which it saw `renewTime` grow (`tryUpdateNodeHealth`) | Skewed node clocks are harmless, a clock that jumps back is not |
| API server restart | A new instance with the same host name takes over the existing Lease ("Leases") | It deletes the old Lease and creates a new one (`Start` in `component-helpers/apimachinery/lease/controller.go`) | The object's age shows the time since the last start |
| Cleanup of identity Leases | Deleted "by new kube-apiservers after 1 hour" ("Leases") | Every API server checks hourly for Leases expired for longer than 3600 s | A dead server's Lease stays for one to two hours |
| Release after the controllers have ended | Only after all controller goroutines have returned (KEP-5366) | Release and controller shutdown start together (`controllermanager.go`) | A short overlap is possible with this alpha gate |

## Checklist

- [ ] Each process has a unique identity.
- [ ] The Lease is in the controller's namespace, and its name belongs to the product.
- [ ] The Role allows `get` and `update` only on this Lease. `create` is separate or not granted.
- [ ] The elector has its own client with a timeout below `RenewDeadline`.
- [ ] The durations give a positive margin, including the client timeout if `ReleaseOnCancel` is on.
- [ ] Loss of leadership ends the process.
- [ ] On SIGTERM the workers end before the release.
- [ ] Writes to systems outside the API are idempotent or fenced.
- [ ] Standbys report ready.
- [ ] There is an alert for "no leader" and for frequent changes of the leader.
- [ ] A paused leader has been tested, not only a crashed one.
- [ ] No admission webhook intercepts Leases.

## Try it yourself

You need a throwaway cluster that you can afford to break, with at least two control plane nodes for the first exercise.

1. **Measure a failover.** Goal: compare theory and practice. Record the scheduler's Lease once a second. Stop the leading scheduler cleanly, and later end one abruptly. Observe the holder and `leaseTransitions`, and compare the gaps with examples 2 and 5.
2. **Two leaders.** Goal: see that an election is not a lock. Run two replicas of a small elected program that writes its name and the time to a shared log. Pause the leader for 30 s and let it continue. Observe how long both names appear.
3. **Delete the Lease.** Goal: see why this is not a failover method. Delete the Lease of the same program several times. Observe who gets it, what happens to `leaseTransitions`, and whether both write for a while.

## Sources

Documentation (kubernetes.io, state of 2026-12-27):

- "Leases", /docs/concepts/architecture/leases/
- "Coordinated Leader Election", /docs/concepts/cluster-administration/coordinated-leader-election/
- "Nodes", /docs/concepts/architecture/nodes/ (heartbeats)
- "Using RBAC Authorization", /docs/reference/access-authn-authz/rbac/ (`resourceNames` and `create`)
- "API Priority and Fairness", /docs/concepts/cluster-administration/flow-control/
- "kube-controller-manager", "kube-scheduler" and "kube-apiserver", under /docs/reference/command-line-tools-reference/
- "Kubernetes Metrics Reference", /docs/reference/instrumentation/metrics/
- Feature gate pages, under /docs/reference/command-line-tools-reference/feature-gates/

Enhancement proposals (the GitHub repository `kubernetes/enhancements`):

- KEP-589 "Efficient Node Heartbeats"
- KEP-1965 "kube-apiserver identity"
- KEP-4355 "Coordinated Leader Election"
- KEP-5366 "Graceful Leader Transition"
- KEP-6361 "Leader Election Recovery"

Source code (the GitHub repository `kubernetes/kubernetes` at tag v1.38.0):

- `staging/src/k8s.io/client-go/tools/leaderelection/`: `leaderelection.go`, `writegate.go`, `healthzadaptor.go`, `leasecandidate.go`, `metrics.go`, `resourcelock/interface.go`, `resourcelock/leaselock.go`
- `staging/src/k8s.io/client-go/examples/leader-election/main.go`
- `staging/src/k8s.io/apimachinery/pkg/util/wait/`: `backoff.go`, `loop.go`, `poll.go`, `wait.go`
- `staging/src/k8s.io/api/coordination/v1/types.go`, `v1beta1/types.go`
- `pkg/apis/coordination/validation/validation.go`, `pkg/registry/coordination/lease/strategy.go`, `pkg/registry/coordination/rest/storage_coordination.go`
- `staging/src/k8s.io/component-helpers/apimachinery/lease/controller.go`, `pkg/kubelet/kubelet.go`, `pkg/kubelet/util/nodelease.go`
- `pkg/controller/nodelifecycle/node_lifecycle_controller.go`, `pkg/controller/nodelifecycle/config/v1alpha1/defaults.go`
- `pkg/controlplane/apiserver/server.go`, `pkg/controlplane/controller/apiserverleasegc/gc_controller.go`, `pkg/controlplane/controller/leaderelection/`
- `staging/src/k8s.io/component-base/config/v1alpha1/defaults.go`, `staging/src/k8s.io/component-base/config/options/leaderelectionconfig.go`
- `cmd/kube-controller-manager/app/controllermanager.go`, `cmd/kube-scheduler/app/server.go`, `cmd/kube-scheduler/app/options/options.go`, `staging/src/k8s.io/cloud-provider/app/controllermanager.go`
- `cmd/kubeadm/app/phases/controlplane/manifests.go`
- `staging/src/k8s.io/controller-manager/pkg/features/kube_features.go`, `test/compatibility_lifecycle/reference/versioned_feature_list.yaml`
- `staging/src/k8s.io/apiserver/pkg/apis/flowcontrol/bootstrap/default.go`, `plugin/pkg/auth/authorizer/rbac/bootstrappolicy/policy.go`
- `pkg/registry/core/pod/storage/storage.go`, `pkg/controller/deployment/sync.go`, `pkg/controller/cronjob/cronjob_controllerv2.go`, `pkg/controller/garbagecollector/operations.go`, `pkg/controller/controller_utils.go`

Other: Go documentation, package `time`, section "Monotonic Clocks", https://pkg.go.dev/time (go1.27.5, read 2026-12-28).

## Self-check questions

1. A Lease has a `renewTime` that is ten minutes old. A new standby starts. When can it take the Lease, and why not at once?
2. Why does the leader give up after 12 s and not after 10 s?
3. The standby's clock is one hour ahead. What happens?
4. A leader wakes up after a pause of 30 s. The network is fine. Why does it not stop immediately?
5. Two schedulers are active for a few seconds. What prevents a Pod from being bound to two nodes?
6. Your controller runs in the namespace `shop` and loses its Lease whenever the cluster is busy. Name two likely causes.
7. Why is it wrong to stop the workers and the elector with the same context when `ReleaseOnCancel` is on?
8. You enable `CoordinatedLeaderElection` only on kube-controller-manager, on all nodes. What happens?

> [!success]- Answers
> 1. After 15 s, at its next attempt, so at most 19.4 s after its first read. It does not trust the timestamp. The full duration counts from the moment at which it first saw the record. If the holder is empty, it can take the Lease at once.
> 2. After a success it first waits the retry period of 2 s. Only then does the round with the 10 s deadline begin.
> 3. Nothing. The standby measures the time since its own last observation. Only a clock that runs at a different *speed* would matter.
> 4. The overdue renewal starts a new round with a new deadline. Finding another holder is only a failed attempt. It continues to try until the 10 s are over. The alpha recovery mode stops at the first observation.
> 5. The API server. A binding is refused if the Pod already has a node.
> 6. Its Lease requests go through the priority level `workload-low`, behind other workloads. Or the elector shares the rate limit of the controller's client. CPU throttling is a third.
> 7. The release then starts while the workers are still finishing. A standby can take over at its next attempt, and both work at the same time.
> 8. The instances wait for the election controller in the API server, which does not run. Nobody takes the Lease, and no controller works.

**Next:** [[03 - Object Lifecycle - Finalizers, Owner References and Garbage Collection]]
