#kubernetes #internals #operations

# API Priority and Fairness

> [!abstract] What you will learn
> - Why two simple counters were not enough to protect the API server, and what replaced them.
> - How a request is classified by a FlowSchema, sent to a priority level, and placed in a queue.
> - What a seat is, and how the server guesses the cost of a list, a watch and a write before running it.
> - How shuffle sharding and fair queuing keep one noisy client from hurting the others, with the probabilities worked out.
> - How the seats of an idle level move to a busy one every 10 seconds, and why an idle level has a different limit than you may expect.
> - The exact default objects in v1.38.0, and how many seats each level gets.
> - How to find out which level is rejecting requests and who causes it, and how to isolate that client.
> - The failure modes: wide requests, webhook recursion, health checks, dangling references and overwritten settings.

## Summary

The API server can run only so many requests at once before it runs out of CPU or memory. **API Priority and Fairness** (APF) decides which requests run now, which wait, and which are refused with HTTP 429 "Too Many Requests". It is one filter in the handler chain. It runs after authentication and impersonation and before authorization ([[01 - The API Server Request Path]]). It has been stable since v1.29 and is on by default.

It works in five steps:

1. **Classify.** The request is compared with a sorted list of **FlowSchema** objects. The first match decides its **priority level** and its **flow**.
2. **Estimate.** The server guesses how much work the request is, in **seats**. A normal request takes one seat. A big list takes more.
3. **Queue.** Each priority level has its own set of queues. The flow decides which few queues the request may use.
4. **Dispatch.** Each level has a limit on occupied seats. When seats are free, the level picks the queue that has had the least service so far.
5. **Release.** When the request ends, its seats become free, sometimes a little later.

Two ideas do the work. **Priority levels** isolate groups of clients from each other: a flood of requests from pods cannot take the seats of the kubelets. **Fair queuing** isolates the clients inside one level: a broken controller mostly hurts itself.

The limits belong to one API server process. The servers do not coordinate.

This file describes Kubernetes v1.38.0. Paths that begin with `flowcontrol/` are short for `staging/src/k8s.io/apiserver/pkg/util/flowcontrol/`.

## Why max-in-flight was not enough

The older mechanism still exists: `WithMaxInFlightLimit` in `staging/src/k8s.io/apiserver/pkg/server/filters/maxinflight.go`. It has two counters. One is for `get` and `list` (`--max-requests-inflight`, default 400). The other is for all other verbs (`--max-mutating-requests-inflight`, default 200). If the counter is full, the request gets 429 at once. Nobody waits, and only members of the group `system:masters` get through.

KEP-1040 (a KEP is a Kubernetes Enhancement Proposal, the design document of a feature) lists what goes wrong:

| Problem | Example |
|---|---|
| Important traffic is crowded out | Node heartbeats and leader election compete with a script that lists all Pods |
| Priority inversion | A request triggers a second request, for example from a webhook. The load of the first kind blocks the second kind, which the first one is waiting for |
| One bug takes down everything | The KEP recalls a "Deployment of Doom", a bug that made the Deployment controller send requests in a tight loop |
| One tenant crowds out the others | All clients share the same counter |
| Capacity is wasted | Free write slots cannot be used by reads, and the reverse |
| Short bursts cause errors | There is no queue, so a burst of a few milliseconds already produces 429 |

The KEP ranks its goals: first protect the server from overload, then be fair, then use the capacity well. It also states what it does **not** try to do: coordinate several API servers, protect etcd or the network, tune the limits by itself, or manage `exec`, `attach` and similar connections.

> [!tip] You still need the flags
> With APF on, the two flags no longer separate reads from writes. They are added up, and the sum is the number of seats of the server: 400 + 200 = 600. If you want reads and writes of some resource to be separate, write two FlowSchemas with different verbs.

## The path of a request

```mermaid
flowchart TB
  R["Request, already authenticated"] --> LR{"Long-running and not a watch?"}
  LR -- "yes" --> RUN["Run, not counted"]
  LR -- "no" --> FS["First matching FlowSchema"]
  FS --> EX{"Level is exempt?"}
  EX -- "yes" --> RUN2["Run, counted but never limited"]
  EX -- "no" --> W["Estimate seats"]
  W --> Q{"Level has queues?"}
  Q -- "no" --> F{"Enough free seats?"}
  F -- "yes" --> RUN3["Run"]
  F -- "no" --> REJ["429, reason concurrency-limit"]
  Q -- "yes" --> S["Pick a queue from the flow's hand"]
  S --> FULL{"Queue full and no seat free?"}
  FULL -- "yes" --> REJ2["429, reason queue-full"]
  FULL -- "no" --> WAIT["Wait for dispatch"]
  WAIT -- "seats free, queue chosen" --> RUN3
  WAIT -- "wait limit reached" --> REJ3["429, reason time-out"]
```

| Step | Code |
|---|---|
| The filter | `priorityAndFairnessHandler.Handle` in `staging/src/k8s.io/apiserver/pkg/server/filters/priority-and-fairness.go` |
| Classify and find the level | `configController.startRequest` in `flowcontrol/apf_controller.go`, `matchesFlowSchema` in `flowcontrol/rule.go` |
| Estimate the seats | `workEstimator.estimate` in `flowcontrol/request/width.go` |
| Queue, dispatch, finish | `queueSet.StartRequest`, `dispatchAsMuchAsPossibleLocked` and `finishRequestLocked` in `flowcontrol/fairqueuing/queueset/queueset.go` |

A request that finds free seats also passes through its queue. It is put in and taken out in the same call, so it does not wait.

### Who is not limited

- **Long-running requests other than watches** skip the filter completely. In kube-apiserver these are the verb `proxy`, the subresources `attach`, `exec`, `proxy`, `log` and `portforward` (`pkg/controlplane/apiserver/config.go`), and paths below `/debug/pprof/`. Note that `log` is in this list even without `--follow`.
- **Exempt requests** are classified and counted, but they never wait and are never refused.

A watch is a special case and is explained below.

### How long a request may wait

`getRequestWaitContext` sets the limit. It is **a quarter of the request's total time**, counted from its arrival, and never more than one minute. With the default `--request-timeout` of 60 s this gives 15 s. A client that sends `?timeout=10s` waits at most 2.5 s. A watch has no deadline at this point, so it uses a quarter of `--request-timeout`, again 15 s.

The reason for a limit is simple: a request that waited for 55 of its 60 seconds would only start work that can no longer finish.

### What a refused client sees

The answer is status 429, the plain text `Too many requests, please try again later.`, and a `Retry-After` header. The value adapts for each priority level (`flowcontrol/dropped_requests_tracker.go`):

- It starts at 1 second.
- It doubles, up to 32, when at least three times `Retry-After` requests were dropped during the last `Retry-After` seconds. It does not double again until that many seconds have passed.
- It falls by one when fewer than `Retry-After` requests were dropped in that period.

The model is TCP congestion control: slow down fast, speed up slowly. client-go, the Go client library, waits for this time and tries again, up to 10 times by default (`staging/src/k8s.io/client-go/rest/request.go`). So users often see APF as *slowness* long before they see an error. The final error text is `the server has received too many requests and has asked us to try again later`.

> [!warning] Not every 429 comes from APF
> An eviction that a PodDisruptionBudget blocks also gives 429 ([[10 - Disruptions, Eviction and Graceful Shutdown]]). So does a list or watch that arrives while the watch cache of its resource is starting. The message then contains `storage is (re)initializing` ([[03 - Storage, Resource Versions and the Watch Cache]]). Neither appears in the APF rejection metric.

## FlowSchema: which request goes where

The API group is `flowcontrol.apiserver.k8s.io`. In v1.38.0 it is served only as `v1`. Both kinds are cluster-scoped.

```yaml
apiVersion: flowcontrol.apiserver.k8s.io/v1
kind: FlowSchema
metadata:
  name: inventory-scanner
spec:
  matchingPrecedence: 8000
  priorityLevelConfiguration:
    name: inventory-jail
  distinguisherMethod:
    type: ByUser
  rules:
    - subjects:
        - kind: ServiceAccount
          serviceAccount:
            namespace: inventory
            name: inventory-scanner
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

### Matching

- **Order.** Schemas are sorted by `matchingPrecedence`, lowest number first. If two are equal, the name that sorts first wins (`FlowSchemaSequence` in `staging/src/k8s.io/apiserver/pkg/util/apihelpers/helpers.go`). The first match is final. The range is 1 to 10000, the default is 1000, and only the schema `exempt` may use 1.
- **A schema matches if one of its rules matches.** A rule matches if one subject matches *and* one resource rule matches. For a URL that is not a resource, such as `/metrics`, one non-resource rule must match instead.
- **Subjects** are a user name, a group, or a ServiceAccount. In a ServiceAccount subject, `name: "*"` means all accounts of that namespace. There is no wildcard for part of a name.
- **Subresources are separate.** `pods` does not cover `pods/status`. Write both, or `*`.
- **Namespaces and `clusterScope` are separate too.** `namespaces: ["*"]` matches requests that name a namespace. A list across all namespaces names none. It matches only with `clusterScope: true`.

> [!warning] The classic mistake
> A schema for a heavy controller has `namespaces: ["*"]` and no `clusterScope`. The controller's worst requests are lists of all Pods in the cluster. They do not match, and stay in the old level.

The user is the one *after* impersonation. Authorization has not happened yet, so requests that will be refused with 403 are classified and use seats like all others.

### Flows

A flow is a pair: **the name of the FlowSchema, and a distinguisher**.

| `distinguisherMethod.type` | Distinguisher | Use it when |
|---|---|---|
| `ByUser` | The user name | Each user or service account should be one competitor |
| `ByNamespace` | The namespace that the request is aimed at. Empty for cluster-scoped requests | One identity works for many namespaces, like a built-in controller |
| not set | Empty | All matching requests should be one flow |

The flow is only used to choose queues. In a level with one queue, or with none, it has no effect.

> [!tip] ByNamespace has a blind spot
> All requests without a namespace share one flow. In the default configuration this concerns every service account in `kube-system`: a network plugin that lists all Pods and a built-in controller that lists all Pods are the same flow. If one of them misbehaves, fair queuing does not separate them.

### Dangling references

If a FlowSchema names a level that does not exist, the server ignores the schema. Requests fall through to the next match, silently. The server reports it only in the status: condition `Dangling` is `True` with reason `NotFound`. `kubectl get flowschemas` shows this in the column `MISSINGPL`.

## PriorityLevelConfiguration: how many seats

```yaml
apiVersion: flowcontrol.apiserver.k8s.io/v1
kind: PriorityLevelConfiguration
metadata:
  name: inventory-jail
spec:
  type: Limited
  limited:
    nominalConcurrencyShares: 5
    lendablePercent: 0
    borrowingLimitPercent: 0
    limitResponse:
      type: Queue
      queuing:
        queues: 16
        handSize: 4
        queueLengthLimit: 50
```

| Field | Default | Meaning |
|---|---|---|
| `type` | required | `Limited`, or `Exempt`. Only the level named `exempt` can be `Exempt` |
| `nominalConcurrencyShares` | 30 | Weight in the division of the server's seats. 0 is allowed |
| `lendablePercent` | 0 | Part of the nominal seats that other levels may use |
| `borrowingLimitPercent` | unset | How much the level may borrow, as a percentage of its nominal seats. **Unset means no practical limit.** It may exceed 100 |
| `limitResponse.type` | required | `Queue` or `Reject` |
| `queues` | 64 | Number of queues |
| `handSize` | 8 | Number of queues that one flow may use |
| `queueLengthLimit` | 50 | Maximum number of waiting requests in one queue |

### From shares to seats

`finishQueueSetReconfigsLocked` in `flowcontrol/apf_controller.go` calculates four numbers for each level. CL means concurrency limit, in seats.

```text
NominalCL = ceil(ServerCL x shares / sum of all shares)
MinCL     = NominalCL - round(NominalCL x lendablePercent / 100)
MaxCL     = NominalCL + round(NominalCL x borrowingLimitPercent / 100)
            or NominalCL + ServerCL if borrowingLimitPercent is unset
CurrentCL = somewhere between MinCL and MaxCL, set again every 10 seconds
```

`ServerCL` is the sum of the two flags. Only `CurrentCL` is enforced.

Shares are relative. **Every level you add makes all others smaller.** The rounding up means that the sum can be slightly larger than `ServerCL`.

### Why shares and not absolute numbers

The administrator sets the size of the server in one place, the flags. The objects describe only how to divide it. The same objects then work for a small and for a large server. The price is that you must do the arithmetic to know what a level gets.

## The default configuration

Each API server maintains two groups of objects, defined in `staging/src/k8s.io/apiserver/pkg/apis/flowcontrol/bootstrap/default.go`. **Mandatory** objects are the safety net: the server behaves as they say even if they do not exist. **Suggested** objects are a starting point that you may change.

### Default priority levels, with 600 seats

The shares add up to 245. The exempt level has 0.

| Level | Shares | Nominal seats | Lendable | Min seats | Queues, hand, length | Most seats for one request |
|---|---|---|---|---|---|---|
| `node-high` | 40 | ceil(97.96) = 98 | 25% | 98 - 25 = 73 | 64, 6, 50 | 15 |
| `system` | 30 | ceil(73.47) = 74 | 33% | 74 - 24 = 50 | 64, 6, 50 | 12 |
| `leader-election` | 10 | ceil(24.49) = 25 | 0% | 25 | 16, 4, 50 | 4 |
| `workload-high` | 40 | ceil(97.96) = 98 | 50% | 98 - 49 = 49 | 128, 6, 50 | 15 |
| `workload-low` | 100 | ceil(244.90) = 245 | 90% | 245 - 221 = 24 | 128, 6, 50 | 37 |
| `global-default` | 20 | ceil(48.98) = 49 | 50% | 49 - 25 = 24 | 128, 6, 50 | 8 |
| `catch-all` (mandatory) | 5 | ceil(12.24) = 13 | 0% | 13 | none, `Reject` | not capped by the level |
| `exempt` (mandatory) | 0 | 0 | 0% | 0 | none | never limited |
| Sum | 245 | 602 | | 258 | | |

No default level has a `borrowingLimitPercent`, so every level may borrow without a practical limit. The last column is explained under seats.

The numbers show a policy. `workload-low` is large but lends 90%. It is the reservoir of the system: generous while nothing else needs the seats, and the first to give them back. `leader-election` lends nothing, because a leader that renews too late loses its lease.

### Default FlowSchemas

| Precedence | Name | Level | Flow by | Matches |
|---|---|---|---|---|
| 1 | `exempt` (mandatory) | `exempt` | none | Group `system:masters`, everything |
| 2 | `probes` | `exempt` | none | Everybody, `get` on `/healthz`, `/readyz`, `/livez` and paths below them |
| 100 | `system-leader-election` | `leader-election` | user | Users `system:kube-controller-manager` and `system:kube-scheduler`, and all `kube-system` service accounts: `get`, `create`, `update` on Leases |
| 400 | `system-node-high` | `node-high` | user | Group `system:nodes`: `nodes`, `nodes/status`, Leases |
| 500 | `system-nodes` | `system` | user | Group `system:nodes`, everything else |
| 800 | `kube-controller-manager` | `workload-high` | namespace | That user, everything |
| 800 | `kube-scheduler` | `workload-high` | namespace | That user, everything |
| 900 | `kube-system-service-accounts` | `workload-high` | namespace | All service accounts in `kube-system` |
| 9000 | `service-accounts` | `workload-low` | user | All other service accounts |
| 9900 | `global-default` | `global-default` | user | Everybody else |
| 10000 | `catch-all` (mandatory) | `catch-all` | user | Everybody. Normally never reached |

Some consequences are easy to miss (derived from the table and from the kubeadm source):

- **Your kubeadm admin user is not exempt.** The certificate in `admin.conf` has the group `kubeadm:cluster-admins`, so its requests go to `global-default` with 49 nominal seats. The certificate in `super-admin.conf` has the group `system:masters` and is exempt (`cmd/kubeadm/app/phases/kubeconfig/kubeconfig.go`).
- **The built-in controllers mostly use the service account schema.** kubeadm starts kube-controller-manager with `--use-service-account-credentials=true`, so each controller uses its own account in `kube-system`. They match at precedence 900, not 800.
- **Everything you install in `kube-system` gets high priority.** An add-on there shares 98 nominal seats with the scheduler and the controllers.
- **Leader election of your own operators is not protected.** Their service accounts are outside `kube-system`, so their Lease updates compete in `workload-low`.
- **The API server's requests to itself are exempt.** They use the identity `system:apiserver` with the group `system:masters`.

> [!warning] Health checks: the documentation and the shipped objects differ
> The page "API Priority and Fairness" says that health checks without credentials get no special treatment and compete in `global-default`. It offers an extra FlowSchema to exempt them, and warns that anybody can then send health checks at any volume. In v1.38.0 the suggested schema `probes` already exempts them. So read the warning as if it applied to your cluster: limit who can reach the API server from outside.

### Who controls these objects

A loop in every API server checks the objects **once per minute** (`ensureAPFBootstrapConfiguration` in `pkg/registry/flowcontrol/rest/storage_flowcontrol.go`):

- **Mandatory objects** are restored if they are missing or changed. The API also refuses a different `spec`. The one exception is `spec.exempt` of the level `exempt`: you may set its shares and its lendable percentage.
- **Suggested objects** are always created again if they are missing. Their `spec` is overwritten only if the annotation `apf.kubernetes.io/autoupdate-spec` is `"true"`, which it is at first. Set it to `"false"` to take control.
- If the annotation is missing or not a boolean, `metadata.generation` decides: 1 means that the server controls the object.
- **Other objects that carry `autoupdate-spec: "true"` are deleted.** This is how a new version removes defaults that no longer exist.

> [!warning] Two traps with one annotation
> If you edit `workload-low` and leave the annotation at `"true"`, your change disappears within about a minute. If you copy a default object as a template for your own level and keep the annotation, the server deletes your object.

## Seats: how much a request costs

Counting requests is not enough. The KEP explains that a server that easily runs many single-object requests "will explode" when it runs the same number of lists of all Pods. So a request has a width, measured in **seats**, and a duration. Its cost is the product, in **seat-seconds**.

The estimate is a structure with three fields, `WorkEstimate` in `flowcontrol/request/width.go`:

- `InitialSeats`: seats while the request runs.
- `FinalSeats`: seats needed for work that continues after the answer.
- `AdditionalLatency`: how long that later work takes. The client does not wait for it.

During the whole time, the request occupies the **larger** of the two seat numbers.

| Verb | Estimate |
|---|---|
| `get`, `deletecollection`, and all non-resource requests | 1 seat |
| `list` | By the size of the data, see below |
| `watch` | Like a list if it begins with the existing objects, otherwise 1 seat |
| `create`, `update`, `patch`, `delete` | 1 seat, plus the cost of telling the watchers |

### The most seats one request can have

A very wide request is a problem in itself, because the level must collect that many free seats before it can start. So the level caps the width:

```text
MaxSeats(level) = max(1, min(ceil(0.15 x NominalCL), floor(NominalCL / handSize)))
```

There is also a fixed cap: 100 seats for lists and 10 for writes (`flowcontrol/request/config.go`). The result for the default levels is in the table above. For `workload-low` it is min(ceil(36.75), floor(40.8)) = min(37, 40) = 37.

Levels without queues have no cap of their own, so only the fixed one applies. This becomes important when you build a jail.

### The cost of a list

`listWorkEstimator.estimate` in `flowcontrol/request/list_work_estimator.go` estimates **how much memory the list needs at one time**, and charges one seat for every 100,000 bytes. This method belongs to the feature gate `SizeBasedListCostEstimate`, beta and on since v1.34. (A feature gate is a switch for one feature.) The documentation says that it "enables APF to use size of objects for estimating request cost". Without the gate, the server charges by object count and never more than 10 seats.

```text
objects = 1                                if the request names one object
        = min(limit, stored)               if the watch cache can answer
        = min(limit, stored)               from etcd, without a selector
        = max(min(limit, stored), stored/2) from etcd, with a selector
memory  = objects x average object size
          and at most 1,000,000 bytes if the watch cache can answer
seats   = ceil(memory / 100,000), then at least 1 and at most the cap
```

So a list from the watch cache costs **at most 10 seats**, and a list from etcd can cost up to the cap. (The watch cache is the API server's copy of the stored objects in memory.) The limit of one million bytes for cached lists reflects that such answers can be encoded and sent in pieces.

What decides between cache and etcd here is a prediction from the request's parameters. A list with an unset `resourceVersion`, or with `0`, counts as cached. The first case requires an etcd version that supports watch progress requests. A list with a `continue` token, or with an exact `resourceVersion`, counts as an etcd list. The estimator ignores that the server may in fact answer it from a cached snapshot.

Four consequences, all derived from this code:

- **The namespace does not matter.** The number of stored objects is per resource, for the whole cluster. A list of 3 Pods in a small namespace is charged as if it had to handle all Pods.
- **The selector does not matter for a cached list.** The server charges for what it may have to go through.
- **Listing Events is always expensive.** Events have no watch cache by default, so no average size is measured. The estimator then assumes 1.5 MB for each object. Even `limit=1` costs 10 seats.
- **Later pages can cost more seats than the first page.** The first page of a paginated list counts as cached, so 10 seats at most. The next pages carry a `continue` token and do not have this cap.

The counts are refreshed about once per minute. If they are more than 3 minutes old, the server assumes the worst and charges the maximum. If the resource is unknown, for example because an aggregated API server handles it, the cost is 1 seat.

### The cost of a watch

A watch stays open for a long time but does little work. Limiting it like other requests would block seats for hours. The KEP splits the work in two:

- **Starting the watch** costs seats like a list, if the client asks for the existing objects. That is the case with `sendInitialEvents=true`, or when `resourceVersion` is unset or `0`. If the watch starts from a known version, it costs 1 seat. The seats are released as soon as the initial events have been handed to the sending side (`WatchInitialized`, called in `staging/src/k8s.io/apiserver/pkg/storage/cacher/cache_watcher.go`). After that, the watch is free.
- **Sending later changes** is charged to the *write* that causes them.

Why charge the writer? The KEP's argument is that slowing down watchers does not help. They must receive every change anyway, and if you disconnect them, they come back and ask for the same changes.

### The cost of a write

`mutatingWorkEstimator.estimate` counts the open watches that are interested in the object: those on the whole resource, on its namespace, and on this one object. Selectors are ignored, because the server must check the object against them anyway. There is one exception: a watch on Pods with a `spec.nodeName` selector is not counted. Otherwise every kubelet would count for every Pod change.

```text
fewer than 10 watchers:  no extra cost
otherwise:  finalSeats        = ceil(watchers / 10)
            finalWork         = finalSeats x 5 ms
            finalSeats        = min(finalSeats, 10, MaxSeats(level))
            additionalLatency = finalWork / finalSeats
```

The last two lines reshape a wide and short block of work into a narrower and longer one. The area stays the same. Only watches on this API server are counted.

## Queues inside a level

### Shuffle sharding

Suppose each flow had one queue, chosen by a hash. Two flows with the same hash would share it, and a noisy one would block a quiet one for ever. One queue per flow would solve this, but the number of flows has no limit.

**Shuffle sharding** is the compromise. Each flow gets a *hand* of several queues, like cards from a deck. `hashFlowID` calculates a SHA-256 hash of the flow. `Dealer` in `staging/src/k8s.io/apiserver/pkg/util/shufflesharding/shufflesharding.go` turns it into `handSize` different queue numbers. The same flow always gets the same hand. Each request then goes to the queue in the hand **with the least waiting work**, measured in seat-seconds and not in number of requests (`shuffleShardLocked`).

The words from the documentation are helpful: an **elephant** is a flow that floods all queues of its hand, a **mouse** is a quiet flow. The mouse is safe if at least one queue in its hand is free of elephants. It is in trouble only if elephants cover its *whole* hand.

For one elephant and `Q` queues with hand size `H`:

```text
P(covered) = 1 / C(Q, H)
```

`C(Q, H)` is the number of ways to choose H queues out of Q. For several elephants you need the distribution of the number of queues that they cover together. The KEP contains a program for it (`nthDeal`). I calculated the values below with the same recursion and exact fractions. The method also reproduces the rows of the documentation's table that I compared.

| Elephants | 128 queues, hand 6 (`workload-*`, `global-default`) | 64 queues, hand 6 (`system`, `node-high`) | 16 queues, hand 4 (`leader-election`) |
|---|---|---|---|
| 1 | 0.00000000018 (1 in 5.4 billion) | 0.000000013 (1 in 75 million) | 0.00055 (1 in 1,820) |
| 2 | 0.00000015 | 0.0000092 | 0.022 |
| 4 | 0.000016 | 0.00075 | 0.19 |
| 8 | 0.00084 | 0.023 | 0.65 |
| 16 | 0.022 | 0.24 | 0.96 |
| 32 | 0.23 | 0.77 | nearly 1 |

One elephant is harmless almost everywhere. Sixteen elephants at the same time are not. If your problem is *many* misbehaving clients of one kind, fair queuing will not save the others in the level. Give that kind its own level.

**The hand size is a trade-off.** A larger hand makes a full collision with one elephant less likely. But each elephant also occupies more queues, so a few of them cover the deck sooner, and each gets a larger share of the service. The number of requests that one flow can have waiting is `handSize x queueLengthLimit`, by default 6 x 50 = 300.

The combination has a technical limit. `ceil(log2(queues) x handSize)` must not exceed 60, because the hand is dealt from one 64-bit number. The API rejects other values.

### Fair queuing

When a seat is free, which queue is next? The algorithm comes from networking, where it divides a link between flows. The package comment of `flowcontrol/fairqueuing/queueset/doc.go` names three differences: the units are requests and not packets, many run at once, and nobody knows how long a request takes until it has ended.

The idea: imagine that the level's seats are divided equally between all queues that have work. A counter R, the **virtual time**, measures how many seat-seconds each such queue should have received since the start. It advances at the rate

```text
dR/dt = min(CurrentCL, seats in use or waiting) / number of active queues
```

Each queue remembers how much service it has been charged for (`nextDispatchR`). At each dispatch the level compares, for each queue with waiting requests, `nextDispatchR` plus the estimated work of its oldest request. **The lowest value wins** (`findDispatchQueueToBoundLocked`).

The charge happens in two steps, because the duration is unknown at first:

1. At dispatch, the queue is charged as if the request took **3 milliseconds**: seats x 3 ms, plus the final work.
2. At the end, the charge is corrected with the measured time (`finishRequestLocked`).

So a queue that sends slow or wide requests is charged more, and its next request comes later. No client has to say in advance how expensive it is.

One more rule keeps this honest. A queue cannot save up credit while it is idle: its start is never earlier than the arrival of its oldest request (`boundNextDispatchLocked`). Without the rule, a quiet flow could later demand a large block of service at once.

**What fairness means here:** equal seat-seconds for each active *queue*. A flow that fills its whole hand has up to 6 active queues, while a client that sends one request at a time has one. This does not hurt the small client. It needs little, and its queue is always near the front.

### Wide requests block the line

The level picks the queue first and then looks at the seats. If the chosen request needs 10 seats and 7 are free, **nothing** is dispatched until 10 are free, not even a one-seat request from another queue. The KEP chose this on purpose. If small requests could always pass, a wide one might wait for ever. The cost is that seats stay empty meanwhile. This is why widths are capped.

If a request is wider than the *whole* current limit, it can run only when nothing else runs in the level (`canAccommodateSeatsLocked`).

### When a request is refused

| Reason in the metric | Condition |
|---|---|
| `queue-full` | The chosen queue already holds `queueLengthLimit` requests **and** the occupied seats have reached the limit |
| `time-out` | The request waited longer than its limit, or the client gave up while waiting |
| `concurrency-limit` | The level has no queues (`Reject`) and not enough free seats |

The newest request is refused, not the oldest. The KEP considered the opposite. It would be better if clients reliably slowed down after an error. As that is not certain, the request that has already waited keeps its place.

## Borrowing between levels

Fixed limits would waste capacity: `node-high` may be idle while `workload-low` rejects requests. Since v1.26, levels lend seats to each other.

### The adjustment

Every **10 seconds**, `updateBorrowingLocked` in `flowcontrol/apf_controller.go` calculates a new `CurrentCL` for each level. It also runs when the configuration changes. The input is the **seat demand** of each level: seats in use plus seats of waiting requests.

1. For the past period, take the highest demand (`high`), the average and the standard deviation.
2. `envelope = average + standard deviation`.
3. `smoothed = max(envelope, 0.977 x smoothed + 0.023 x envelope)`. It rises at once and falls slowly. Half of a peak is forgotten after about 5 minutes.
4. The lower bound for this round is `MinCurrentCL = max(MinCL, min(NominalCL, high))`. This is the right to take back lent seats: whoever needed its nominal seats in the last period gets them now.
5. `Target = max(MinCurrentCL, smoothed)`.
6. Find one factor `p` so that all limits add up to the total, where each limit is `p x Target`, held between `MinCurrentCL` and `MaxCL` (`computeConcurrencyAllocation` in `flowcontrol/conc_alloc.go`).

In words: everybody first gets what is guaranteed and needed. The rest is divided in proportion to the recent demand.

**Why every 10 seconds and not at once?** Lending a seat is easy. Getting it back is not, because running requests are never interrupted. A slow loop with smoothing avoids that limits jump back and forth. The price is a delay: a level that suddenly needs its seats may wait up to 10 seconds for the next adjustment, and then until enough running requests have ended.

### What an idle server looks like

Here is a result that surprises many people. On a server without load, all demands are zero, so each target is the level's `MinCL`. The sum of these is 258, but 602 seats must be given out. The factor is 602 / 258 = 2.33:

| Level | Min seats | Current limit when idle | Nominal seats |
|---|---|---|---|
| `node-high` | 73 | 170 | 98 |
| `system` | 50 | 117 | 74 |
| `leader-election` | 25 | 58 | 25 |
| `workload-high` | 49 | 114 | 98 |
| `workload-low` | 24 | **56** | **245** |
| `global-default` | 24 | 56 | 49 |
| `catch-all` | 13 | 30 | 13 |

`workload-low` has 245 nominal seats, but a sudden burst after a quiet period meets a limit of about 56 until the next adjustment. Requests above that wait in the queues, normally for a few seconds. If you see short peaks of queue time when many controllers restart, this is a likely reason. If a level must have its seats *immediately*, lower its `lendablePercent`.

### The exempt level

Exempt requests are never limited, but their seats are observed. If their demand is so high that the remaining seats no longer cover the needs of the other levels, those are pushed down towards their `MinCL`, but never below it. So the total can exceed 600. Exemption is an escape from protection, not extra capacity.

## Worked examples

> [!info] How these examples were built
> All numbers are calculated from the formulas in the v1.38.0 source, with the default 600 seats and the default objects unless stated otherwise. They are illustrative. Nothing was measured on a cluster. Durations of requests are assumptions.

### Example 1: what limits throughput

Seats limit how many requests run at once, not how many arrive. For requests of one seat, throughput = seats / duration.

| Seats | Duration of each request | Highest rate |
|---|---|---|
| 245 | 50 ms | 245 / 0.05 = 4,900 per second |
| 245 | 1 s | 245 per second |
| 49 | 50 ms | 980 per second |

The number of clients did not change between the first two rows. Only the latency did, for example because etcd became slow. If several levels start to reject at the same moment, look for a slow control plane first, not for a noisy client. The documentation gives the same advice.

### Example 2: the price of lists

A cluster stores 20,000 Pods with an average size of 10 KB (10,000 bytes).

| Request | Calculation | Before the level's cap | `workload-low` (cap 37) | `global-default` (cap 8) |
|---|---|---|---|---|
| All Pods, `resourceVersion=0` | min(200 MB, 1 MB) / 100 KB | 10 | 10 | 8 |
| First page, `limit=500` | min(5 MB, 1 MB) / 100 KB | 10 | 10 | 8 |
| Next page, `limit=500` and `continue` | 5 MB / 100 KB | 50 | 37 | 8 |
| Next page, `limit=50` and `continue` | 500 KB / 100 KB | 5 | 5 | 5 |
| Next page with a label selector, `limit=500` | max(500, 10,000) x 10 KB = 100 MB | 1,000, fixed cap 100 | 37 | 8 |
| Pods of a namespace with 3 Pods, no limit | as in the first row, since all Pods count | 10 | 10 | 8 |
| `fieldSelector=metadata.name=web-1` | 1 object | 1 | 1 | 1 |

At the nominal limit of `workload-low`, 245 / 10 = 24 full lists can run at the same time. If each takes 2 seconds, the level completes 12 per second and does nothing else. One hundred pods that restart together and list all Pods need about 100 / 12 = 8 seconds, plus the time until borrowing or reclaiming has adjusted the limit.

### Example 3: a write with many watchers

A Service `web` gets a new endpoint, so the EndpointSlice controller updates an EndpointSlice. On this API server, 1,000 clients watch all EndpointSlices, for example kube-proxy on 1,000 nodes. The level is `workload-high`.

1. finalSeats = ceil(1000 / 10) = 100. finalWork = 100 x 5 ms = 0.5 seat-seconds.
2. The cap is min(10, 15) = 10 seats. The additional latency is 0.5 / 10 = 50 ms.
3. The request occupies max(1, 10) = 10 seats. If the write itself takes 20 ms, the client gets its answer after 20 ms, but the seats stay occupied for 70 ms.
4. Total: 10 x 70 ms = 0.7 seat-seconds. A write without watchers would cost 0.02.

With 98 seats, 9 such writes run in parallel, so about 9 / 0.07 = 128 per second. This is intended. It slows down writers before the watch traffic overwhelms the server.

### Example 4: an elephant and a mouse

A script floods `workload-low` from one service account. The level has 245 seats and each request takes 100 ms. A well-behaved controller sends one request at a time.

1. The script fills its 6 queues with 50 requests each. Everything beyond 300 waiting requests gets `queue-full`. The script pays for its own flood.
2. The controller's hand contains other queues, with a probability of all but 1 in 5.4 billion. Its request goes to an empty queue.
3. That queue has an early virtual finish time, so it gets the next free seat. With 245 seats and 100 ms per request, a seat becomes free about every 0.4 ms.

And if the whole hand is covered? Each of the 6 queues is served by about 245 / 6 = 41 seats, or 408 requests per second. If the queue has 49 requests ahead, the wait is about 0.12 s. If the queue is full, the controller gets 429. So for cheap requests a collision is unpleasant, and for expensive ones it is serious.

### Example 5: fairness is measured in seat-seconds

A level has 10 seats. Flow A sends lists with 10 seats that take 1 s. Flow B sends `get` requests with 1 seat that take 10 ms. Both always have requests waiting.

Each list is charged 10 x 1 = 10 seat-seconds. Each `get` is charged 0.01. For equal service, B completes 1,000 requests for each list of A. These 1,000 requests need 1 second on 10 seats. So over 2 seconds the level runs one list and 1,000 `get` requests, and each flow gets half of the server. A limit that only counts requests cannot do this.

### Example 6: borrowing

All levels are quiet except `workload-low`, where pods now demand 500 seats. The high demand and the smoothed demand are both 500. The other levels used less than their `MinCL`.

**First adjustment.** The other targets are their `MinCL`: 73 + 50 + 25 + 49 + 24 + 13 = 234. The target of `workload-low` is 500. The factor p would push the others below their minimum, so they stay there, and `workload-low` gets the rest: 602 - 234 = **368 seats**. That is 245 nominal and 123 borrowed.

**Then the built-in controllers need capacity.** A large rollout begins, and `workload-high` demands 200 seats. For up to 10 seconds it has only 49. At the next adjustment its lower bound is min(98, 200) = 98, so it takes back all its nominal seats. `workload-low` falls to 602 - 234 - 49 = **319**. Requests that already run are not stopped, so `workload-low` may occupy more than its limit for a while and dispatches nothing new until it is below it.

**Afterwards.** The load of `workload-low` ends. Its smoothed demand halves about every 5 minutes: 500, then 249 after 5 minutes, then 62 after 15 minutes. Its limit follows: 368, then 310, then 125. In the end it is at 56 again.

### Example 7: one level more

You add the level `inventory-jail` from above, with 5 shares and no borrowing. The sum is now 250.

- `inventory-jail`: ceil(600 x 5 / 250) = 12 seats. MinCL and MaxCL are 12 too, so the limit is fixed.
- `workload-low` falls from 245 to 240, and `workload-high` from 98 to 96.
- The most seats for one request in the jail is max(1, min(ceil(1.8), floor(12 / 4))) = min(2, 3) = 2.

The last line has a side effect. A full list that costs 10 seats in `workload-low` costs only **2** in the jail. So 6 of them can run at once, not one. If the point of the jail is to limit big lists, use one of these:

- `type: Reject` instead of `Queue`. Then the level has no cap of its own, a cached list costs its full 10 seats, and only one fits into 12.
- 1 share. ceil(600 / 246) = 3 seats and a cap of 1, so at most 3 requests at once.

## Operating it

### Find the level that rejects

Work from the outside to the inside. All metrics are per API server, so keep the `instance` label.

**1. Who is rejected, and why?**

```text
sum by (instance, priority_level, flow_schema, reason) (
  rate(apiserver_flowcontrol_rejected_requests_total[5m]))
```

**2. Who waits?** Rejection is the last stage. Waiting comes first.

```text
histogram_quantile(0.99, sum by (le, priority_level, flow_schema) (
  rate(apiserver_flowcontrol_request_wait_duration_seconds_bucket[5m])))
```

**3. Is the level full?**

```text
sum by (instance, priority_level) (apiserver_flowcontrol_current_executing_seats)
  / on (instance, priority_level) apiserver_flowcontrol_current_limit_seats
```

**4. Many requests, or expensive requests?** Compare `apiserver_flowcontrol_current_executing_seats` with `apiserver_flowcontrol_current_executing_requests`. A ratio near 1 means many small requests. A ratio near 10 means lists. Then look at `apiserver_flowcontrol_request_execution_seconds` to see if they became slower.

**5. Which client?** No APF metric has a user label. That is where the debug endpoints and the logs come in.

| What you see | What it suggests |
|---|---|
| `queue-full` in one FlowSchema, others fine | One or few flows flood it. APF works as intended. Find the client |
| `time-out`, few requests running, many seats in use | Wide or slow requests. Look for lists |
| `concurrency-limit` in `catch-all` | Requests match no other schema. Somebody changed `global-default`, or sent traffic there on purpose |
| Waiting in all levels at once | The server or etcd is slow, or the servers are too few |
| One API server rejects, the others are idle | Uneven load balancing |

A calculation helps to read `queue-full` and `time-out`. A flow alone in its level fills its hand with 300 requests. If the level completes more than 300 / 15 = 20 of them per second, the queue fills up before anybody waits 15 s, and you see `queue-full`. If it completes fewer, you see `time-out`.

### The metrics

| Metric (prefix `apiserver_flowcontrol_`) | Stability in the code | Meaning |
|---|---|---|
| `rejected_requests_total` | beta | Rejections by level, schema and reason |
| `dispatched_requests_total` | beta | Requests that started |
| `current_inqueue_requests`, `current_inqueue_seats` | beta, alpha | Waiting now |
| `current_executing_requests`, `current_executing_seats` | beta | Running now |
| `request_wait_duration_seconds` | beta | Time in the queue |
| `nominal_limit_seats` | beta | NominalCL |
| `priority_level_seat_utilization` | beta | Histogram over time of seats in use divided by the limit |
| `current_limit_seats`, `lower_limit_seats`, `upper_limit_seats` | alpha | CurrentCL, MinCL, MaxCL |
| `demand_seats_high_watermark`, `demand_seats_smoothed`, `target_seats` | alpha | Inputs of the borrowing calculation |
| `work_estimated_seats` | alpha | Histogram of the seat estimates |
| `watch_count_samples` | alpha | Watchers per write |
| `request_dispatch_no_accommodation_total` | alpha | How often a chosen request had to wait because not enough seats were free |

Alpha metrics can change or disappear without notice. Rejections by APF also appear in `apiserver_request_total` with code 429, and in `apiserver_request_terminations_total`.

### The debug endpoints

Each API server offers three tables as text. They need permission for the non-resource URL.

```bash
kubectl get --raw /debug/api_priority_and_fairness/dump_priority_levels
kubectl get --raw /debug/api_priority_and_fairness/dump_queues
kubectl get --raw '/debug/api_priority_and_fairness/dump_requests?includeRequestDetails=1'
```

- `dump_priority_levels` has one row per level: active queues, waiting, executing, dispatched and rejected requests. In this table, "active" counts only queues with *waiting* requests.
- `dump_queues` has one row per queue. If about 6 queues of a level are long and the rest are empty, you see one elephant.
- `dump_requests` has one row per request, with its flow and its seats. With the parameter it also shows user name, verb and path. **This is the fastest way to find the client.** `QueueIndex` is -1 in levels without queues. `RequestIndexInQueue` is -1 for running requests.

Three notes. The answer describes only the server that you reached. If you use a load balancer, ask each server directly. The request itself also passes APF: when `global-default` is full, an ordinary administrator's debug request waits there, while an identity in `system:masters` gets through. And the column `TimedoutRequests` stays at 0 in v1.38.0. Requests that time out in the queue are counted under `CancelledRequests` and `RejectedRequests` (derived from `queueset.go`).

### Logs, headers and audit

- **Response headers.** `X-Kubernetes-PF-FlowSchema-UID` and `X-Kubernetes-PF-PriorityLevel-UID` tell how a request was classified. They contain UIDs and not names, so that a client does not learn how the administrator ranks it. `kubectl -v=8` shows them. Compare them with `kubectl get flowschemas -o custom-columns="uid:{metadata.uid},name:{metadata.name}"`.
- **API server log.** From `-v=3` on, each request has a line with `apf_pl`, `apf_fs`, `apf_iseats`, `apf_fseats`, `apf_additionalLatency` and `apf_execution_time`.
- **Audit log.** The annotation `apiserver.latency.k8s.io/apf-queue-wait` records the waiting time if the whole request took longer than 500 ms, next to the user and the user agent ([[03 - Events, Audit Logs and Tracing]]).

### Isolate a noisy controller

The service account `inventory-scanner` in the namespace `inventory` lists all Pods in a loop. The other clients of `workload-low` suffer.

1. **Stop the bleeding.** Apply the PriorityLevelConfiguration `inventory-jail` and then the FlowSchema `inventory-scanner`, both shown above. The order matters: a FlowSchema whose level does not exist is ignored.
2. **Why this works.** Precedence 8000 comes before `service-accounts` at 9000. `borrowingLimitPercent: 0` keeps the level from growing. Without this field, the "jail" could borrow all idle seats.
3. **Check it.** The metric `apiserver_flowcontrol_dispatched_requests_total` with `flow_schema="inventory-scanner"` must rise. The column `MISSINGPL` must show `False`.
4. **Repair the cause.** The controller should use a watch with a local cache instead of a list in a loop ([[01 - Controllers, Informers and the Reconciliation Loop]]). Then remove the jail.

The documentation shows a shorter variant for emergencies: a FlowSchema that sends the bad requests to the existing level `catch-all`. It needs no new level. But `catch-all` has no borrowing limit, so it is not a strict jail, and everything else that ends up there suffers too.

> [!tip] A level with 0 shares
> The API allows `nominalConcurrencyShares: 0`, and the API comments describe it as a way to build a jail. Set `borrowingLimitPercent: 0` as well, because an unset value still allows borrowing. With type `Queue`, nothing is ever dispatched, and requests end with `time-out` or `queue-full`. With type `Reject`, one request at a time can run, because a request that is wider than the limit may run in an empty level. (Derived from `canAccommodateSeatsLocked`.)

### Protect something important

The same tools work in the other direction. Suppose an admission webhook server calls the API while it answers. Its service account is `policy-webhook` in the namespace `policy`.

```yaml
apiVersion: flowcontrol.apiserver.k8s.io/v1
kind: PriorityLevelConfiguration
metadata:
  name: webhook-callbacks
spec:
  type: Limited
  limited:
    nominalConcurrencyShares: 10
    lendablePercent: 0
    limitResponse:
      type: Queue
      queuing:
        queues: 32
        handSize: 4
        queueLengthLimit: 50
---
apiVersion: flowcontrol.apiserver.k8s.io/v1
kind: FlowSchema
metadata:
  name: policy-webhook
spec:
  matchingPrecedence: 700
  priorityLevelConfiguration:
    name: webhook-callbacks
  distinguisherMethod:
    type: ByUser
  rules:
    - subjects:
        - kind: ServiceAccount
          serviceAccount:
            namespace: policy
            name: policy-webhook
      resourceRules:
        - verbs: ["get", "list", "watch"]
          apiGroups: ["*"]
          resources: ["*"]
          namespaces: ["*"]
          clusterScope: true
```

With 600 seats this level has ceil(600 x 10 / 255) = 24 seats, and it lends none. For tenants, [[11 - Multi-Tenancy]] shows one level with a FlowSchema for each tenant.

### Change the total

If all levels are busy, CPU and memory of the server are fine, and latency is normal, then the server can take more. Raise `--max-requests-inflight` or `--max-mutating-requests-inflight`. Only the sum matters while APF is on. All nominal limits grow in proportion. You can also add API servers, if the load is spread evenly.

Do not raise the sum because of rejections alone. The limit protects the process from running out of memory. **Rule of thumb:** raise it in steps of at most 25 to 50%, and watch memory during the heaviest lists. The reason is that memory use grows with the number of parallel lists, and APF only estimates it. To test it, restart many clients at the same time in a test cluster.

A small server has a lower quality of isolation. With 150 seats, `leader-election` has 7 seats and `global-default` has 13.

### Turn it off

`--enable-priority-and-fairness=false` returns to the two counters of the older filter. The feature gate `APIPriorityAndFairness` no longer exists. Turning APF off removes all isolation, and watches are then not limited at all. I see no good reason to do it on a kube-apiserver. The documentation mentions it for aggregated API servers, to avoid the recursion problem below.

## Good practice

- **Documented:** give each FlowSchema its own `matchingPrecedence`. Do not rely on the order of names.
- **Documented:** give instances of a controller different user names if they should be treated as different flows. A separate ServiceAccount for each workload does this.
- **Documented:** set `apf.kubernetes.io/autoupdate-spec: "false"` on a suggested object before you change it. The reverse side: from then on you must compare it with the new defaults at each upgrade.
- **Documented:** put requests that are made *while another request is served* into a higher level than the original, or exempt them.
- **Rule of thumb:** prefer new objects to edited defaults. New objects survive upgrades, and deleting them returns you to the known state. Test it by deleting them in a test cluster.
- **Rule of thumb:** use few levels. Each one makes the others smaller and adds rounding. Several FlowSchemas can share a level and are still separate flows.
- **Rule of thumb:** be very careful with `exempt`. An exempt client with a bug can overload the server, and nothing stops it. A level with `lendablePercent: 0` is nearly always enough.
- **Rule of thumb:** do not give daily work an identity in `system:masters`. It bypasses APF as well as authorization ([[03 - Authorization and RBAC]]).
- **Rule of thumb:** fix the client first. Use informers, set `limit` with a moderate page size, avoid listing Events, and respect `Retry-After` ([[02 - Programming Against the API - client-go and Friends]]).
- **Rule of thumb:** alert on a lasting rate of rejections in `system`, `node-high`, `leader-election` and `workload-high`. Rejections in `workload-low` can mean that APF is doing its job. Test the alert with a jail level of your own.

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| A change to a default object is gone after a minute | The annotation `autoupdate-spec` is `"true"` | Set it to `"false"` together with the change |
| Your own level or schema disappears | It carries `autoupdate-spec: "true"`, copied from a default | Remove the annotation and create the object again |
| A FlowSchema has no effect | The level does not exist (`Dangling`), another schema with a lower number matches first, `clusterScope` is missing, or a subresource is not listed | Check `MISSINGPL`, then the response headers of a real request |
| Small requests are slow although seats are free | A wide request was chosen and waits for enough seats. See `request_dispatch_no_accommodation_total` | Find the lists. Give them their own level |
| One client with large answers that it reads slowly starves its level | The seats stay occupied until the answer is sent or the request times out. KEP-1040 lists this as a known failure mode | Isolate the client in its own level |
| Creates hang and fail with webhook timeouts under load | Priority inversion: the original requests hold all seats, and the webhook's own API calls wait in the same level | A higher level or an exemption for the webhook's identity |
| Rejections in all levels at the same time | Latency rose, for example in etcd, so each seat is occupied for longer | Repair the latency. See [[02 - etcd for Kubernetes - Data, Sizing and Operations]] |
| Built-in controllers are slow while an add-on in `kube-system` is busy | They share `workload-high`, and cluster-wide requests even share one flow | A FlowSchema for the add-on with a precedence below 900 |
| Other leader-elected operators lose their leases under load | Their Lease requests are in `workload-low` | A FlowSchema for their Lease updates that points to `leader-election` or to a level of its own ([[02 - Leader Election and Leases]]) |
| Queueing for some seconds after a quiet period | The idle limit of a level with a high `lendablePercent` is far below nominal | Accept it, or lower `lendablePercent` |
| A 429 with `storage is (re)initializing` | The watch cache is starting. This is not APF | Wait. Check the health of etcd |
| `kubectl logs` or `exec` overload a server and APF does nothing | These requests are not covered | Limit them elsewhere, for example with authorization |

### The recursion problem in more detail

A `create` of a Pod holds a seat in `workload-low` while the API server calls a webhook. The webhook server sends a `get` to the API server. Its service account also belongs to `workload-low`. In quiet times this works. Under load, all seats are held by creates that wait for the webhook, and the webhook waits for a seat. Nothing moves until a timer fires: the webhook timeout, 10 seconds by default, or the 15 seconds of queue time. Then the creates fail, the clients try again, and the circle closes.

Aggregated API servers have the same problem, because they ask the main API server to check tokens and permissions. The rule: **the inner request must never compete with the outer one.**

### During changes, restarts and upgrades

- **At start.** Before the server has read the objects, it knows only `exempt` and `catch-all`. For this short time, all ordinary requests are in `catch-all` with the full 600 seats and no queue.
- **If etcd is down.** The filter keeps the last configuration that it read.
- **When you delete a level.** Its schemas become dangling, and new requests go elsewhere. The old level keeps its share until its queues are empty (`IsQuiescing` in the debug table).
- **When you reduce the number of queues.** The extra queues get no new requests and disappear when they are empty.
- **With mixed versions.** If two versions have different suggested objects, their servers overwrite each other until the upgrade ends. The documentation calls this thrashing.
- **With several servers.** Each one has its own seats, queues and counts of watchers. HTTP/2 connections stay on one server for a long time, so the load can be uneven. `--goaway-chance` makes clients reconnect now and then. New in v1.38, the alpha gate `RequestCostAggregation` (off by default) lets the server report its CPU load to a capable load balancer.

## Debugging

A short path from the complaint to the cause:

1. **Is it APF?** Take one slow or refused request and look at it with `-v=8`. A 429 with a `Retry-After` header and plain text comes from this filter. To explain a slow success, look for the audit annotation `apf-queue-wait`.
2. **Which level?** Use the two UIDs in the headers, or the rejection metric.
3. **Full or slow?** Compare seats in use with the current limit, and the execution time with yesterday's.
4. **Who?** `dump_requests?includeRequestDetails=1` on the affected server, or the audit log, counted by user and verb.
5. **Is the classification what you think?** Send a request as that identity, for example with `kubectl get --raw '/api/v1/pods?limit=1' --as=system:serviceaccount:inventory:inventory-scanner -v=8`, and compare the UIDs. This works because impersonation happens before APF.

### Where the docs and the code differ

| Topic | What the docs say | What v1.38.0 does | What it means for you |
|---|---|---|---|
| API versions | "API Priority and Fairness": `v1beta3` is deprecated but served by default | Only `v1` is served (`pkg/registry/flowcontrol/rest/storage_flowcontrol.go`) | Old manifests with `v1beta3` are rejected. Change them to `v1` |
| Health checks without credentials | Same page: no special treatment, they go to `global-default` | The suggested FlowSchema `probes` sends them to `exempt` (`bootstrap/default.go`) | No extra schema is needed. Anybody who reaches the server can send them without limit |
| Leader election | Same page: requests for `endpoints`, `configmaps` or `leases` | Only `leases`, verbs `get`, `create`, `update` (`bootstrap/default.go`) | Other lock types and `patch` get no protection |
| Cost of a list | Same page: proportional to the number of objects returned | By estimated bytes in memory, at most 10 seats if the watch cache answers (`list_work_estimator.go`, gate `SizeBasedListCostEstimate`) | Few large objects can cost more than many small ones |
| Pagination | Same page: uses fewer seats in total, over a shorter time | A page with a `continue` token is charged as an etcd list, without the 10-seat cap | Use moderate pages. Very large later pages can be wider than one full cached list |
| Cost of starting a watch | Same page: 1 seat, or like a list for streaming lists | Also like a list if `resourceVersion` is unset or `0` (`list_work_estimator.go`) | Old-style watches without a version are not cheap |
| Rejection reasons | Same page: also `cancelled` | Only `queue-full`, `concurrency-limit`, `time-out` (`queueset.go`). A client that gives up while waiting counts as `time-out` | Do not build alerts on `cancelled` |
| Label `execute` of the wait histogram | Same page: tells whether the request started to execute | `true` also for requests that timed out in the queue. `false` only for immediate rejections (`Handle` in `apf_filter.go`) | Count timeouts with `rejected_requests_total` |
| Metric names | Same page: `request_concurrency_in_use`, `request_concurrency_limit`, and `apiserver_current_inqueue_seats` | The first two do not exist. The third is `apiserver_flowcontrol_current_inqueue_seats` (`metrics/metrics.go`) | Use `current_executing_seats` and `nominal_limit_seats` |
| Stability of `priority_level_seat_utilization` | Same page and the metrics reference: alpha | Beta (`metrics/metrics.go`) | None in practice |
| Response headers | "Flow control": on every response | Not on long-running requests other than watches, and not on requests that end before the filter, such as a 401 (`priority-and-fairness.go`) | A missing header is not a sign that APF is off |
| Exempt level | KEP-1040: lends 50% by default. Its seats are subtracted before the rest is divided | Lends 0%. Its seats count only when they squeeze the lower bounds of the others (`updateBorrowingLocked`) | Current limits can add up to more than the total |

## Checklist

- [ ] You know the sum of the two flags on each API server, and the nominal seats of each level.
- [ ] Rejections, waiting time and used seats are on a dashboard, by level and by server.
- [ ] Alerts exist for the levels that keep the cluster alive.
- [ ] Each workload that calls the API has its own ServiceAccount.
- [ ] Each FlowSchema has a unique precedence, and none is dangling.
- [ ] FlowSchemas for heavy clients include `clusterScope: true`.
- [ ] Jail levels have `borrowingLimitPercent: 0`.
- [ ] Changed default objects carry `autoupdate-spec: "false"`, and somebody compares them at upgrades.
- [ ] Your own objects do not carry `autoupdate-spec: "true"`.
- [ ] Webhook servers and aggregated API servers that call back have a separate level.
- [ ] You have a manifest for a jail ready before you need it.
- [ ] Only emergency identities are in `system:masters`.

## Try it yourself

These exercises need a throwaway cluster that you can afford to break.

1. **Read the division.** Goal: check the arithmetic. Compare the nominal and the current limits of all levels on a quiet server with the tables above. Then send steady load as a service account and observe how the current limits move, and how long it takes.
2. **Find an elephant.** Goal: see shuffle sharding. Flood one level from a single service account and look at the queues. Count the long ones. Then do the same from ten accounts.
3. **Build a jail.** Goal: isolate one client. Observe the classification, the type of rejection and the response time of an innocent client, once with `Queue` and once with `Reject`.
4. **Lose a change.** Goal: understand who owns the defaults. Change the shares of a suggested level without touching the annotation, and observe the object for two minutes.

## Sources

Documentation (kubernetes.io):

- "API Priority and Fairness", /docs/concepts/cluster-administration/flow-control/
- "Flow control", /docs/reference/debug-cluster/flow-control/
- "Kubernetes API Concepts", /docs/reference/using-api/api-concepts/ (watch cache initialization)
- "Audit Annotations", /docs/reference/labels-annotations-taints/audit-annotations/
- "kube-apiserver", /docs/reference/command-line-tools-reference/kube-apiserver/ (flags)
- "Kubernetes Metrics Reference", /docs/reference/instrumentation/metrics/
- "Weighted Load Balancing for kube-apiserver", /docs/concepts/cluster-administration/weighted-load-balancing/

Enhancement proposals (the GitHub repository `kubernetes/enhancements`):

- KEP-1040 "Priority and Fairness for API Server Requests"
- KEP-4568 "Resilient watchcache initialization"
- KEP-6315 "Weighted Load Balancing for Kube-Apiserver"

Source code (the GitHub repository `kubernetes/kubernetes` at tag v1.38.0):

- `staging/src/k8s.io/apiserver/pkg/server/filters/priority-and-fairness.go`, `maxinflight.go`, `longrunning.go`
- `staging/src/k8s.io/apiserver/pkg/util/flowcontrol/apf_controller.go`, `apf_filter.go`, `apf_controller_debug.go`, `conc_alloc.go`, `rule.go`, `max_seats.go`, `watch_tracker.go`, `dropped_requests_tracker.go`
- `staging/src/k8s.io/apiserver/pkg/util/flowcontrol/fairqueuing/queueset/doc.go`, `queueset.go`, `types.go`
- `staging/src/k8s.io/apiserver/pkg/util/flowcontrol/request/config.go`, `width.go`, `list_work_estimator.go`, `mutating_work_estimator.go`, `object_count_tracker.go`
- `staging/src/k8s.io/apiserver/pkg/util/flowcontrol/metrics/metrics.go`, `staging/src/k8s.io/apiserver/pkg/endpoints/metrics/metrics.go`
- `staging/src/k8s.io/apiserver/pkg/util/shufflesharding/shufflesharding.go`, `staging/src/k8s.io/apiserver/pkg/util/apihelpers/helpers.go`
- `staging/src/k8s.io/apiserver/pkg/storage/cacher/cache_watcher.go`, `cacher.go`, `delegator/interface.go`, `staging/src/k8s.io/apiserver/pkg/storage/etcd3/store.go`, `stats.go`
- `staging/src/k8s.io/apiserver/pkg/apis/flowcontrol/bootstrap/default.go`, `staging/src/k8s.io/api/flowcontrol/v1/types.go`
- `pkg/apis/flowcontrol/v1/defaults.go`, `pkg/apis/flowcontrol/validation/validation.go`
- `pkg/registry/flowcontrol/rest/storage_flowcontrol.go`, `pkg/registry/flowcontrol/ensurer/strategy.go`
- `staging/src/k8s.io/apiserver/pkg/endpoints/filters/audit.go`, `pkg/controlplane/apiserver/config.go`, `pkg/kubeapiserver/default_storage_factory_builder.go`
- `cmd/kubeadm/app/phases/kubeconfig/kubeconfig.go`, `cmd/kubeadm/app/phases/controlplane/manifests.go`
- `staging/src/k8s.io/client-go/rest/request.go`, `with_retry.go`
- `test/compatibility_lifecycle/reference/versioned_feature_list.yaml` (feature stages)

## Self-check questions

1. A FlowSchema for a controller has `namespaces: ["*"]`, but its cluster-wide lists still land in `workload-low`. Why?
2. `workload-low` has 245 nominal seats. On a quiet server its current limit is 56. Is something broken?
3. One service account floods `workload-low`. What protects the others, and how likely is it to fail for a given client?
4. Why does a write to an object with 1,000 watchers keep its seats after the client has its answer?
5. You set up a jail with 5 shares and leave `borrowingLimitPercent` unset. What goes wrong?
6. A list of the 3 Pods in a small namespace costs 10 seats. Why?
7. Your webhook server reads ConfigMaps while it answers. The cluster stalls under load. What happens, and what do you change?
8. All levels begin to reject at the same moment, and the number of requests is normal. Where do you look?

> [!success]- Answers
> 1. A list across all namespaces names no namespace. It matches only with `clusterScope: true`.
> 2. No. The level lends 90% of its seats. Without demand, seats are divided in proportion to the minimum limits, and its minimum is only 24. After the next adjustment, at most 10 seconds later, it gets its nominal seats back if it needs them.
> 3. Shuffle sharding and fair queuing. The flood fills only the 6 queues of its hand. Another client is fully covered with a probability of 1 in 5.4 billion. With 16 such floods it is about 2%.
> 4. The server still has to send the change to all watchers. This work is charged to the write, as final seats for an additional time.
> 5. An unset value means no practical limit. The level can borrow idle seats and is no jail. Set it to 0.
> 6. The estimate uses the number of stored Pods in the whole cluster, not in the namespace, and the average size. For a list from the watch cache it is capped at 10.
> 7. The outer requests hold the seats that the webhook's inner requests need. Both wait until a timeout. Give the webhook's service account its own, higher level, or avoid the calls by using a local cache.
> 8. At latency, not at clients. If each request takes longer, it occupies its seat for longer. Check etcd, the CPU of the API server and webhooks.

**Next:** [[Kubernetes/07 Internals/02 etcd/_landing]]
